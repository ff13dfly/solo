// SAFE: singleton — secondary ZSET index & readiness markers for fulfillment instances (not an entity CRUD store)
/**
 * Fulfillment Declarative Secondary Index & Lightweight Projection
 * (`api/apps/fulfillment/logic/instance-index.js`)
 *
 * Eliminates O(N^2/P) full-table scans on `fulfillment.instance.list` and `reap`:
 *   - Global & per-profile ZSETs ordered by `createdAt` (epoch ms):
 *       FULFILLMENT:IDX:ALL
 *       FULFILLMENT:IDX:ACTIVE
 *       FULFILLMENT:IDX:PROFILE:<profileId>
 *       FULFILLMENT:IDX:ACTIVE:<profileId>
 *       FULFILLMENT:IDX:STATE:<profileId>:<state>
 *       FULFILLMENT:IDX:META:<profileId>:<field>:<sha256-32-token>
 *   - Explicit readiness markers (`FULFILLMENT:IDX:GLOBAL_READY`,
 *     `FULFILLMENT:IDX:META_FIELDS:<profileId>`, `FULFILLMENT:IDX:ACTIVE_STALE:<profileId>`,
 *     and `FULFILLMENT:IDX:REBUILDING[:<profileId>]`) guarantee zero missing rows during
 *     rolling upgrades, concurrent rebuilds, orphan IDs, or `stateGuards.terminal` edits.
 *   - Atomic `applySyncToMulti(multi, prev, next, profile)` binds index mutations directly
 *     into `optimisticUpdate`'s `WATCH/MULTI/EXEC` transaction via `onMulti`.
 */

const crypto = require('crypto');
const jsonrpc = require('../../../library/jsonrpc');
const clock = require('../../../library/clock');
const { withLock } = require('../../../library/lock');
const { throwIfAborted } = require('../../../library/abort');
const { isV18TerminalState } = require('./lanes');

const MAX_INDEX_META_FIELDS = 8;
const MAX_META_FILTER_KEYS = 8;
const MAX_INDEX_SCALAR_LEN = 256;
const MAX_PROJECTION_META_FIELDS = 32;
const INDEX_READ_CHUNK_SIZE = 500;
const DEL_CHUNK_SIZE = 500;
const ZSCORE_BATCH_SIZE = 200;
const REBUILD_MARKER_TTL_SEC = 300;
const REINDEX_LOCK_TTL_MS = 120000;
const SAFE_KEY_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_META_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SENSITIVE_META_KEY_RE = /^callback_?token$/i;
const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

function isSafeMetaKey(k) {
    return typeof k === 'string'
        && SAFE_META_KEY_RE.test(k)
        && !PROTO_KEYS.has(k)
        && !k.startsWith('_')
        && !SENSITIVE_META_KEY_RE.test(k);
}

function isPlainObject(v) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function isIndexableScalar(val) {
    if (typeof val === 'string') return val.length <= MAX_INDEX_SCALAR_LEN;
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

function normalizeIndexMetaFields(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const k = item.trim();
        if (!k || !isSafeMetaKey(k) || seen.has(k)) continue;
        seen.add(k);
        out.push(k);
        if (out.length >= MAX_INDEX_META_FIELDS) break;
    }
    return out;
}

function validateIndexMetaFields(raw, pname = '(profile)') {
    const errors = [];
    if (raw === undefined || raw === null) return errors;
    if (!Array.isArray(raw)) {
        errors.push(`${pname}: indexMetaFields must be an array of safe meta key names`);
        return errors;
    }
    if (raw.length > MAX_INDEX_META_FIELDS) {
        errors.push(`${pname}: indexMetaFields supports at most ${MAX_INDEX_META_FIELDS} fields (got ${raw.length})`);
    }
    const seen = new Set();
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (typeof item !== 'string' || !isSafeMetaKey(item)) {
            errors.push(`${pname}: indexMetaFields[${i}] '${String(item)}' is invalid — must be a safe top-level meta key matching ^[A-Za-z][A-Za-z0-9_]{0,63}$`);
            continue;
        }
        if (seen.has(item)) {
            errors.push(`${pname}: indexMetaFields contains duplicate key '${item}'`);
            continue;
        }
        seen.add(item);
    }
    return errors;
}

function validateMetaFilter(metaFilter) {
    if (metaFilter === undefined || metaFilter === null) return null;
    if (!isPlainObject(metaFilter)) {
        throw jsonrpc.INVALID_PARAM('metaFilter must be a plain object mapping field names to scalar values');
    }
    const entries = Object.entries(metaFilter);
    if (entries.length === 0) return null;
    if (entries.length > MAX_META_FILTER_KEYS) {
        throw jsonrpc.INVALID_PARAM(`metaFilter supports at most ${MAX_META_FILTER_KEYS} fields`);
    }
    const normalized = [];
    for (const [k, v] of entries) {
        if (!isSafeMetaKey(k)) {
            throw jsonrpc.INVALID_PARAM(`metaFilter contains invalid field name '${k}'`);
        }
        if (!isIndexableScalar(v)) {
            throw jsonrpc.INVALID_PARAM(`metaFilter.${k} must be a scalar string (<= ${MAX_INDEX_SCALAR_LEN} chars), finite number, or boolean`);
        }
        normalized.push([k, v, encodeScalarToken(v)]);
    }
    return normalized;
}

