/**
 * Entity Factory Declarative Equality Secondary Indexes
 * (`api/library/entity-field-index.js`)
 *
 * Maintains bounded Redis ZSET buckets (`score = toSortableMs(createdAt)`, `value = id`)
 * for opt-in `indexFields` declared on `createEntity(redis, { ..., indexFields })`.
 *
 * Key layout:
 *   - `${SERVICE}:${ENTITY}:IDX:F:${field}:${sha256-32-token}`  — ZSET of matching IDs
 *   - `${SERVICE}:${ENTITY}:IDX:KEYS:${field}`                  — SET of bucket keys per field
 *   - `${SERVICE}:${ENTITY}:IDX:READY`                          — SET of migrated/ready field names
 *
 * Security & correctness invariants:
 *   - Max 8 indexed scalar fields per entity; sensitiveFields roots can never be indexed or
 *     queried via `where`.
 *   - Values are hashed with type tags (`JSON.stringify([typeof v, v])`) — immune to Redis
 *     key injection, colon/control-char smuggling, and string/number/boolean collisions.
 *   - `status` in `where` NEVER bypasses soft-delete / `status` filtering (`P0-1`).
 *   - `migrateFieldIndexes()` is single-flight locked, chunks DELs (<=500), and reconciles
 *     concurrent writes/deletes before stamping `IDX:READY` (`P0-2`, `P1-2`).
 *   - Removed fields are lazily pruned from `IDX:READY` so remove-then-re-add never serves
 *     stale partial buckets (`P1-4`).
 *   - `intersectZsets()` probes large superset buckets via batched `zScore` rather than
 *     pulling `ZRANGE 0 -1` into Node heap (`P1-1`).
 */

const crypto = require('crypto');
const jsonrpc = require('./jsonrpc');
const clock = require('./clock');
const { withLock } = require('./lock');
const { throwIfAborted } = require('./abort');

const MAX_INDEX_FIELDS = 8;
const MAX_SCALAR_LEN = 256;
const SAFE_SEG_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_SEGS = new Set(['__proto__', 'prototype', 'constructor']);
const READ_CHUNK_SIZE = 500;
const DEL_CHUNK_SIZE = 500;
const ZSCORE_BATCH_SIZE = 200;
const MIGRATE_LOCK_TTL_MS = 120000;

function isPlainObject(v) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function isSafeFieldPath(p) {
    if (typeof p !== 'string') return false;
    const trimmed = p.trim();
    if (!trimmed || trimmed !== p || trimmed.length > 64) return false;
    const segs = trimmed.split('.');
    if (segs.length === 0 || segs.length > 4) return false;
    return segs.every((s) => SAFE_SEG_RE.test(s) && !FORBIDDEN_SEGS.has(s));
}

function isIndexableScalar(val) {
    if (typeof val === 'string') return val.length <= MAX_SCALAR_LEN;
    if (typeof val === 'number') return Number.isFinite(val);
    if (typeof val === 'boolean') return true;
    return false;
}

function encodeScalarToken(val) {
    if (!isIndexableScalar(val)) return null;
    return crypto.createHash('sha256')
        .update(JSON.stringify([typeof val, val]))
        .digest('hex')
        .slice(0, 32);
}

function getFieldValue(obj, fieldPath) {
    if (!obj || typeof obj !== 'object') return undefined;
    const segs = fieldPath.split('.');
    let cur = obj;
    for (const s of segs) {
        if (!cur || typeof cur !== 'object' || FORBIDDEN_SEGS.has(s)) return undefined;
        if (!Object.prototype.hasOwnProperty.call(cur, s)) return undefined;
        cur = cur[s];
    }
    return cur;
}

