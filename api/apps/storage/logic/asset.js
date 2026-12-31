const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');
const jsonrpc = require('../handlers/jsonrpc');
const generator = require('../../../library/generator');
const { createConfig } = require('../../../library/config');
const { applySearch } = require('../../../library/search');
const { resolvePaging } = require('../../../library/pagination');
const { throwIfAborted } = require('../../../library/abort');
const { createLogger } = require('../../../library/logger');
const clock = require('../../../library/clock');
const { keyFor, thumbKeyFor } = require('../oss/keying');
const { isInternalOrReservedHost: sharedIsInternalOrReservedHost } = require('../../../library/ssrf');

let sharp;
try { sharp = require('sharp'); } catch (_) { sharp = null; }

/**
 * Asset Business Logic
 * @why Content-Addressable Storage (CAS) with SHA256 deduplication. The bytes
 *      live in an OSS provider (aliyun in prod, the single-file local-oss-server
 *      in dev/test) — this layer never touches disk. Hashing is offloaded to a
 *      Worker pool to keep the event loop responsive; dedup + the asset index
 *      stay in Redis. Object keys come from oss/keying.js (2/2/2 layout, byte
 *      identical to the legacy on-disk paths → zero-copy migration).
 *
 * @param {object} store  the storage provider (see oss/index.js createStorageProvider)
 */