function validateProjectionMetaFields(metaFields) {
    if (metaFields === undefined || metaFields === null) return null;
    if (!Array.isArray(metaFields)) {
        throw jsonrpc.INVALID_PARAM('metaFields must be an array of meta key names');
    }
    if (metaFields.length === 0) return [];
    if (metaFields.length > MAX_PROJECTION_META_FIELDS) {
        throw jsonrpc.INVALID_PARAM(`metaFields supports at most ${MAX_PROJECTION_META_FIELDS} keys`);
    }
    const seen = new Set();
    const out = [];
    for (const item of metaFields) {
        if (typeof item !== 'string' || !isSafeMetaKey(item)) {
            throw jsonrpc.INVALID_PARAM(`metaFields contains invalid key '${String(item)}'`);
        }
        if (!seen.has(item)) {
            seen.add(item);
            out.push(item);
        }
    }
    return out;
}

function projectInstance(inst, { includeHistory = true, metaFields = null } = {}) {
    if (!inst || typeof inst !== 'object') return inst;
    const stripHistory = includeHistory === false;
    const projectMeta = Array.isArray(metaFields);
    if (!stripHistory && !projectMeta) return inst;

    const out = { ...inst };
    if (stripHistory) {
        const hist = Array.isArray(inst.history) ? inst.history : [];
        delete out.history;
        out.historyCount = hist.length;
        out.lastTransitionId = hist.length > 0 ? (hist[hist.length - 1]?.transition_id || null) : null;
    }
    if (projectMeta) {
        const srcMeta = (inst.meta && typeof inst.meta === 'object' && !Array.isArray(inst.meta)) ? inst.meta : {};
        const picked = {};
        for (const k of metaFields) {
            if (Object.prototype.hasOwnProperty.call(srcMeta, k)) {
                picked[k] = srcMeta[k];
            }
        }
        out.meta = picked;
    }
    return out;
}