function createEntityFieldIndex({
    redis,
    serviceUpper,
    entityUpper,
    rawIndexFields = [],
    sensitiveFields = [],
    getIndexKey,
    getDataKey,
    readManyData,
    toSortableMs,
    yieldEventLoop,
}) {
    const sensitiveRoots = new Set(
        (Array.isArray(sensitiveFields) ? sensitiveFields : [])
            .filter((f) => typeof f === 'string' && f.trim())
            .map((f) => f.trim().split('.')[0])
    );

    if (rawIndexFields !== undefined && rawIndexFields !== null && !Array.isArray(rawIndexFields)) {
        throw new Error('[EntityFactory] indexFields must be an array of field paths');
    }

    const fields = [];
    const seen = new Set();
    for (const raw of (rawIndexFields || [])) {
        if (!isSafeFieldPath(raw)) {
            throw new Error(`[EntityFactory] Invalid indexField '${String(raw)}'`);
        }
        const root = raw.split('.')[0];
        if (sensitiveRoots.has(root)) {
            throw new Error(`[EntityFactory] Sensitive field '${raw}' cannot be declared in indexFields`);
        }
        if (seen.has(raw)) continue;
        seen.add(raw);
        fields.push(raw);
    }
    if (fields.length > MAX_INDEX_FIELDS) {
        throw new Error(`[EntityFactory] indexFields supports at most ${MAX_INDEX_FIELDS} fields (got ${fields.length})`);
    }

    const enabled = fields.length > 0;
    const fieldSet = new Set(fields);
    const rootFields = Array.from(new Set(fields.map((f) => f.split('.')[0])));

    const canWriteZset = enabled && typeof redis.zAdd === 'function' && typeof redis.zRem === 'function';
    const canReadZset = canWriteZset
        && typeof redis.zRange === 'function'
        && typeof redis.zCard === 'function'
        && typeof redis.sMembers === 'function';

    const readyKey = () => `${serviceUpper}:${entityUpper}:IDX:READY`;
    const trackKey = (field) => `${serviceUpper}:${entityUpper}:IDX:KEYS:${field}`;
    const bucketKey = (field, token) => `${serviceUpper}:${entityUpper}:IDX:F:${field}:${token}`;
    const migrateLockKey = () => `${serviceUpper}:${entityUpper}:IDX:LOCK:MIGRATE`;

    let readyPrunedOnce = false;
    let localMigrateInFlight = false;

    /**
     * P1-4: Prune any stale field names in IDX:READY that are no longer declared in this
     * factory's `indexFields`. Runs once per factory instance (even when `indexFields` is
     * empty!) so removing a field in Release N and re-adding it in Release N+1 never trusts
     * a stale `IDX:READY` entry from Release N-1.
     */
    async function ensureStaleReadyPruned() {
        if (readyPrunedOnce) return;
        readyPrunedOnce = true;
        if (typeof redis.sMembers !== 'function' || typeof redis.sRem !== 'function') return;
        try {
            const members = await redis.sMembers(readyKey()) || [];
            const stale = members.filter((m) => !fieldSet.has(m));
            if (stale.length > 0) {
                for (const s of stale) await redis.sRem(readyKey(), s);
            }
        } catch (_) { /* best-effort */ }
    }

    function validateWhere(where) {
        if (where === undefined || where === null) return null;
        if (!isPlainObject(where)) {
            throw jsonrpc.INVALID_PARAM('where must be a plain object mapping field paths to scalar values');
        }
        const entries = Object.entries(where);
        if (entries.length === 0) return null;
        if (entries.length > MAX_INDEX_FIELDS) {
            throw jsonrpc.INVALID_PARAM(`where supports at most ${MAX_INDEX_FIELDS} fields`);
        }
        const parsed = [];
        for (const [k, v] of entries) {
            if (!isSafeFieldPath(k)) {
                throw jsonrpc.INVALID_PARAM(`where contains invalid field path '${k}'`);
            }
            const root = k.split('.')[0];
            if (sensitiveRoots.has(root)) {
                throw jsonrpc.INVALID_PARAM(`where cannot filter on sensitive field '${k}'`);
            }
            if (!isIndexableScalar(v)) {
                throw jsonrpc.INVALID_PARAM(`where.${k} must be a scalar string (<= ${MAX_SCALAR_LEN} chars), finite number, or boolean`);
            }
            parsed.push([k, v, encodeScalarToken(v)]);
        }
        return parsed;
    }

    async function shouldMarkReadyOnEmpty() {
        await ensureStaleReadyPruned();
        if (!canWriteZset || typeof redis.sCard !== 'function') return false;
        try {
            const count = await redis.sCard(getIndexKey());
            return count === 0;
        } catch (_) {
            return false;
        }
    }

    function markReadyInMulti(multi) {
        if (!canWriteZset) return;
        for (const f of fields) {
            multi.sAdd(readyKey(), f);
        }
    }

    async function markReadyDirect() {
        if (!canWriteZset) return;
        for (const f of fields) {
            await redis.sAdd(readyKey(), f);
        }
    }

    function addToMulti(multi, id, data) {
        if (!canWriteZset || !data) return;
        const score = toSortableMs(data.createdAt);
        for (const f of fields) {
            const tok = encodeScalarToken(getFieldValue(data, f));
            if (!tok) continue;
            const bk = bucketKey(f, tok);
            multi.zAdd(bk, { score, value: id });
            multi.sAdd(trackKey(f), bk);
        }
    }

    async function addDirect(id, data) {
        if (!canWriteZset || !data) return;
        const score = toSortableMs(data.createdAt);
        for (const f of fields) {
            const tok = encodeScalarToken(getFieldValue(data, f));
            if (!tok) continue;
            const bk = bucketKey(f, tok);
            await redis.zAdd(bk, { score, value: id });
            if (typeof redis.sAdd === 'function') await redis.sAdd(trackKey(f), bk);
        }
    }

    function updateInMulti(multi, id, before, next) {
        if (!canWriteZset || !next) return;
        const score = toSortableMs(next.createdAt);
        for (const f of fields) {
            const oldTok = before ? encodeScalarToken(getFieldValue(before, f)) : null;
            const newTok = encodeScalarToken(getFieldValue(next, f));
            if (oldTok === newTok) continue;
            if (oldTok) multi.zRem(bucketKey(f, oldTok), id);
            if (newTok) {
                const bk = bucketKey(f, newTok);
                multi.zAdd(bk, { score, value: id });
                multi.sAdd(trackKey(f), bk);
            }
        }
    }

    async function updateDirect(id, before, next) {
        if (!canWriteZset || !next) return;
        const score = toSortableMs(next.createdAt);
        for (const f of fields) {
            const oldTok = before ? encodeScalarToken(getFieldValue(before, f)) : null;
            const newTok = encodeScalarToken(getFieldValue(next, f));
            if (oldTok === newTok) continue;
            if (oldTok) await redis.zRem(bucketKey(f, oldTok), id);
            if (newTok) {
                const bk = bucketKey(f, newTok);
                await redis.zAdd(bk, { score, value: id });
                if (typeof redis.sAdd === 'function') await redis.sAdd(trackKey(f), bk);
            }
        }
    }

    function removeFromMulti(multi, id, existing) {
        if (!canWriteZset || !existing) return;
        for (const f of fields) {
            const tok = encodeScalarToken(getFieldValue(existing, f));
            if (tok) multi.zRem(bucketKey(f, tok), id);
        }
    }

    async function removeDirect(id, existing) {
        if (!canWriteZset || !existing) return;
        for (const f of fields) {
            const tok = encodeScalarToken(getFieldValue(existing, f));
            if (tok) await redis.zRem(bucketKey(f, tok), id);
        }
    }

    async function readReadyFields() {
        await ensureStaleReadyPruned();
        if (!canReadZset) return new Set();
        try {
            const members = await redis.sMembers(readyKey()) || [];
            return new Set(members.filter((m) => fieldSet.has(m)));
        } catch (_) {
            return new Set();
        }
    }

    async function filterIdsByZsetMembership(ids, targetKey, targetCard, signal = null) {
        if (ids.length === 0) return [];
        const canPipelineScore = typeof redis.zScore === 'function' || typeof redis.multi === 'function';
        // P1-1: Never materialize a huge superset bucket (e.g. status:ACTIVE) via ZRANGE 0 -1
        if (canPipelineScore && targetCard > ids.length * 2 && targetCard > 500) {
            const kept = [];
            for (let j = 0; j < ids.length; j += ZSCORE_BATCH_SIZE) {
                const batch = ids.slice(j, j + ZSCORE_BATCH_SIZE);
                let scores;
                if (typeof redis.multi === 'function' && typeof redis.multi().zScore === 'function') {
                    const pipe = redis.multi();
                    for (const id of batch) pipe.zScore(targetKey, id);
                    scores = await pipe.exec();
                } else if (typeof redis.zScore === 'function') {
                    scores = await Promise.all(batch.map((id) => redis.zScore(targetKey, id)));
                } else {
                    const otherSet = new Set(await redis.zRange(targetKey, 0, -1));
                    return ids.filter((id) => otherSet.has(id));
                }
                for (let k = 0; k < batch.length; k++) {
                    if (scores[k] !== null && scores[k] !== undefined) kept.push(batch[k]);
                }
                if (j + ZSCORE_BATCH_SIZE < ids.length) {
                    await yieldEventLoop();
                    throwIfAborted(signal);
                }
            }
            return kept;
        }
        const otherSet = new Set(await redis.zRange(targetKey, 0, -1));
        return ids.filter((id) => otherSet.has(id));
    }

    // `signal`: optional caller AbortSignal — only ever passed from read-only list() paths.
    async function intersectZsets(zsetKeys, signal = null) {
        if (zsetKeys.length === 0) return [];
        const cards = await Promise.all(zsetKeys.map((k) => redis.zCard(k)));
        for (const c of cards) {
            if (c === 0) return [];
        }
        const pairs = zsetKeys.map((k, i) => ({ key: k, card: cards[i] }));
        pairs.sort((a, b) => a.card - b.card);

        let ids = await redis.zRange(pairs[0].key, 0, -1, { REV: true });
        for (let i = 1; i < pairs.length && ids.length > 0; i++) {
            throwIfAborted(signal);
            ids = await filterIdsByZsetMembership(ids, pairs[i].key, pairs[i].card, signal);
        }
        return ids;
    }

    function normalizePagingBounds(limit, offset) {
        let start = 0;
        if (offset !== undefined && offset !== null) {
            const n = Number(offset);
            if (!Number.isFinite(n)) throw jsonrpc.INVALID_PARAMS(`Invalid offset: ${offset}`);
            start = Math.max(0, Math.floor(n));
        }
        let lim = null; // null = unbounded (matches multiGet when limit is omitted or 0)
        if (limit !== undefined && limit !== null) {
            const n = Number(limit);
            if (!Number.isFinite(n)) throw jsonrpc.INVALID_PARAMS(`Invalid limit: ${limit}`);
            if (n < 0) throw jsonrpc.INVALID_PARAMS(`Invalid limit: ${limit}`);
            lim = Math.floor(n) > 0 ? Math.floor(n) : null;
        }
        return { start, lim };
    }

    /**
     * Plan an indexed lookup for `list({ where })`.
     */
    async function planWhereQuery({ parsedWhere, status, includeDeleted, hasExtraFilter, limit, offset, signal = null }) {
        const needsStatusFilter = !includeDeleted && Boolean(status);

        // P0-1: Enforce status/soft-delete filter BEFORE touching any index bucket.
        // If caller passes `where: { status: 'DELETED' }` while `includeDeleted=false` and
        // `status='ACTIVE'`, the intersection is provably empty — never bypass soft-delete!
        if (parsedWhere && parsedWhere.length > 0 && needsStatusFilter) {
            for (const [field, expectedVal] of parsedWhere) {
                if (field === 'status' && expectedVal !== status) {
                    return { mode: 'empty', ids: [], total: 0, unindexedWhere: [] };
                }
            }
        }

        const { start, lim } = normalizePagingBounds(limit, offset);

        if (!canReadZset || !parsedWhere || parsedWhere.length === 0) {
            return { mode: 'fallback', unindexedWhere: parsedWhere || [] };
        }
        const ready = await readReadyFields();
        if (ready.size === 0) {
            return { mode: 'fallback', unindexedWhere: parsedWhere };
        }

        const zsetKeys = [];
        const unindexedWhere = [];
        let statusIndexed = false;

        for (const entry of parsedWhere) {
            const [field, , token] = entry;
            if (ready.has(field)) {
                zsetKeys.push(bucketKey(field, token));
                if (field === 'status') statusIndexed = true;
            } else {
                unindexedWhere.push(entry);
            }
        }

        if (zsetKeys.length === 0) {
            return { mode: 'fallback', unindexedWhere: parsedWhere };
        }

        if (needsStatusFilter && !statusIndexed && ready.has('status')) {
            const stTok = encodeScalarToken(status);
            if (stTok) {
                zsetKeys.push(bucketKey('status', stTok));
                statusIndexed = true;
            }
        }

        const canDirectPage = !hasExtraFilter
            && unindexedWhere.length === 0
            && (!needsStatusFilter || statusIndexed);

        if (zsetKeys.length === 1 && canDirectPage) {
            const total = await redis.zCard(zsetKeys[0]);
            if (total === 0) return { mode: 'empty', ids: [], total: 0, unindexedWhere: [] };
            if (start >= total) {
                return { mode: 'direct_paged', ids: [], total, unindexedWhere: [] };
            }
            const stop = lim !== null ? (start + lim - 1) : -1;
            const ids = await redis.zRange(zsetKeys[0], start, stop, { REV: true });
            return { mode: 'direct_paged', ids, total, unindexedWhere: [] };
        }

        const ids = zsetKeys.length === 1
            ? await redis.zRange(zsetKeys[0], 0, -1, { REV: true })
            : await intersectZsets(zsetKeys, signal);

        if (ids.length === 0) {
            return { mode: 'empty', ids: [], total: 0, unindexedWhere: [] };
        }

        if (canDirectPage) {
            const sliced = lim !== null ? ids.slice(start, start + lim) : ids.slice(start);
            return {
                mode: 'direct_paged',
                ids: sliced,
                total: ids.length,
                unindexedWhere: [],
            };
        }

        return { mode: 'candidate_ids', ids, total: 0, unindexedWhere };
    }

    function buildWherePredicate(parsedWhere) {
        if (!parsedWhere || parsedWhere.length === 0) return null;
        return (item) => {
            if (!item || typeof item !== 'object') return false;
            for (const [field, expected] of parsedWhere) {
                if (getFieldValue(item, field) !== expected) return false;
            }
            return true;
        };
    }

    async function deleteKeysChunked(keys) {
        if (!Array.isArray(keys) || keys.length === 0) return;
        for (let i = 0; i < keys.length; i += DEL_CHUNK_SIZE) {
            const chunk = keys.slice(i, i + DEL_CHUNK_SIZE);
            if (typeof redis.multi === 'function') {
                const multi = redis.multi();
                for (const k of chunk) multi.del(k);
                await multi.exec();
            } else {
                for (const k of chunk) await redis.del(k);
            }
            if (i + DEL_CHUNK_SIZE < keys.length) await yieldEventLoop();
        }
    }

    async function runWithMigrateLock(fn) {
        if (typeof redis.eval === 'function') {
            // withLock(redis, key, ttlMs, fn, opts): no waiting (retries: 0) — a concurrent run is a
            // CONFLICT, not a queue; autoExtend keeps the lease alive across long backfills.
            try {
                return await withLock(redis, migrateLockKey(), MIGRATE_LOCK_TTL_MS, () => fn(), { retries: 0, autoExtend: true });
            } catch (err) {
                if (err && err.code === 'LOCK_BUSY') {
                    throw jsonrpc.CONFLICT('migrateFieldIndexes() is already in progress');
                }
                throw err;
            }
        }
        if (localMigrateInFlight) {
            throw jsonrpc.CONFLICT('migrateFieldIndexes() is already in progress');
        }
        localMigrateInFlight = true;
        try {
            return await fn();
        } finally {
            localMigrateInFlight = false;
        }
    }

    /**
     * One-time / idempotent, single-flight locked backfill for declared `indexFields`.
     * Removes target fields from IDX:READY before wiping old buckets in chunks, then
     * reconciles any live creates/updates/deletes before re-stamping IDX:READY.
     */
    async function migrateFieldIndexes({ fields: subset = null, chunkSize = READ_CHUNK_SIZE } = {}) {
        if (!enabled) {
            await ensureStaleReadyPruned();
            return { migrated: 0, fields: [], durationMs: 0 };
        }
        if (!canWriteZset) {
            throw jsonrpc.INTERNAL_ERROR('Redis client does not support sorted-set field indexing');
        }
        let targetFields = fields;
        if (subset !== null && subset !== undefined) {
            if (!Array.isArray(subset)) {
                throw jsonrpc.INVALID_PARAM('fields must be an array of declared indexFields');
            }
            for (const f of subset) {
                if (!fieldSet.has(f)) {
                    throw jsonrpc.INVALID_PARAM(`Field '${String(f)}' is not declared in entity indexFields`);
                }
            }
            targetFields = Array.from(new Set(subset));
        }
        if (targetFields.length === 0) {
            return { migrated: 0, fields: [], durationMs: 0 };
        }

        const step = Math.max(1, Math.min(Math.floor(Number(chunkSize)) || READ_CHUNK_SIZE, 2000));

        return runWithMigrateLock(async () => {
            await ensureStaleReadyPruned();
            const startedAt = clock.now();

            // 1. Mark target fields NOT ready first, then wipe prior buckets in bounded chunks
            for (const f of targetFields) {
                if (typeof redis.sRem === 'function') await redis.sRem(readyKey(), f);
                const tk = trackKey(f);
                const oldBuckets = typeof redis.sMembers === 'function' ? (await redis.sMembers(tk) || []) : [];
                await deleteKeysChunked([...oldBuckets, tk]);
            }

            // 2. Snapshot INDEX AFTER wipe and backfill in chunks
            const allIds = await redis.sMembers(getIndexKey()) || []; // SAFE: maintenance backfill, chunked below
            const seenIds = new Set(allIds);
            const builtSnaps = new Map(); // id -> { updatedAt, tokens: Map<field, token> }
            let migrated = 0;

            const writeChunkEntries = async (slice, rows) => {
                if (typeof redis.multi === 'function') {
                    const multi = redis.multi();
                    let ops = 0;
                    for (let j = 0; j < slice.length; j++) {
                        const row = rows[j];
                        if (!row) continue;
                        const id = slice[j];
                        const score = toSortableMs(row.createdAt);
                        const tokMap = new Map();
                        migrated += 1;
                        for (const f of targetFields) {
                            const tok = encodeScalarToken(getFieldValue(row, f));
                            if (!tok) continue;
                            tokMap.set(f, tok);
                            const bk = bucketKey(f, tok);
                            multi.zAdd(bk, { score, value: id });
                            multi.sAdd(trackKey(f), bk);
                            ops += 1;
                        }
                        builtSnaps.set(id, { updatedAt: row.updatedAt, tokens: tokMap });
                    }
                    if (ops > 0) await multi.exec();
                } else {
                    for (let j = 0; j < slice.length; j++) {
                        const row = rows[j];
                        if (!row) continue;
                        const id = slice[j];
                        const score = toSortableMs(row.createdAt);
                        const tokMap = new Map();
                        migrated += 1;
                        for (const f of targetFields) {
                            const tok = encodeScalarToken(getFieldValue(row, f));
                            if (!tok) continue;
                            tokMap.set(f, tok);
                            const bk = bucketKey(f, tok);
                            await redis.zAdd(bk, { score, value: id });
                            if (typeof redis.sAdd === 'function') await redis.sAdd(trackKey(f), bk);
                        }
                        builtSnaps.set(id, { updatedAt: row.updatedAt, tokens: tokMap });
                    }
                }
            };

            for (let i = 0; i < allIds.length; i += step) {
                const slice = allIds.slice(i, i + step);
                const rows = await readManyData(slice.map(getDataKey));
                await writeChunkEntries(slice, rows);
                if (i + step < allIds.length) await yieldEventLoop();
            }

            // 3. Catch-up reconciliation for live creates/updates/deletes during rebuild
            const afterIds = await redis.sMembers(getIndexKey()) || [];
            const newIds = afterIds.filter((id) => !seenIds.has(id));
            if (newIds.length > 0) {
                for (let i = 0; i < newIds.length; i += step) {
                    const slice = newIds.slice(i, i + step);
                    const rows = await readManyData(slice.map(getDataKey));
                    await writeChunkEntries(slice, rows);
                    if (i + step < newIds.length) await yieldEventLoop();
                }
            }

            const builtIds = Array.from(builtSnaps.keys());
            for (let i = 0; i < builtIds.length; i += step) {
                const slice = builtIds.slice(i, i + step);
                const liveRows = await readManyData(slice.map(getDataKey));
                const multi = typeof redis.multi === 'function' ? redis.multi() : null;
                let fixOps = 0;
                for (let j = 0; j < slice.length; j++) {
                    const id = slice[j];
                    const snap = builtSnaps.get(id);
                    const live = liveRows[j];
                    if (!live) {
                        // Row was hard-deleted/destroyed during backfill → purge resurrected index entries
                        for (const [f, oldTok] of snap.tokens.entries()) {
                            if (multi) multi.zRem(bucketKey(f, oldTok), id);
                            else await redis.zRem(bucketKey(f, oldTok), id);
                            fixOps += 1;
                        }
                        continue;
                    }
                    if (live.updatedAt !== snap.updatedAt) {
                        const score = toSortableMs(live.createdAt);
                        for (const f of targetFields) {
                            const oldTok = snap.tokens.get(f) || null;
                            const newTok = encodeScalarToken(getFieldValue(live, f));
                            if (oldTok === newTok) continue;
                            if (oldTok) {
                                if (multi) multi.zRem(bucketKey(f, oldTok), id);
                                else await redis.zRem(bucketKey(f, oldTok), id);
                                fixOps += 1;
                            }
                            if (newTok) {
                                const bk = bucketKey(f, newTok);
                                if (multi) {
                                    multi.zAdd(bk, { score, value: id });
                                    multi.sAdd(trackKey(f), bk);
                                } else {
                                    await redis.zAdd(bk, { score, value: id });
                                    if (typeof redis.sAdd === 'function') await redis.sAdd(trackKey(f), bk);
                                }
                                fixOps += 1;
                            }
                        }
                    }
                }
                if (multi && fixOps > 0) await multi.exec();
                if (i + step < builtIds.length) await yieldEventLoop();
            }

            // 4. Stamp IDX:READY for rebuilt fields
            if (typeof redis.multi === 'function') {
                const multi = redis.multi();
                for (const f of targetFields) multi.sAdd(readyKey(), f);
                await multi.exec();
            } else {
                for (const f of targetFields) await redis.sAdd(readyKey(), f);
            }

            return {
                migrated,
                fields: targetFields,
                durationMs: Math.max(0, clock.now() - startedAt),
            };
        });
    }

    return {
        enabled,
        fields,
        rootFields,
        ensureStaleReadyPruned,
        validateWhere,
        shouldMarkReadyOnEmpty,
        markReadyInMulti,
        markReadyDirect,
        addToMulti,
        addDirect,
        updateInMulti,
        updateDirect,
        removeFromMulti,
        removeDirect,
        planWhereQuery,
        buildWherePredicate,
        migrateFieldIndexes,
    };
}

module.exports = {
    MAX_INDEX_FIELDS,
    MAX_SCALAR_LEN,
    isSafeFieldPath,
    isIndexableScalar,
    encodeScalarToken,
    getFieldValue,
    createEntityFieldIndex,
};