module.exports = (redisClient, config, store) => {
    const logger = createLogger(config.serviceName);

    if (!store) throw jsonrpc.INTERNAL_ERROR('asset logic requires a storage provider (store)');
    if (!config.idLengths || !config.idLengths.asset) {
        throw jsonrpc.MISSING_PARAM('idLengths.asset is not defined in config.js');
    }

    const cfg = createConfig(redisClient, 'storage', config);
    const thumbMode = (config.storage && config.storage.thumbnails && config.storage.thumbnails.mode) || 'off';
    const thumbSizes = (config.thumbnails && config.thumbnails.sizes) || {};

    // --- Worker Pool Initialization (HASH offload) ---
    const CPU_COUNT = os.cpus().length;
    const poolSize = Math.max(2, Math.min(CPU_COUNT - 1, 4)); // Leave at least 1 core for main thread
    const workers = [];
    const queue = [];
    let activeTasks = 0;

    const workerPath = path.join(__dirname, 'worker.js');
    const workersEnabled = fs.existsSync(workerPath);
    let taskCounter = 0;

    function createWorker() {
        if (!workersEnabled) return null;
        const worker = new Worker(workerPath);
        worker.on('error', (err) => logger.error('Worker error:', err));
        worker.on('exit', (code) => {
            if (code !== 0) logger.error(`Worker stopped with exit code ${code}`);

            const idx = workers.indexOf(worker);
            if (idx > -1) workers.splice(idx, 1);
            if (workers.length < poolSize && workersEnabled) workers.push(createWorker());
        });
        return worker;
    }

    if (workersEnabled) {
        for (let i = 0; i < poolSize; i++) {
            workers.push(createWorker());
        }
    } else {
        logger.warn(`[Storage] worker.js not found at ${workerPath}. Thread pool disabled; falling back to main-thread hashing.`);
    }

    async function runTask(type, payload) {
        if (!workersEnabled) {
            // Fallback: synchronous execution in main thread to prevent crash loops
            if (type === 'HASH') {
                const sha256 = crypto.createHash('sha256').update(payload.buffer).digest('hex');
                return { sha256 };
            }
            throw jsonrpc.INTERNAL_ERROR(`Unsupported worker task "${type}" in main-thread fallback`);
        }
        return new Promise((resolve, reject) => {
            const task = { type, payload, resolve, reject };
            queue.push(task);
            processQueue();
        });
    }

    /**
     * @why Each task carries a unique taskId echoed back by the worker.
     *      Without it, two tasks on the same worker both match `msg.type === "HASH_RESULT"`
     *      and the second task resolves with the first task's payload — causing cross-user
     *      SHA256 drift (unrelated assetIds claim the same content bytes). See
     *      issues/issue_20260425/REPORT.md for the 523 cross-user cases this caused in prod.
     */
    function processQueue() {
        if (activeTasks >= workers.length || queue.length === 0) return;

        const task = queue.shift();
        const worker = workers[activeTasks % workers.length]; // Simple distribution
        activeTasks++;
        const taskId = ++taskCounter;
        let settled = false;

        const settle = (fn) => {
            if (settled) return;
            settled = true;
            worker.off('message', onMessage);
            worker.off('error', onError);
            activeTasks--;
            processQueue();
            fn();
        };

        const onMessage = (msg) => {
            if (!msg || msg.taskId !== taskId) return;   // ← ignore other tasks' results
            if (msg.type === `${task.type}_RESULT`) {
                settle(() => task.resolve(msg.payload));
            } else if (msg.type === 'ERROR') {
                settle(() => task.reject(new Error(msg.payload)));
            }
        };

        const onError = (err) => {
            settle(() => task.reject(err));
        };

        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.postMessage({ taskId, type: task.type, payload: task.payload });
    }

    // --- Per-content-hash serialization (upload/delete critical sections) ---
    /**
     * @why upload's "are the bytes there" decision (store.exists → maybe skip put)
     *      and delete's "may I purge the bytes" decision (refcount decr → deleteMany)
     *      each pair a Redis read with an object-store action, and the object store
     *      cannot join a Redis transaction. Unserialized, the interleavings corrupt
     *      in both directions: an upload skips its put because the bytes exist, a
     *      concurrent delete of the last same-content record purges them, and the
     *      fresh record resolves to a 404 forever; two same-content uploads both
     *      miss the sha256 dedup index and mint duplicate records. A short per-sha
     *      advisory lock serializes exactly the operations that share a content
     *      hash — different content never contends, so the steady-state cost is one
     *      SET NX + one DEL per call.
     * @attention The TTL is a crash net, not a correctness boundary: critical
     *      sections are ms-scale (one put + a handful of Redis writes; thumbnail
     *      generation is the ceiling), so it only bites when a process dies
     *      mid-section — the lock then self-releases instead of wedging that hash.
     *      Release is GET-compare-DEL rather than an EVAL CAS: scripting isn't in
     *      the shared fake-redis test surface, and the compare only loses when OUR
     *      lock already expired — in which case not deleting is the safe failure.
     */
    const LOCK_TTL_MS = 30000;
    const LOCK_WAIT_MS = 10000;

    async function withContentLock(sha256, fn) {
        const lockKey = `${config.redis.sha256LockPrefix || `${config.redis.sha256Prefix}LOCK:`}${sha256}`;
        const token = generator.generateId(16);
        const deadline = clock.now() + LOCK_WAIT_MS;
        for (;;) {
            const acquired = await redisClient.set(lockKey, token, { NX: true, PX: LOCK_TTL_MS });
            if (acquired === 'OK' || acquired === true) break;
            if (clock.now() > deadline) {
                throw jsonrpc.INTERNAL_ERROR(`Timed out waiting for the content lock on ${sha256}`);
            }
            await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 50)));
        }
        try {
            return await fn();
        } finally {
            try {
                if ((await redisClient.get(lockKey)) === token) await redisClient.del(lockKey);
            } catch (_) { /* TTL releases it */ }
        }
    }

    // --- Per-asset authorization (toFix §6.4) ---
    // ctx = { user, permit } from the RPC perimeter (index.js). When ctx is
    // undefined the caller is internal (the /file route gate, tests, sibling
    // logic) and enforcement is skipped — the perimeter is where it binds.
    // Legacy assets without a visibility field behave as 'internal'.
    const VISIBILITIES = ['public', 'internal', 'private'];

    // Asset kinds. Absent/'file' = storage owns the bytes (every asset before this
    // existed). 'external' = a placeholder: the box's own service owns the bytes and
    // storage only holds the pointer + the reference identity (assetId), so business
    // entities can keep using assetIds uniformly for files storage never touches.
    // @why not a marker string inside the file content: that is in-band signaling —
    //      any consumer reading bytes without knowing the convention gets a string where
    //      a file should be, and (worse) two placeholders with identical marker text hash
    //      to the same sha256 and collide in the CAS dedup index (see upload step 2).
    //      A metadata field is out-of-band: sha256 stays null, so external assets never
    //      enter the dedup index at all.
    const EXTERNAL_KIND = 'external';

    function isInternalOrReservedHost(hostname) {
        if (!hostname || typeof hostname !== 'string') return true;
        let h = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
        if (!h) return true;
        const mappedHex = h.match(/^(?:::ffff:|(?:0+:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (mappedHex) {
            const hi = parseInt(mappedHex[1], 16);
            const lo = parseInt(mappedHex[2], 16);
            h = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        } else {
            const mappedDot = h.match(/^(?:::ffff:|(?:0+:){5}ffff:)(\d+\.\d+\.\d+\.\d+)$/);
            if (mappedDot) h = mappedDot[1];
        }
        return sharedIsInternalOrReservedHost(h);
    }

    const SYSTEM_BOT_RE = /^system\.[A-Za-z0-9_.:-]+$/;
    const ANON_USER_SET = new Set(['anonymous', 'guest', '']);

    function isScopedExternal(ctx) {
        return Boolean(ctx && ctx.owner && typeof ctx.owner === 'object');
    }

    function permittedOwners(ctx) {
        if (!isScopedExternal(ctx)) return [];
        const o = ctx.owner;
        const raw = Array.isArray(o.values) ? o.values : [o.value];
        const out = [];
        const seen = new Set();
        for (const v of raw) {
            if (v === undefined || v === null) continue;
            const s = String(v).trim();
            if (!s || seen.has(s)) continue;
            seen.add(s);
            out.push(s);
        }
        return out;
    }

    function effectiveUser(ctx) {
        if (isScopedExternal(ctx)) {
            const owners = permittedOwners(ctx);
            return owners.length === 1 ? owners[0] : null;
        }
        const raw = ctx && typeof ctx.user === 'string' ? ctx.user.trim() : '';
        if (!raw || ANON_USER_SET.has(raw.toLowerCase())) return null;
        return raw;
    }

    function matchesCallerOwner(ownerId, ctx) {
        if (!ownerId) return false;
        if (isScopedExternal(ctx)) {
            return permittedOwners(ctx).includes(String(ownerId));
        }
        const user = effectiveUser(ctx);
        return Boolean(user && String(ownerId) === user);
    }

    function isSystemBot(ctx) {
        return Boolean(ctx && typeof ctx.user === 'string' && SYSTEM_BOT_RE.test(ctx.user) && !isScopedExternal(ctx));
    }

    const PRINCIPAL_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

    function resolveOwner(onBehalfOf, ctx) {
        if (isScopedExternal(ctx)) {
            const owners = permittedOwners(ctx);
            if (owners.length === 0) {
                throw jsonrpc.FORBIDDEN('Invalid $owner constraint: no permitted owner values');
            }
            if (onBehalfOf !== undefined && onBehalfOf !== null && onBehalfOf !== '') {
                const target = typeof onBehalfOf === 'string' ? onBehalfOf.trim() : '';
                if (!target || !owners.includes(target)) {
                    throw jsonrpc.FORBIDDEN('onBehalfOf is outside caller\'s permitted $owner scope');
                }
                return target;
            }
            if (owners.length > 1) {
                throw jsonrpc.INVALID_PARAMS(`Ambiguous multi-value $owner scope; specify onBehalfOf within permitted owners (${owners.join(', ')})`);
            }
            return owners[0];
        }
        if (onBehalfOf !== undefined && onBehalfOf !== null && onBehalfOf !== '') {
            const allowed = ctx === undefined
                || (ctx && ctx.permit === 'admin' && !isScopedExternal(ctx))
                || isSystemBot(ctx);
            if (!allowed) {
                throw jsonrpc.FORBIDDEN('Only admin or system.* bot may set onBehalfOf');
            }
            if (typeof onBehalfOf !== 'string' || !PRINCIPAL_ID_RE.test(onBehalfOf.trim())) {
                throw jsonrpc.INVALID_PARAMS('onBehalfOf must be a valid principal identifier (1..64 chars)');
            }
            return onBehalfOf.trim();
        }
        return effectiveUser(ctx);
    }

    function isExpired(meta) {
        if (!meta || !meta.expiresAt) return false;
        const expMs = new Date(meta.expiresAt).getTime();
        return Number.isFinite(expMs) && expMs <= clock.now();
    }

    function canRead(meta, ctx) {
        if (isExpired(meta)) return false;
        if (ctx === undefined) return true;
        if (ctx && ctx.permit === 'admin' && !isScopedExternal(ctx)) return true;
        if (isSystemBot(ctx)) return true;
        const vis = meta.visibility || 'internal';
        if (vis === 'public') return true;
        if (isScopedExternal(ctx)) {
            return matchesCallerOwner(meta.owner, ctx);
        }
        const user = effectiveUser(ctx);
        if (vis === 'internal') {
            return !!user;
        }
        return !!(user && meta.owner && user === meta.owner);   // private
    }

    function canDelete(meta, ctx) {
        if (ctx === undefined) return true;
        if (ctx && ctx.permit === 'admin' && !isScopedExternal(ctx)) return true;
        if (isSystemBot(ctx)) return true;
        if (isScopedExternal(ctx)) {
            const owners = permittedOwners(ctx);
            if (meta.delegateDelete && owners.includes(String(meta.delegateDelete))) return true;
            return matchesCallerOwner(meta.owner, ctx);
        }
        const user = effectiveUser(ctx);
        if (user && meta.delegateDelete && user === meta.delegateDelete) return true;
        return !!(user && meta.owner && user === meta.owner);
    }

    function assertRead(meta, ctx) {
        if (!canRead(meta, ctx)) throw jsonrpc.FORBIDDEN(`No access to asset (visibility: ${meta.visibility || 'internal'})`);
    }

    // --- list() helpers ---------------------------------------------------------
    const decorate = (meta) => ({ ...meta, url: urlFor(meta), thumbnails: thumbnailsMapFor(meta.sha256, meta.mimeType, meta.visibility) });

    async function mgetMetas(ids) {
        if (!ids.length) return [];
        const raws = await redisClient.mGet(ids.map((id) => `${config.redis.assetPrefix}${id}`));
        return raws.map((raw) => (raw ? JSON.parse(raw) : null));
    }

    async function mgetDecorate(ids) {
        return (await mgetMetas(ids)).map((meta) => (meta ? decorate(meta) : null));
    }

    /**
     * Legacy full-scan path — was list()'s only non-admin/keyword path before the
     * visibility indexes below existed. Kept as the fallback for a deployment that
     * hasn't run deploy/migrate-storage-index.js yet: correct, just O(store size)
     * instead of O(page size).
     */
    async function legacyScanOwnedAndVisible(effOffset, effLimit, ctx) {
        const allIds = await redisClient.zRange(config.redis.assetIdSortedSet, 0, -1, { REV: true }); // SAFE: pre-migration fallback only
        const metas = await mgetMetas(allIds);
        const visibleMetas = metas.filter((meta) => meta && canRead(meta, ctx));
        return {
            items: visibleMetas.slice(effOffset, effOffset + effLimit).map(decorate),
            total: visibleMetas.length
        };
    }

    /**
     * Non-admin, no-keyword list() path.
     *
     * @why canRead is owner-or-visibility gated, and a plain Redis SET/ZSET has no
     *      secondary index on field values — so "which assets can THIS caller see"
     *      historically meant fetching every asset's metadata and checking each one.
     *      Instead, upload() now also indexes each asset into a by-owner ZSET and a
     *      public/internal visibility ZSET (see config.js); ZUNIONSTORE merges exactly
     *      the sets relevant to this ctx (own + public [+ internal if authenticated])
     *      into a throwaway key whose cardinality IS the exact total, then one bounded
     *      ZRANGE gets the page. Total work is now O(page size), not O(store size).
     * @attention Falls back to legacyScanOwnedAndVisible until the migration script has
     *      run (assetVisibilityIndexReadyKey unset) — never returns wrong results for
     *      an unmigrated deployment, just doesn't get the speedup yet.
     */
    async function listOwnedAndVisible(effOffset, effLimit, ctx) {
        const ready = await redisClient.exists(config.redis.assetVisibilityIndexReadyKey);
        if (!ready) return legacyScanOwnedAndVisible(effOffset, effLimit, ctx);

        const keys = [config.redis.assetPublicSortedSet];
        if (isScopedExternal(ctx)) {
            for (const own of permittedOwners(ctx)) {
                keys.push(`${config.redis.assetByOwnerPrefix}${own}`);
            }
        } else {
            const user = effectiveUser(ctx);
            if (user) {
                keys.push(config.redis.assetInternalSortedSet);
                keys.push(`${config.redis.assetByOwnerPrefix}${user}`);
            }
        }

        const tmpKey = `STORAGE:ASSETS:TMP:${generator.generateId(12)}`;
        const total = await redisClient.zUnionStore(tmpKey, keys, { AGGREGATE: 'MAX' });
        await redisClient.expire(tmpKey, 30); // safety net if the del in `finally` never runs
        try {
            const pageIds = await redisClient.zRange(tmpKey, '+inf', '-inf', {
                BY: 'SCORE', REV: true, LIMIT: { offset: effOffset, count: effLimit }
            });
            // canRead re-check is defense in depth (query construction already restricts
            // to sets this ctx can see) — cheap, and guards against a future key added
            // to `keys` without updating this filter to match.
            const items = (await mgetDecorate(pageIds)).filter((v) => v && canRead(v, ctx));
            return { items, total };
        } finally {
            await redisClient.del(tmpKey);
        }
    }

    /**
     * Keyword search — id / originalName / sha256, any caller (admin included).
     *
     * @why No secondary index on field VALUES (only on owner/visibility, which are
     *      coarse categories, not arbitrary text) — same limitation library/search.js
     *      documents. This still walks the full sorted set, but in bounded chunks
     *      (one MGET per chunk instead of one GET per asset via Promise.all), so peak
     *      memory and round-trips no longer scale with store size — total work still
     *      does in the worst case (rare/no keyword hits). A real fix needs RediSearch
     *      (api/library/indexer.js already exists, wired only into api/sample/ so far)
     *      — intentionally deferred; see CHANGELOG.
     */
    async function keywordSearch(kw, effOffset, effLimit, ctx) {
        const CHUNK = 200;
        const globalKey = config.redis.assetIdSortedSet;
        const visibleMetas = [];
        let upperBound = '+inf';

        while (true) {
            const chunkIds = await redisClient.zRange(globalKey, upperBound, '-inf', {
                BY: 'SCORE', REV: true, LIMIT: { offset: 0, count: CHUNK }
            });
            if (!chunkIds.length) break;

            const metas = await mgetMetas(chunkIds);
            for (const meta of metas) {
                if (meta && canRead(meta, ctx)) visibleMetas.push(meta);
            }

            if (chunkIds.length < CHUNK) break; // exhausted the set
            // Read-only full walk: stop once the caller is gone (ctx.signal = req.signal).
            throwIfAborted(ctx && ctx.signal);
            const lastScore = await redisClient.zScore(globalKey, chunkIds[chunkIds.length - 1]);
            upperBound = `(${lastScore}`;
        }

        const { items, total } = applySearch(visibleMetas, {
            keyword: kw,
            searchFields: ['id', 'originalName', 'sha256'],
            sortBy: 'createdAt',
            sortDir: 'desc',
            limit: effLimit,
            offset: effOffset,
        });
        return { items: items.map(decorate), total };
    }

    // --- URL / key helpers ---
    const extOf = (meta) => path.extname(meta.originalName || '');
    // Back-compat: legacy Redis records have `path` (= the relative object path) but no `key`.
    const objectKeyOf = (meta) => meta.key || meta.path || keyFor(meta.sha256, extOf(meta));
    const isImage = (mt) => (mt || '').startsWith('image/');
    const thumbLabels = () => Object.keys(thumbSizes);

    function thumbnailsMapFor(sha256, mimeType, visibility) {
        if (!sha256) return undefined;   // external placeholder — no bytes, no derivatives
        if (thumbMode !== 'pregenerate' || !isImage(mimeType)) return undefined;
        const visOpts = visibility ? { visibility } : { visibility: 'internal' };
        const map = {};
        for (const label of thumbLabels()) map[label] = store.resolveUrl(thumbKeyFor(sha256, label), visOpts);
        return map;
    }

    function urlFor(meta, size) {
        // External placeholder: storage holds no bytes for this asset, only a pointer to
        // the service that does. Resolution is the ONLY thing storage contributes — it
        // never proxies the payload (that is the entire point: a large file must not flow
        // through the JSON-RPC plane). No thumbnails either; there is nothing to derive
        // them from, so a size hint is ignored rather than answered with a broken URL.
        if (meta.kind === EXTERNAL_KIND) return meta.externalUrl || null;
        const visOpts = { visibility: meta.visibility || 'internal' };
        if (size && thumbMode === 'pregenerate' && isImage(meta.mimeType) && thumbSizes[size]) {
            return store.resolveUrl(thumbKeyFor(meta.sha256, size), visOpts);
        }
        return store.resolveUrl(objectKeyOf(meta), visOpts);
    }

    async function generateThumbnails(buffer, sha256, mimeType, visibility = 'internal') {
        if (thumbMode !== 'pregenerate' || !sharp || !isImage(mimeType)) return;
        const quality = await cfg.get('thumbnails.quality');
        for (const [label, px] of Object.entries(thumbSizes)) {
            try {
                const buf = await sharp(buffer)
                    .resize(px, px, { fit: 'inside', withoutEnlargement: true })
                    .jpeg({ quality })
                    .toBuffer();
                await store.put(thumbKeyFor(sha256, label), buf, { contentType: 'image/jpeg', meta: { visibility } });
            } catch (e) {
                logger.warn(`[Storage] thumbnail '${label}' failed for ${sha256}: ${e.message}`);
            }
        }
    }

    const expiresSortedSet = (config.redis && config.redis.assetExpiresSortedSet) || 'STORAGE:ASSETS:EXPIRES';
    const ticketPrefix = (config.redis && config.redis.uploadTicketPrefix) || 'STORAGE:TICKET:';
    const maxDirectBytes = (config.storage && config.storage.maxDirectBytes) || 128 * 1024 * 1024;

    function validateTtlSec(ttlSec) {
        if (ttlSec === undefined || ttlSec === null) return null;
        const n = Number(ttlSec);
        if (!Number.isFinite(n) || n <= 0 || n > 31536000) {
            throw jsonrpc.INVALID_PARAM('ttlSec must be a positive number of seconds (max 31536000)');
        }
        return Math.round(n);
    }

    async function mintAndIndexAsset({ filename, mimeType, sha256, size, key, owner, vis, ttlSecVal, delegateDelete }) {
        let assetId;
        let success = false;
        let attempts = 0;
        const maxAttempts = 10;
        const assetPrefix = config.redis.assetPrefix;

        while (!success && attempts < maxAttempts) {
            assetId = generator.generateId(config.idLengths.asset);
            const result = await redisClient.set(`${assetPrefix}${assetId}`, JSON.stringify({}), { NX: true });
            if (result === 'OK' || result === true) success = true;
            else attempts++;
        }

        if (!success) throw jsonrpc.INTERNAL_ERROR(`Failed to generate unique assetId after ${maxAttempts} attempts`);

        const nowMs = clock.now();
        const createdAtIso = new Date(nowMs).toISOString();
        const expiresAtMs = ttlSecVal ? (nowMs + ttlSecVal * 1000) : null;

        const metadata = {
            id: assetId,
            originalName: filename || 'unnamed',
            mimeType: mimeType || 'application/octet-stream',
            sha256,
            size,
            key,
            path: key, // kept for back-compat with consumers reading `path`
            owner,                 // toFix §6.4 — who uploaded (UID string, null = unowned/legacy)
            visibility: vis,       // 'public' | 'internal' | 'private'
            ...(delegateDelete ? { delegateDelete: String(delegateDelete) } : {}),
            ...(expiresAtMs ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
            createdAt: createdAtIso
        };

        const multi = redisClient.multi();
        multi.set(`${assetPrefix}${assetId}`, JSON.stringify(metadata));
        multi.zAdd(config.redis.assetIdSortedSet, { score: nowMs, value: assetId });
        multi.set(`${config.redis.sha256Prefix}${sha256}`, assetId);

        if (owner) {
            multi.zAdd(`${config.redis.assetByOwnerPrefix}${owner}`, { score: nowMs, value: assetId });
        }
        if (vis === 'public') {
            multi.zAdd(config.redis.assetPublicSortedSet, { score: nowMs, value: assetId });
        } else if (vis === 'internal') {
            multi.zAdd(config.redis.assetInternalSortedSet, { score: nowMs, value: assetId });
        }
        if (expiresAtMs) {
            multi.zAdd(expiresSortedSet, { score: expiresAtMs, value: assetId });
        }
        multi.incr(`${config.redis.sha256RefcountPrefix}${sha256}`);
        await multi.exec();

        return { ...metadata, url: urlFor(metadata), thumbnails: thumbnailsMapFor(sha256, metadata.mimeType, vis) };
    }

    return {
        /**
         * upload — hash, dedup, persist bytes to the provider, generate thumbnails.
         */
        async upload({ file, filename, mimeType, visibility, ttlSec, delegateDelete, onBehalfOf }, ctx) {
            const buffer = Buffer.from(file, 'base64');

            // toFix §6.4 — ownership + visibility recorded at birth.
            const owner = resolveOwner(onBehalfOf, ctx);
            const vis = visibility || (config.storage && config.storage.defaultVisibility) || 'internal';
            if (!VISIBILITIES.includes(vis)) {
                throw jsonrpc.INVALID_PARAMS(`visibility must be one of: ${VISIBILITIES.join(', ')}`);
            }
            const ttlSecVal = validateTtlSec(ttlSec);

            // 1. Calculate SHA256 in Worker
            const { sha256 } = await runTask('HASH', { buffer });
            const ext = filename ? path.extname(filename) : '';
            const key = keyFor(sha256, ext);

            // Steps 2–6 hold the per-content lock: the dedup read (2), the byte-existence
            // decision (3) and the record+refcount write (6) all race a concurrent
            // delete's purge — and each other — without it. See withContentLock's @why.
            return withContentLock(sha256, async () => {
                // 2. Fast dedup via Redis sha256 index (O(1)).
                const existingId = await redisClient.get(`${config.redis.sha256Prefix}${sha256}`);
                if (existingId && !ttlSecVal) {
                    const raw = await redisClient.get(`${config.redis.assetPrefix}${existingId}`);
                    if (raw) {
                        const meta = JSON.parse(raw);
                        if ((meta.owner || null) === owner && !isExpired(meta) && (meta.visibility || 'internal') === vis) {
                            if (thumbMode === 'pregenerate' && isImage(mimeType || meta.mimeType)) {
                                generateThumbnails(buffer, sha256, mimeType || meta.mimeType, vis).catch(() => {});
                            }
                            return { ...meta, url: urlFor(meta), thumbnails: thumbnailsMapFor(meta.sha256, meta.mimeType, meta.visibility) };
                        }
                    }
                }

                // 3. Persist bytes to the object store (content-addressed key → idempotent)
                if (!(await store.exists(key)) || vis === 'public') {
                    await store.put(key, buffer, { contentType: mimeType || 'application/octet-stream', meta: { visibility: vis } });
                }

                // 4. Pre-generate thumbnails (awaited so the returned URLs resolve immediately)
                await generateThumbnails(buffer, sha256, mimeType, vis);

                // 5 & 6. Generate System Asset ID and persist metadata + indexes + refcount
                return mintAndIndexAsset({
                    filename,
                    mimeType,
                    sha256,
                    size: buffer.length,
                    key,
                    owner,
                    vis,
                    ttlSecVal,
                    delegateDelete,
                });
            });
        },

        /**
         * presign — issue a short-lived direct-upload ticket + presigned PUT URL (or CAS instant dedup).
         */
        async presign({ filename, mimeType, size, sha256, visibility, ttlSec, delegateDelete, onBehalfOf } = {}, ctx) {
            if (!sha256 || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
                throw jsonrpc.INVALID_PARAM('sha256 must be a 64-character lowercase hex string');
            }
            const cleanSha = sha256.toLowerCase();
            const numSize = Number(size);
            if (!Number.isInteger(numSize) || numSize <= 0 || numSize > maxDirectBytes) {
                throw jsonrpc.INVALID_PARAM(`size must be a positive integer <= ${maxDirectBytes}`);
            }
            const vis = visibility || (config.storage && config.storage.defaultVisibility) || 'internal';
            if (!VISIBILITIES.includes(vis)) {
                throw jsonrpc.INVALID_PARAMS(`visibility must be one of: ${VISIBILITIES.join(', ')}`);
            }
            const ttlSecVal = validateTtlSec(ttlSec);
            const owner = resolveOwner(onBehalfOf, ctx);
            const issuer = effectiveUser(ctx);
            const ext = filename ? path.extname(filename) : '';
            const key = keyFor(cleanSha, ext);
            const contentType = mimeType || 'application/octet-stream';

            const alreadyExists = Boolean(await store.exists(key));
            let uploadUrl = null;
            if (!alreadyExists) {
                if (typeof store.presignPut !== 'function') {
                    throw jsonrpc.INTERNAL_ERROR('Configured storage provider does not support presignPut');
                }
                const signed = store.presignPut(key, { expires: 1800, contentType });
                uploadUrl = signed && signed.uploadUrl ? signed.uploadUrl : null;
            }

            const ticket = generator.generateId(24);
            const nowMs = clock.now();
            const expiresAtMs = nowMs + 1800 * 1000;
            const ticketRecord = {
                ticket,
                sha256: cleanSha,
                size: numSize,
                filename: filename || 'unnamed',
                mimeType: contentType,
                visibility: vis,
                ttlSec: ttlSecVal,
                delegateDelete: delegateDelete ? String(delegateDelete) : null,
                key,
                owner,
                issuer,
                createdAt: nowMs,
                expiresAt: expiresAtMs,
            };
            await redisClient.set(`${ticketPrefix}${ticket}`, JSON.stringify(ticketRecord), { EX: 1800 });

            return {
                ticket,
                alreadyExists,
                uploadUrl,
                key,
                contentType,
                expiresAt: new Date(expiresAtMs).toISOString(),
            };
        },

        /**
         * commit — verify uploaded bytes against the presigned ticket and create the asset record.
         */
        async commit({ ticket } = {}, ctx) {
            if (!ticket || typeof ticket !== 'string') {
                throw jsonrpc.INVALID_PARAM('ticket is required');
            }
            const tKey = `${ticketPrefix}${ticket}`;
            const raw = await redisClient.get(tKey);
            if (!raw) {
                throw jsonrpc.INVALID_PARAM('Invalid, expired, or already committed upload ticket');
            }
            const ticketData = JSON.parse(raw);
            if (ticketData.expiresAt && ticketData.expiresAt <= clock.now()) {
                await redisClient.del(tKey);
                throw jsonrpc.INVALID_PARAM('Upload ticket has expired');
            }

            const caller = effectiveUser(ctx);
            const isAdmin = ctx === undefined || (ctx && ctx.permit === 'admin' && !isScopedExternal(ctx));
            const ticketIssuer = ticketData.issuer !== undefined ? ticketData.issuer : ticketData.owner;
            const callerMatchesTicket = isScopedExternal(ctx)
                ? (matchesCallerOwner(ticketData.owner, ctx) || matchesCallerOwner(ticketIssuer, ctx))
                : ((ticketIssuer || null) === (caller || null) || (ticketData.owner || null) === (caller || null));
            if (!isAdmin && !callerMatchesTicket) {
                throw jsonrpc.FORBIDDEN('Cannot commit another principal\'s upload ticket');
            }

            const removed = await redisClient.del(tKey);
            if (!removed) {
                throw jsonrpc.INVALID_PARAM('Upload ticket was already committed');
            }

            const { sha256, size, filename, mimeType, visibility: vis, ttlSec: ttlSecVal, delegateDelete, key, owner } = ticketData;

            return withContentLock(sha256, async () => {
                let obj;
                try {
                    obj = await store.get(key);
                } catch (_) {
                    obj = null;
                }
                if (!obj || !Buffer.isBuffer(obj.content)) {
                    throw jsonrpc.INVALID_PARAM('Object bytes not found in store for ticket');
                }
                const buffer = obj.content;
                const { sha256: actualSha } = await runTask('HASH', { buffer });
                if (buffer.length !== size || actualSha !== sha256) {
                    const refcountKey = `${config.redis.sha256RefcountPrefix}${sha256}`;
                    if (!(await redisClient.exists(refcountKey)) && typeof store.delete === 'function') {
                        await store.delete(key).catch(() => {});
                    }
                    throw jsonrpc.INVALID_PARAM('Uploaded object size or sha256 does not match presigned ticket');
                }

                if (vis === 'public' && typeof store.put === 'function') {
                    await store.put(key, buffer, { contentType: mimeType, meta: { visibility: 'public' } });
                }

                await generateThumbnails(buffer, sha256, mimeType, vis);

                return mintAndIndexAsset({
                    filename,
                    mimeType,
                    sha256,
                    size: buffer.length,
                    key,
                    owner,
                    vis,
                    ttlSecVal,
                    delegateDelete,
                });
            });
        },

        /**
         * list — keyword (id / originalName / sha256) + pagination. See the
         * keywordSearch / listOwnedAndVisible helpers above for the per-path why.
         */
        async list(params = {}, ctx) {
            // Both paging dialects, via the shared normalizer (this method hand-rolled the
            // same ?? fallback before library/pagination.js existed).
            const { limit: effLimit, offset: effOffset } = resolvePaging(params, { defaultLimit: 20 });
            const kw = (params.keyword || '').trim();
            const isAdmin = ctx === undefined || (ctx && ctx.permit === 'admin' && !isScopedExternal(ctx));

            if (kw) {
                return keywordSearch(kw, effOffset, effLimit, ctx);
            }

            if (isAdmin || isSystemBot(ctx)) {
                // Fast path: admin / unscoped system.* service bots / internal callers, bounded by-rank read.
                const total = await redisClient.zCard(config.redis.assetIdSortedSet);
                const pageIds = await redisClient.zRange(config.redis.assetIdSortedSet, effOffset, effOffset + effLimit - 1, { REV: true });
                const items = (await mgetDecorate(pageIds)).filter((v) => v && !isExpired(v));
                return { items, total };
            }

            return listOwnedAndVisible(effOffset, effLimit, ctx);
        },

        /**
         * get — asset metadata by ID.
         */
        async get({ id }, ctx) {
            const data = await redisClient.get(`${config.redis.assetPrefix}${id}`);
            if (!data) throw jsonrpc.ASSET_NOT_FOUND();
            const meta = JSON.parse(data);
            if (isExpired(meta)) {
                this.delete({ id }).catch(() => {});
                throw jsonrpc.ASSET_NOT_FOUND();
            }
            assertRead(meta, ctx);   // toFix §6.4 — visibility/owner gate at the perimeter
            return meta;
        },

        /**
         * resolve — map an asset ID (optionally a thumbnail size) to a public URL.
         */
        /**
         * external — register a placeholder for a file this storage does NOT hold.
         *
         * @why Large files (video, archives, dumps) cannot go through storage.asset.upload:
         *      it takes base64 over JSON-RPC through the Router (declared cap ~3.7MB binary,
         *      a 10s forward timeout, and the payload sits in memory three times over).
         *      Chunked/resumable upload is deliberately NOT in the frame — the requirements
         *      differ too much per box. Instead the box serves its own bytes and registers
         *      the pointer here, so the file still has an assetId and business entities keep
         *      referencing files uniformly (assetIds) whether or not storage holds them.
         * @attention What storage stops guaranteeing for these assets — state it, don't
         *      discover it:
         *   1. **Access control is the downstream service's job.** `visibility` still gates
         *      the RPC (who may resolve the pointer), but once the URL is out, storage does
         *      not sit on the byte path and cannot enforce anything. Handing a `public`
         *      external asset to a caller is handing out whatever that URL serves. This is
         *      the same two-layer trap docs/feedback/done/storage-visibility-semantics.md
         *      documented for the byte plane — here it is total, not partial.
         *   2. **`size` is declared, never verified.** Storage never sees the bytes; the
         *      value is whatever the registrant claimed. Do not bill or quota on it.
         *   3. **No sha256, therefore no dedup and no content identity.** Two registrations
         *      of the same underlying file are two assets.
         *   4. **No thumbnails / image processing** — nothing to derive them from.
         *   5. **The pointer can dangle.** If the box deletes its copy, this record still
         *      resolves to a dead URL. Storage cannot detect it; the owner must keep both
         *      sides in step (delete the asset when deleting the file).
         */
        async external({ url, filename, mimeType, size, visibility }, ctx) {
            if (!url || typeof url !== 'string') throw jsonrpc.INVALID_PARAM('url is required');
            // Only http(s): a pointer is handed to browsers and other clients, so file://
            // and friends are both useless and a small SSRF-shaped foot-gun.
            if (!/^https?:\/\//i.test(url)) throw jsonrpc.INVALID_PARAM('url must be http(s)');
            let parsedUrl;
            try {
                parsedUrl = new URL(url);
            } catch (_) {
                throw jsonrpc.INVALID_PARAM('url must be a valid http(s) URL');
            }
            if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
                throw jsonrpc.INVALID_PARAM('url must be http(s)');
            }
            if (process.env.STORAGE_ALLOW_INTERNAL_EXTERNAL_URL !== '1' && isInternalOrReservedHost(parsedUrl.hostname)) {
                throw jsonrpc.INVALID_PARAM('external url cannot target loopback, private, or metadata hosts');
            }

            const owner = resolveOwner(null, ctx);
            // Same normalization + validation as upload() (asset.js upload step 1).
            const vis = visibility || (config.storage && config.storage.defaultVisibility) || 'internal';
            if (!VISIBILITIES.includes(vis)) {
                throw jsonrpc.INVALID_PARAMS(`visibility must be one of: ${VISIBILITIES.join(', ')}`);
            }

            let assetId;
            let success = false;
            let attempts = 0;
            const assetPrefix = config.redis.assetPrefix;
            while (!success && attempts < 10) {
                assetId = generator.generateId(config.idLengths.asset);
                const r = await redisClient.set(`${assetPrefix}${assetId}`, JSON.stringify({}), { NX: true });
                if (r === 'OK' || r === true) success = true; else attempts++;
            }
            if (!success) throw jsonrpc.INTERNAL_ERROR('Failed to generate unique assetId after 10 attempts');

            const metadata = {
                id: assetId,
                kind: EXTERNAL_KIND,
                externalUrl: url,
                originalName: filename || 'unnamed',
                mimeType: mimeType || 'application/octet-stream',
                // sha256/key/path stay null: no bytes ⇒ never joins the CAS dedup index,
                // never gets a refcount, and delete() must not try to purge an object.
                sha256: null,
                size: Number.isFinite(size) ? size : null,
                sizeVerified: false,
                key: null,
                path: null,
                owner,
                visibility: vis,
                createdAt: new Date().toISOString()
            };

            await redisClient.set(`${assetPrefix}${assetId}`, JSON.stringify(metadata));
            const createdAtMs = new Date(metadata.createdAt).getTime();
            await redisClient.zAdd(config.redis.assetIdSortedSet, { score: createdAtMs, value: assetId });
            if (owner) await redisClient.zAdd(`${config.redis.assetByOwnerPrefix}${owner}`, { score: createdAtMs, value: assetId });
            if (vis === 'public') await redisClient.zAdd(config.redis.assetPublicSortedSet, { score: createdAtMs, value: assetId });
            else if (vis === 'internal') await redisClient.zAdd(config.redis.assetInternalSortedSet, { score: createdAtMs, value: assetId });

            return { ...metadata, url: urlFor(metadata) };
        },

        async resolve({ id, size }, ctx) {
            const meta = await this.get({ id }, ctx); // validates existence + access
            return { url: urlFor(meta, size) };
        },

        /**
         * delete — remove metadata + index, and the object (incl. thumbnails) when
         *          no other asset record references the same sha256 (CAS refcount).
         */
        async delete({ id }, ctx) {
            const data = await redisClient.get(`${config.redis.assetPrefix}${id}`);
            if (!data) throw jsonrpc.ASSET_NOT_FOUND();
            const meta = JSON.parse(data);

            // toFix §6.4 — delete is owner-or-admin only (visibility never grants delete).
            if (!canDelete(meta, ctx)) throw jsonrpc.FORBIDDEN('Only the owner or an admin can delete this asset');

            // DEL's return value is the concurrency arbiter: N racing deletes of the same
            // id all pass the guards above (they read the same meta), but exactly one
            // observes 1 here and owns the cleanup — the rest surface the same NOT_FOUND
            // they'd have seen arriving a moment later. Without this, every racer reaches
            // the refcount decr below, one removed record decrements a shared sha256 N
            // times, and the bytes get purged while sibling records still reference them.
            const removeRecord = async () => {
                const removed = await redisClient.del(`${config.redis.assetPrefix}${id}`);
                if (!removed) throw jsonrpc.ASSET_NOT_FOUND();
                await redisClient.zRem(config.redis.assetIdSortedSet, id);
                await redisClient.zRem(expiresSortedSet, id);
                if (meta.owner) await redisClient.zRem(`${config.redis.assetByOwnerPrefix}${meta.owner}`, id);
                if (meta.visibility === 'public') await redisClient.zRem(config.redis.assetPublicSortedSet, id);
                else if (meta.visibility === 'internal') await redisClient.zRem(config.redis.assetInternalSortedSet, id);
            };

            // External placeholder: storage never held bytes for it, so there is no object
            // to purge and no refcount to decrement (⇒ no content lock either). Touching
            // either would be wrong — sha256 is null, so the key would be `...REFCOUNT:null`
            // (a shared bucket every external asset would fight over) and the pre-migration
            // fallback below would full-scan for `m.sha256 === null` and happily "purge" on
            // the first match.
            if (meta.kind === EXTERNAL_KIND) {
                await removeRecord();
                return { deleted: id };
            }

            // The refcount decision + the object-store purge must not interleave with an
            // upload's byte-existence decision for the same content — see withContentLock.
            return withContentLock(meta.sha256, async () => {
                await removeRecord();

                try {
                    const refcountKey = `${config.redis.sha256RefcountPrefix}${meta.sha256}`;
                    let purge;
                    if (await redisClient.exists(refcountKey)) {
                        // Fast path: O(1). Every asset created after this fix incremented this
                        // counter at upload time; deploy/migrate-storage-index.js backfills it
                        // for content that predates the counter.
                        purge = (await redisClient.decr(refcountKey)) <= 0;
                        if (purge) await redisClient.del(refcountKey);
                    } else {
                        // No counter for this hash yet (pre-migration content) — fall back to
                        // the full scan rather than assume refcount 0, which could delete bytes
                        // another asset record still references.
                        const remaining = await redisClient.zRange(config.redis.assetIdSortedSet, 0, -1); // SAFE: pre-migration fallback only
                        const metas = await mgetMetas(remaining);
                        purge = !metas.some((m) => m && m.sha256 === meta.sha256);
                    }
                    if (purge) {
                        const keys = [objectKeyOf(meta), ...thumbLabels().map((l) => thumbKeyFor(meta.sha256, l))];
                        await store.deleteMany(keys);
                    }
                } catch (e) {
                    logger.warn(`[Storage] delete cleanup for ${id} failed: ${e.message}`);
                }

                return { deleted: id };
            });
        },

        /**
         * reap — sweep and purge expired TTL assets (admin or unscoped system.* bot).
         */
        async reap({ limit = 100 } = {}, ctx) {
            if (ctx !== undefined) {
                const isAdmin = Boolean(ctx && ctx.permit === 'admin' && !isScopedExternal(ctx));
                if (!isAdmin && !isSystemBot(ctx)) {
                    throw jsonrpc.UNAUTHORIZED('Only admin or system.* bot can reap expired assets');
                }
            }
            const maxItems = Math.max(1, Math.min(Number(limit) || 100, 1000));
            const nowMs = clock.now();
            const expiredIds = await redisClient.zRange(expiresSortedSet, '-inf', String(nowMs), {
                BY: 'SCORE',
                LIMIT: { offset: 0, count: maxItems },
            });
            const reaped = [];
            for (const id of expiredIds || []) {
                try {
                    await this.delete({ id });
                    reaped.push(id);
                } catch (_) {
                    await redisClient.zRem(expiresSortedSet, id).catch(() => {});
                }
            }
            return { scanned: (expiredIds || []).length, reaped: reaped.length, ids: reaped };
        },

        /**
         * thumbnailRebuild — regenerate thumbnails for image assets from the stored
         *                    original (read back from the provider).
         */
        async thumbnailRebuild({ force = false, id } = {}, ctx) {
            if (ctx !== undefined) {
                const isAdmin = Boolean(ctx && ctx.permit === 'admin' && !isScopedExternal(ctx));
                if (!id) {
                    if (!isAdmin) {
                        throw jsonrpc.UNAUTHORIZED('Full thumbnail rebuild requires admin privilege');
                    }
                } else if (!isAdmin) {
                    const rawTarget = await redisClient.get(`${config.redis.assetPrefix}${id}`);
                    if (!rawTarget) {
                        if (!effectiveUser(ctx)) throw jsonrpc.UNAUTHORIZED();
                    } else {
                        const targetMeta = JSON.parse(rawTarget);
                        if (!canDelete(targetMeta, ctx)) {
                            throw jsonrpc.UNAUTHORIZED('Only the asset owner or an admin can rebuild thumbnails for this asset');
                        }
                    }
                }
            }
            if (!sharp) throw jsonrpc.INTERNAL_ERROR('sharp is not installed on this server');
            if (thumbMode !== 'pregenerate') throw jsonrpc.INTERNAL_ERROR(`thumbnailRebuild requires storage.thumbnails.mode='pregenerate' (current: '${thumbMode}')`);

            const quality = await cfg.get('thumbnails.quality');
            const assetIds = id ? [id] : await redisClient.zRange(config.redis.assetIdSortedSet, 0, -1); // SAFE: small

            let processed = 0, skipped = 0, failed = 0;
            const errors = [];

            for (const assetId of assetIds) {
                const raw = await redisClient.get(`${config.redis.assetPrefix}${assetId}`);
                if (!raw) continue;
                const meta = JSON.parse(raw);
                if (!isImage(meta.mimeType)) { skipped++; continue; }
                // External placeholders have no stored original to read back from — an
                // image/* mimeType would otherwise send this into the provider for bytes
                // that were never there.
                if (meta.kind === EXTERNAL_KIND) { skipped++; continue; }

                let original;
                try {
                    original = (await store.get(objectKeyOf(meta))).content;
                } catch (e) {
                    skipped++;
                    continue;
                }

                let anyGenerated = false;
                for (const [label, px] of Object.entries(thumbSizes)) {
                    const thumbKey = thumbKeyFor(meta.sha256, label);
                    if (!force && await store.exists(thumbKey)) continue;
                    try {
                        const buf = await sharp(original)
                            .resize(px, px, { fit: 'inside', withoutEnlargement: true })
                            .jpeg({ quality })
                            .toBuffer();
                        await store.put(thumbKey, buf, { contentType: 'image/jpeg', meta: { visibility: meta.visibility || 'internal' } });
                        anyGenerated = true;
                    } catch (err) {
                        failed++;
                        errors.push({ id: assetId, size: label, error: err.message });
                    }
                }
                if (anyGenerated) processed++;
                else skipped++;
            }

            return { processed, skipped, failed, total: assetIds.length, errors };
        },

        /**
         * multiResolve — batch resolve asset IDs to URLs.
         */
        async multiResolve({ ids }, ctx) {
            if (!ids || !Array.isArray(ids)) throw jsonrpc.INVALID_PARAM('ids must be an array');

            const results = await Promise.all(ids.map(async (id) => { // SAFE: small
                try {
                    const res = await this.resolve({ id }, ctx);
                    return { id, url: res.url };
                } catch (e) {
                    return { id, url: null, error: e.message };
                }
            }));

            return { items: results };
        }
    };
};