function createInstanceIndexManager({ redis, config, loadProfile, logger }) {
    const PREFIX = config.redis.instancePrefix;
    const INDEX = config.redis.instanceIndex;
    const PROFILE_INDEX = config.redis.profileIndex || 'FULFILLMENT:PROFILE:INDEX';
    const IDX_PREFIX = config.redis.indexPrefix || 'FULFILLMENT:IDX:';

    const canWriteZset = typeof redis.zAdd === 'function' && typeof redis.zRem === 'function';
    const canReadZset = canWriteZset
        && typeof redis.zRange === 'function'
        && typeof redis.zCard === 'function';

    const allKey = () => `${IDX_PREFIX}ALL`;
    const activeAllKey = () => `${IDX_PREFIX}ACTIVE`;
    const globalReadyKey = () => `${IDX_PREFIX}GLOBAL_READY`;
    const globalRebuildingKey = () => `${IDX_PREFIX}REBUILDING`;
    const reindexLockKey = () => `${IDX_PREFIX}LOCK:REINDEX`;
    const safeSeg = (seg, label) => {
        if (typeof seg !== 'string' || !SAFE_KEY_SEGMENT_RE.test(seg)) {
            throw jsonrpc.INVALID_PARAM(`Invalid ${label} for index key`);
        }
        return seg;
    };
    const profileKey = (profileId) => `${IDX_PREFIX}PROFILE:${safeSeg(profileId, 'profileId')}`;
    const activeProfileKey = (profileId) => `${IDX_PREFIX}ACTIVE:${safeSeg(profileId, 'profileId')}`;
    const stateKey = (profileId, state) => `${IDX_PREFIX}STATE:${safeSeg(profileId, 'profileId')}:${safeSeg(state, 'state')}`;
    const metaKey = (profileId, field, token) => `${IDX_PREFIX}META:${safeSeg(profileId, 'profileId')}:${field}:${token}`;
    const indexedFieldsKey = (profileId) => `${IDX_PREFIX}META_FIELDS:${safeSeg(profileId, 'profileId')}`;
    const trackKeysKey = (profileId) => `${IDX_PREFIX}KEYS:${safeSeg(profileId, 'profileId')}`;
    const profileRebuildingKey = (profileId) => `${IDX_PREFIX}REBUILDING:${safeSeg(profileId, 'profileId')}`;
    const profileActiveStaleKey = (profileId) => `${IDX_PREFIX}ACTIVE_STALE:${safeSeg(profileId, 'profileId')}`;
    const activeStaleSetKey = () => `${IDX_PREFIX}ACTIVE_STALE_SET`;

    let localReindexInFlight = false;

    async function readIndexedFields(profileId) {
        try {
            const raw = await redis.get(indexedFieldsKey(profileId));
            if (!raw) return new Set();
            const parsed = JSON.parse(raw);
            return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []);
        } catch (_) {
            return new Set();
        }
    }

    async function isGlobalIndexReady(profileId = null) {
        if (!canReadZset) return false;
        const checks = [
            redis.get(globalRebuildingKey()),
            profileId ? redis.get(profileRebuildingKey(profileId)) : Promise.resolve(null),
            redis.get(globalReadyKey()),
            typeof redis.sCard === 'function' ? redis.sCard(INDEX) : Promise.resolve(-1),
            redis.zCard(allKey()),
        ];
        const [gReb, pReb, gReady, setCard, zCard] = await Promise.all(checks);
        if (gReb || pReb) return false;
        if (gReady === '1') return true;
        if (setCard < 0) return false;
        return setCard === 0 || zCard >= setCard;
    }

    async function isActiveIndexStale(profileId = null) {
        if (!canReadZset) return true;
        if (profileId) {
            const flag = await redis.get(profileActiveStaleKey(profileId));
            return Boolean(flag);
        }
        const staleCount = typeof redis.sCard === 'function' ? await redis.sCard(activeStaleSetKey()) : 0;
        return staleCount > 0;
    }

    function buildSyncOps(prev, next, profile = null) {
        if (!canWriteZset || !next || !next.id || !next.profileId) return [];
        if (!SAFE_KEY_SEGMENT_RE.test(next.profileId) || !SAFE_KEY_SEGMENT_RE.test(next.state || '')) return [];

        const id = next.id;
        const pid = next.profileId;
        const score = Number.isFinite(Number(next.createdAt)) ? Number(next.createdAt) : clock.now();
        const fields = normalizeIndexMetaFields(profile && profile.indexMetaFields);
        const trackedSetKey = trackKeysKey(pid);
        const ops = [];

        if (!prev) {
            ops.push({ type: 'zAdd', key: allKey(), score, value: id });
            ops.push({ type: 'zAdd', key: profileKey(pid), score, value: id });
        }

        const nextTerminal = isV18TerminalState(next.state, profile);
        if (nextTerminal) {
            ops.push({ type: 'zRem', key: activeAllKey(), value: id });
            ops.push({ type: 'zRem', key: activeProfileKey(pid), value: id });
        } else {
            ops.push({ type: 'zAdd', key: activeAllKey(), score, value: id });
            ops.push({ type: 'zAdd', key: activeProfileKey(pid), score, value: id });
        }

        if (prev && prev.state && prev.state !== next.state && SAFE_KEY_SEGMENT_RE.test(prev.state)) {
            ops.push({ type: 'zRem', key: stateKey(pid, prev.state), value: id });
        }
        if (!prev || prev.state !== next.state) {
            const sk = stateKey(pid, next.state);
            ops.push({ type: 'zAdd', key: sk, score, value: id });
            ops.push({ type: 'sAdd', key: trackedSetKey, value: sk });
        }

        const prevMeta = (prev && prev.meta && typeof prev.meta === 'object') ? prev.meta : null;
        const nextMeta = (next.meta && typeof next.meta === 'object') ? next.meta : {};
        for (const f of fields) {
            const oldTok = prevMeta ? encodeScalarToken(prevMeta[f]) : null;
            const newTok = encodeScalarToken(nextMeta[f]);
            if (oldTok === newTok) continue;
            if (oldTok) {
                ops.push({ type: 'zRem', key: metaKey(pid, f, oldTok), value: id });
            }
            if (newTok) {
                const mk = metaKey(pid, f, newTok);
                ops.push({ type: 'zAdd', key: mk, score, value: id });
                ops.push({ type: 'sAdd', key: trackedSetKey, value: mk });
            }
        }

        return ops;
    }

    function applyOpsToMulti(multi, ops) {
        for (const op of ops) {
            if (op.type === 'zAdd') multi.zAdd(op.key, { score: op.score, value: op.value });
            else if (op.type === 'zRem') multi.zRem(op.key, op.value);
            else if (op.type === 'sAdd') multi.sAdd(op.key, op.value);
            else if (op.type === 'sRem') multi.sRem(op.key, op.value);
            else if (op.type === 'set') multi.set(op.key, op.value);
            else if (op.type === 'del') multi.del(op.key);
        }
    }

    /**
     * Queue index sync commands into an existing Redis MULTI (e.g. `optimisticUpdate`'s `onMulti`),
     * binding state/meta mutations and secondary index updates into ONE atomic transaction.
     */
    function applySyncToMulti(multi, prev, next, profile = null) {
        if (!canWriteZset || !multi) return;
        const ops = buildSyncOps(prev, next, profile);
        applyOpsToMulti(multi, ops);
    }

    async function execOps(ops) {
        if (!canWriteZset || ops.length === 0) return;
        if (typeof redis.multi === 'function') {
            const multi = redis.multi();
            applyOpsToMulti(multi, ops);
            await multi.exec();
            return;
        }
        for (const op of ops) {
            if (op.type === 'zAdd') await redis.zAdd(op.key, { score: op.score, value: op.value });
            else if (op.type === 'zRem') await redis.zRem(op.key, op.value);
            else if (op.type === 'sAdd') await redis.sAdd(op.key, op.value);
            else if (op.type === 'sRem') await redis.sRem(op.key, op.value);
            else if (op.type === 'set') await redis.set(op.key, op.value);
            else if (op.type === 'del') await redis.del(op.key);
        }
    }

    async function deleteKeysChunked(keys) {
        if (!Array.isArray(keys) || keys.length === 0) return;
        for (let i = 0; i < keys.length; i += DEL_CHUNK_SIZE) {
            const chunk = keys.slice(i, i + DEL_CHUNK_SIZE);
            await execOps(chunk.map((k) => ({ type: 'del', key: k })));
            if (i + DEL_CHUNK_SIZE < keys.length) await yieldEventLoop();
        }
    }

    /**
     * Prepare initial readiness markers & atomically add a newly created instance to
     * `INDEX` + all secondary ZSETs in a single MULTI.
     */
    async function indexCreatedInstance(instance, profile = null) {
        if (!instance || !instance.id) return;
        const pid = instance.profileId;
        const resolvedProfile = profile || (typeof loadProfile === 'function'
            ? await loadProfile(pid).catch(() => null)
            : null);
        const fields = normalizeIndexMetaFields(resolvedProfile && resolvedProfile.indexMetaFields);

        const extraOps = [];
        if (canReadZset && SAFE_KEY_SEGMENT_RE.test(pid || '')) {
            try {
                const [existingReady, gReady, pCard, allCard, setCard] = await Promise.all([
                    redis.get(indexedFieldsKey(pid)),
                    redis.get(globalReadyKey()),
                    redis.zCard(profileKey(pid)),
                    redis.zCard(allKey()),
                    typeof redis.sCard === 'function' ? redis.sCard(INDEX) : Promise.resolve(0),
                ]);
                // Fresh DB (no unindexed pre-existing rows): stamp GLOBAL_READY
                if (gReady !== '1' && setCard === 0 && allCard === 0) {
                    extraOps.push({ type: 'set', key: globalReadyKey(), value: '1' });
                }
                // First instance for this profile when global index has no legacy gap: stamp META_FIELDS
                if (existingReady === null && pCard === 0 && (gReady === '1' || allCard >= setCard)) {
                    extraOps.push({ type: 'set', key: indexedFieldsKey(pid), value: JSON.stringify(fields) });
                }
            } catch (_) { /* best-effort; falls back cleanly until reindex */ }
        }

        const ops = [
            { type: 'sAdd', key: INDEX, value: instance.id },
            ...extraOps,
            ...buildSyncOps(null, instance, resolvedProfile),
        ];
        if (canWriteZset) {
            await execOps(ops);
        } else {
            await redis.sAdd(INDEX, instance.id);
        }
    }

    /**
     * Synchronize secondary indexes (non-multi fallback / reconciliation helper).
     */
    async function syncInstance(prev, next, profile = null) {
        if (!canWriteZset || !next || !next.id || !next.profileId) return;
        const resolvedProfile = profile || (typeof loadProfile === 'function'
            ? await loadProfile(next.profileId).catch(() => null)
            : null);
        const ops = buildSyncOps(prev, next, resolvedProfile);
        await execOps(ops);
    }

    /**
     * Called when a profile's `indexMetaFields` or `stateGuards` terminal set changes.
     */
    async function onProfileIndexFieldsChanged(profileId, rawNewFields, { isCreate = false, terminalStatesChanged = false } = {}) {
        if (!canReadZset || !SAFE_KEY_SEGMENT_RE.test(profileId || '')) return;
        const newFields = normalizeIndexMetaFields(rawNewFields);
        if (isCreate) {
            const [pCard, globalReady] = await Promise.all([
                redis.zCard(profileKey(profileId)),
                isGlobalIndexReady(),
            ]);
            if (pCard === 0 && globalReady) {
                await redis.set(indexedFieldsKey(profileId), JSON.stringify(newFields));
            }
            return;
        }
        const ops = [];
        if (rawNewFields !== undefined) {
            const existingReady = await readIndexedFields(profileId);
            if (existingReady.size > 0) {
                const kept = newFields.filter((f) => existingReady.has(f));
                ops.push({ type: 'set', key: indexedFieldsKey(profileId), value: JSON.stringify(kept) });
            }
        }
        if (terminalStatesChanged) {
            const pCard = await redis.zCard(profileKey(profileId));
            if (pCard > 0) {
                ops.push({ type: 'set', key: profileActiveStaleKey(profileId), value: '1' });
                ops.push({ type: 'sAdd', key: activeStaleSetKey(), value: profileId });
            }
        }
        if (ops.length > 0) await execOps(ops);
    }

    async function filterIdsByZsetMembership(ids, targetKey, targetCard, signal = null) {
        if (ids.length === 0) return [];
        const canPipelineScore = typeof redis.zScore === 'function' || (typeof redis.multi === 'function');
        // Never materialize a much larger superset ZSET into Node memory: probe membership in
        // pipelined batches of ZSCORE_BATCH_SIZE instead.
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
                    scores = await Promise.all(batch.map((id) => redis.zScore(targetKey, id))); // SAFE: batched <= 200
                } else {
                    const otherSet = new Set(await redis.zRange(targetKey, 0, -1)); // SAFE: mock fallback without zScore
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
        const otherSet = new Set(await redis.zRange(targetKey, 0, -1)); // SAFE: bounded bucket comparable to smallest set
        return ids.filter((id) => otherSet.has(id));
    }

    // `signal`: optional caller AbortSignal — only passed from the read-only list() path, never reindex.
    async function intersectZsets(zsetKeys, signal = null) {
        if (zsetKeys.length === 0) return [];
        const cards = await Promise.all(zsetKeys.map((k) => redis.zCard(k))); // SAFE: bounded by MAX_META_FILTER_KEYS + 1 (<= 9)
        for (const c of cards) {
            if (c === 0) return [];
        }
        const pairs = zsetKeys.map((k, i) => ({ key: k, card: cards[i] }));
        pairs.sort((a, b) => a.card - b.card);

        let ids = await redis.zRange(pairs[0].key, 0, -1, { REV: true }); // SAFE: smallest narrowed secondary-index bucket
        for (let i = 1; i < pairs.length && ids.length > 0; i++) {
            throwIfAborted(signal);
            ids = await filterIdsByZsetMembership(ids, pairs[i].key, pairs[i].card, signal);
        }
        return ids;
    }

    // `signal` (optional): caller AbortSignal for the read-only list() path. reindex() calls this
    // without one, so index rebuilds always run to completion.
    async function readInstancesChunked(ids, { signal = null } = {}) {
        if (!Array.isArray(ids) || ids.length === 0) return [];
        throwIfAborted(signal);
        const out = [];
        for (let i = 0; i < ids.length; i += INDEX_READ_CHUNK_SIZE) {
            const chunk = ids.slice(i, i + INDEX_READ_CHUNK_SIZE);
            const rows = await redis.mGet(chunk.map((id) => `${PREFIX}${id}`));
            for (const raw of rows) {
                if (raw !== null && raw !== undefined) {
                    try { out.push(JSON.parse(raw)); } catch (_) { /* skip corrupt */ }
                }
            }
            if (i + INDEX_READ_CHUNK_SIZE < ids.length) {
                await yieldEventLoop();
                throwIfAborted(signal);
            }
        }
        return out;
    }

    /**
     * Resolve candidate IDs or directly paginated IDs for `fulfillment.instance.list`.
     */
    async function planListQuery({ state, profileId, activeOnly, parsedMetaFilter, profile, hasPostFilters, limit, offset, signal = null }) {
        if (parsedMetaFilter && parsedMetaFilter.length > 0) {
            if (!profileId) {
                throw jsonrpc.INVALID_PARAM('metaFilter requires profileId');
            }
            if (!profile) {
                return { mode: 'empty', ids: [], total: 0, unindexedMetaFilter: [] };
            }
            const declared = new Set(normalizeIndexMetaFields(profile.indexMetaFields));
            for (const [field] of parsedMetaFilter) {
                if (!declared.has(field)) {
                    throw jsonrpc.INVALID_PARAM(
                        `metaFilter field '${field}' is not declared in profile '${profileId}' indexMetaFields`
                    );
                }
            }
        }

        if (activeOnly && state && profile && isV18TerminalState(state, profile)) {
            return { mode: 'empty', ids: [], total: 0, unindexedMetaFilter: [] };
        }

        const globalReady = await isGlobalIndexReady(profileId);
        if (!globalReady) {
            return { mode: 'legacy_scan', ids: null, total: 0, unindexedMetaFilter: parsedMetaFilter || [] };
        }

        if (profileId && !SAFE_KEY_SEGMENT_RE.test(profileId)) {
            return { mode: 'empty', ids: [], total: 0, unindexedMetaFilter: [] };
        }
        if (state && !SAFE_KEY_SEGMENT_RE.test(state)) {
            return { mode: 'empty', ids: [], total: 0, unindexedMetaFilter: [] };
        }

        const activeStale = activeOnly ? await isActiveIndexStale(profileId) : false;

        // Collect ready metaFilter ZSETs first so we can omit the redundant superset
        // `IDX:PROFILE:<pid>` when a profile-scoped metaFilter ZSET already narrows the set.
        const readyMetaZsets = [];
        const unindexedMetaFilter = [];
        if (parsedMetaFilter && parsedMetaFilter.length > 0) {
            const readyFields = await readIndexedFields(profileId);
            for (const entry of parsedMetaFilter) {
                const [field, , token] = entry;
                if (readyFields.has(field)) {
                    readyMetaZsets.push(metaKey(profileId, field, token));
                } else {
                    unindexedMetaFilter.push(entry);
                }
            }
        }

        const zsetKeys = [];
        let needsStateFilter = false;
        let needsActiveFilter = false;

        if (profileId && state) {
            zsetKeys.push(stateKey(profileId, state));
            if (activeOnly && !profile) needsActiveFilter = true;
        } else if (profileId && activeOnly) {
            if (activeStale) {
                needsActiveFilter = true;
                if (readyMetaZsets.length === 0) zsetKeys.push(profileKey(profileId));
            } else {
                zsetKeys.push(activeProfileKey(profileId));
            }
        } else if (profileId) {
            // Omit redundant profileKey superset whenever a profile-scoped meta ZSET is present
            if (readyMetaZsets.length === 0) {
                zsetKeys.push(profileKey(profileId));
            }
        } else if (activeOnly) {
            if (activeStale) {
                zsetKeys.push(allKey());
                needsActiveFilter = true;
            } else {
                zsetKeys.push(activeAllKey());
            }
            if (state) needsStateFilter = true;
        } else {
            zsetKeys.push(allKey());
            if (state) needsStateFilter = true;
        }

        for (const mk of readyMetaZsets) zsetKeys.push(mk);

        const anyPostFilter = hasPostFilters || needsStateFilter || needsActiveFilter || unindexedMetaFilter.length > 0;

        if (zsetKeys.length === 1 && !anyPostFilter) {
            const total = await redis.zCard(zsetKeys[0]);
            if (total === 0 || offset >= total || limit <= 0) {
                return { mode: 'direct_paged', ids: [], total, unindexedMetaFilter: [] };
            }
            const ids = await redis.zRange(zsetKeys[0], offset, offset + limit - 1, { REV: true });
            return { mode: 'direct_paged', ids, total, unindexedMetaFilter: [] };
        }

        if (zsetKeys.length > 1) {
            const intersected = await intersectZsets(zsetKeys, signal);
            if (intersected.length === 0) {
                return { mode: 'empty', ids: [], total: 0, unindexedMetaFilter: [] };
            }
            if (!anyPostFilter) {
                return {
                    mode: 'direct_paged',
                    ids: limit > 0 ? intersected.slice(offset, offset + limit) : [],
                    total: intersected.length,
                    unindexedMetaFilter: [],
                };
            }
            return { mode: 'candidate_ids', ids: intersected, total: 0, unindexedMetaFilter, needsStateFilter, needsActiveFilter };
        }

        const ids = await redis.zRange(zsetKeys[0], 0, -1, { REV: true }); // SAFE: narrowed index bucket for post-filtered list
        return { mode: 'candidate_ids', ids, total: 0, unindexedMetaFilter, needsStateFilter, needsActiveFilter };
    }

    /**
     * Fast candidate ID list for `fulfillment.instance.reap` (reads ACTIVE ZSET when ready and not stale).
     */
    async function getActiveIdsForReap(profileId = null) {
        if (profileId && !SAFE_KEY_SEGMENT_RE.test(profileId)) return [];
        const ready = await isGlobalIndexReady(profileId);
        if (!ready) {
            return await redis.sMembers(INDEX) || []; // SAFE: fallback before initial reindex or during rebuild
        }
        const stale = await isActiveIndexStale(profileId);
        if (stale) {
            const fbKey = profileId ? profileKey(profileId) : allKey();
            return await redis.zRange(fbKey, 0, -1, { REV: true }); // SAFE: fallback when stateGuards changed before reindex
        }
        const key = profileId ? activeProfileKey(profileId) : activeAllKey();
        return await redis.zRange(key, 0, -1, { REV: true }); // SAFE: bounded to non-terminal active instances
    }

    async function runWithReindexLock(fn) {
        if (typeof redis.eval === 'function') {
            // withLock(redis, key, ttlMs, fn, opts): no waiting (retries: 0) — a concurrent run is a
            // CONFLICT, not a queue; autoExtend keeps the lease alive across long rebuilds.
            try {
                return await withLock(redis, reindexLockKey(), REINDEX_LOCK_TTL_MS, () => fn(), { retries: 0, autoExtend: true });
            } catch (err) {
                if (err && err.code === 'LOCK_BUSY') {
                    throw jsonrpc.CONFLICT('fulfillment.instance.reindex is already in progress');
                }
                throw err;
            }
        }
        if (localReindexInFlight) {
            throw jsonrpc.CONFLICT('fulfillment.instance.reindex is already in progress');
        }
        localReindexInFlight = true;
        try {
            return await fn();
        } finally {
            localReindexInFlight = false;
        }
    }

    /**
     * Idempotent, concurrency-safe backfill / rebuild of secondary ZSET indexes.
     * - Guarded by distributed lock (single-flight).
     * - Marks REBUILDING before wiping target keys so concurrent readers seamlessly fall back.
     * - Chunks DEL operations (<= 500 keys per MULTI).
     * - Reconciles any instances created or mutated during the rebuild window before stamping readiness.
     */
    async function reindex({ profileId = null, chunkSize = INDEX_READ_CHUNK_SIZE } = {}) {
        if (!canWriteZset) {
            throw jsonrpc.INTERNAL_ERROR('Redis client does not support sorted-set indexing');
        }
        if (profileId !== null && profileId !== undefined) {
            if (typeof profileId !== 'string' || !SAFE_KEY_SEGMENT_RE.test(profileId)) {
                throw jsonrpc.INVALID_PARAM('Invalid profileId');
            }
        } else {
            profileId = null;
        }
        const step = Math.max(1, Math.min(Math.floor(Number(chunkSize)) || INDEX_READ_CHUNK_SIZE, 2000));

        return runWithReindexLock(async () => {
            const startedAt = clock.now();
            const rebKey = profileId ? profileRebuildingKey(profileId) : globalRebuildingKey();
            // Marker TTL stays finite (crash safety), but is renewed for as long as this rebuild
            // holds the (auto-extended) lock — otherwise a rebuild > TTL would let live readers
            // leave the full-scan fallback and read half-rebuilt ZSETs.
            const markerTtlSec = Number.isInteger(config.rebuildMarkerTtlSec) && config.rebuildMarkerTtlSec > 0
                ? config.rebuildMarkerTtlSec
                : REBUILD_MARKER_TTL_SEC;

            // 1. Mark rebuilding & clear target META_FIELDS BEFORE wiping so live readers fall back cleanly
            await redis.set(rebKey, '1', { EX: markerTtlSec });
            let markerStopped = false;
            let markerRefresh = null;
            const markerTimer = setInterval(() => {
                if (markerStopped) return;
                markerRefresh = redis.set(rebKey, '1', { EX: markerTtlSec }).catch(() => {});
            }, Math.max(25, Math.floor((markerTtlSec * 1000) / 3)));
            if (markerTimer && typeof markerTimer.unref === 'function') markerTimer.unref();

            try {
                const profileCache = new Map();
                const getProf = async (pid) => {
                    if (profileCache.has(pid)) return profileCache.get(pid);
                    const prof = typeof loadProfile === 'function' ? await loadProfile(pid).catch(() => null) : null;
                    profileCache.set(pid, prof);
                    return prof;
                };

                if (!profileId && typeof redis.sMembers === 'function') {
                    try {
                        const profIds = await redis.sMembers(PROFILE_INDEX) || []; // SAFE: small profile registry
                        for (const pid of profIds) {
                            if (SAFE_KEY_SEGMENT_RE.test(pid)) await getProf(pid);
                        }
                    } catch (_) { /* best-effort */ }
                } else if (profileId) {
                    await getProf(profileId);
                }

                // 2. Wipe old tracked keys in bounded chunks
                const profilesToReset = profileId ? [profileId] : Array.from(profileCache.keys());
                for (const pid of profilesToReset) {
                    if (!SAFE_KEY_SEGMENT_RE.test(pid)) continue;
                    const tracked = typeof redis.sMembers === 'function' ? (await redis.sMembers(trackKeysKey(pid)) || []) : []; // SAFE: admin maintenance reindex
                    const toDel = [
                        indexedFieldsKey(pid),
                        ...tracked,
                        trackKeysKey(pid),
                        profileKey(pid),
                        activeProfileKey(pid),
                    ];
                    await deleteKeysChunked(toDel);
                }
                if (!profileId) {
                    await deleteKeysChunked([allKey(), activeAllKey(), activeStaleSetKey()]);
                }

                // 3. Snapshot INDEX AFTER wipe (so any create AFTER wipe is already in fresh ZSETs,
                //    and any create BEFORE wipe is in `allIds`).
                const allIds = await redis.sMembers(INDEX) || []; // SAFE: admin maintenance reindex, chunked below
                const seenIds = new Set(allIds);
                const rebuiltSnaps = new Map(); // id -> snapshot written by pass 1

                let scanned = 0;
                let indexed = 0;
                let skipped = 0;
                let activeCount = 0;
                const touchedProfiles = new Set(profilesToReset);

                for (let i = 0; i < allIds.length; i += step) {
                    const chunkIds = allIds.slice(i, i + step);
                    const rows = await redis.mGet(chunkIds.map((id) => `${PREFIX}${id}`));
                    const ops = [];

                    for (let j = 0; j < chunkIds.length; j++) {
                        scanned += 1;
                        const raw = rows[j];
                        if (!raw) { skipped += 1; continue; }
                        let inst;
                        try { inst = JSON.parse(raw); } catch (_) { skipped += 1; continue; }
                        if (!inst || !inst.id || !inst.profileId || !SAFE_KEY_SEGMENT_RE.test(inst.profileId) || !SAFE_KEY_SEGMENT_RE.test(inst.state || '')) {
                            skipped += 1;
                            continue;
                        }
                        if (profileId && inst.profileId !== profileId) continue;

                        const pid = inst.profileId;
                        touchedProfiles.add(pid);
                        const prof = await getProf(pid);
                        const terminal = isV18TerminalState(inst.state, prof);
                        if (!terminal) activeCount += 1;

                        ops.push(...buildSyncOps(null, inst, prof));
                        rebuiltSnaps.set(inst.id, inst);
                        indexed += 1;
                    }

                    if (ops.length > 0) await execOps(ops);
                    if (i + step < allIds.length) await yieldEventLoop();
                }

                // 4. Catch-up reconciliation pass: pick up any instances created or mutated while
                //    chunked rebuild was running, reconciling stale pass-1 entries against live state.
                const afterIds = await redis.sMembers(INDEX) || []; // SAFE: admin maintenance reindex reconciliation
                const newlyCreatedIds = afterIds.filter((id) => !seenIds.has(id));
                if (newlyCreatedIds.length > 0) {
                    const newInsts = await readInstancesChunked(newlyCreatedIds);
                    for (const inst of newInsts) {
                        if (!inst || !inst.id || !inst.profileId) continue;
                        if (profileId && inst.profileId !== profileId) continue;
                        const prof = await getProf(inst.profileId);
                        touchedProfiles.add(inst.profileId);
                        await execOps(buildSyncOps(null, inst, prof));
                        indexed += 1;
                        if (!isV18TerminalState(inst.state, prof)) activeCount += 1;
                    }
                }

                // Re-verify pass-1 snapshots against current live records in chunks so a live
                // mutation racing between pass-1 mGet and execOps cannot resurrect stale state/meta.
                const rebuiltIdList = Array.from(rebuiltSnaps.keys());
                for (let i = 0; i < rebuiltIdList.length; i += step) {
                    const chunkIds = rebuiltIdList.slice(i, i + step);
                    const liveRows = await redis.mGet(chunkIds.map((id) => `${PREFIX}${id}`));
                    const fixOps = [];
                    for (let j = 0; j < chunkIds.length; j++) {
                        const prevSnap = rebuiltSnaps.get(chunkIds[j]);
                        const rawLive = liveRows[j];
                        if (!rawLive) continue;
                        let liveInst;
                        try { liveInst = JSON.parse(rawLive); } catch (_) { continue; }
                        const liveTs = Math.max(Number(liveInst.updatedAt) || 0, Number(liveInst.stateChangedAt) || 0);
                        const prevTs = Math.max(Number(prevSnap.updatedAt) || 0, Number(prevSnap.stateChangedAt) || 0);
                        if (liveTs !== prevTs || liveInst.state !== prevSnap.state) {
                            const prof = await getProf(liveInst.profileId);
                            fixOps.push(...buildSyncOps(prevSnap, liveInst, prof));
                        }
                    }
                    if (fixOps.length > 0) await execOps(fixOps);
                    if (i + step < rebuiltIdList.length) await yieldEventLoop();
                }

                // 5. Stamp readiness & clear active-stale flags
                const stampOps = [];
                if (!profileId) {
                    stampOps.push({ type: 'set', key: globalReadyKey(), value: '1' });
                }
                for (const pid of touchedProfiles) {
                    if (!SAFE_KEY_SEGMENT_RE.test(pid)) continue;
                    const prof = await getProf(pid);
                    const fields = normalizeIndexMetaFields(prof && prof.indexMetaFields);
                    stampOps.push({ type: 'set', key: indexedFieldsKey(pid), value: JSON.stringify(fields) });
                    stampOps.push({ type: 'del', key: profileActiveStaleKey(pid) });
                    stampOps.push({ type: 'sRem', key: activeStaleSetKey(), value: pid });
                }
                if (stampOps.length > 0) await execOps(stampOps);

                const durationMs = Math.max(0, clock.now() - startedAt);
                logger?.info?.(`Reindexed fulfillment instances: scanned=${scanned}, indexed=${indexed}, active=${activeCount}, skipped=${skipped}, durationMs=${durationMs}`);

                return {
                    scanned,
                    indexed,
                    skipped,
                    activeCount,
                    profiles: Array.from(touchedProfiles).sort(),
                    durationMs,
                };
            } finally {
                // Stop renewing and wait out any in-flight renewal so it cannot resurrect the
                // marker after we delete it.
                markerStopped = true;
                clearInterval(markerTimer);
                if (markerRefresh) await markerRefresh;
                await redis.del(rebKey).catch(() => {});
            }
        });
    }

    return {
        applySyncToMulti,
        indexCreatedInstance,
        syncInstance,
        onProfileIndexFieldsChanged,
        isGlobalIndexReady,
        planListQuery,
        readInstancesChunked,
        getActiveIdsForReap,
        reindex,
    };
}

module.exports = {
    MAX_INDEX_META_FIELDS,
    MAX_META_FILTER_KEYS,
    MAX_INDEX_SCALAR_LEN,
    MAX_PROJECTION_META_FIELDS,
    isIndexableScalar,
    encodeScalarToken,
    normalizeIndexMetaFields,
    validateIndexMetaFields,
    validateMetaFilter,
    validateProjectionMetaFields,
    projectInstance,
    createInstanceIndexManager,
};
