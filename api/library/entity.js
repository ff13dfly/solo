const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');
const generator = require('./generator');
const jsonrpc = require('./jsonrpc');
const { STATUS, WAL } = require('./constants');
const logger = require('./logger');
const { optimisticUpdate, optimisticJsonUpdate } = require('./optimistic');
const clock = require('./clock');

const STATUS_ACTIVE = STATUS.ACTIVE;
const STATUS_DELETED = STATUS.DELETED;
const DEFAULT_READ_CHUNK_SIZE = 500;
const SLOW_SCAN_WARN_THRESHOLD = 2000;
const SLOW_SCAN_WARN_INTERVAL_MS = 60 * 1000;
const AUTO_MIGRATE_COOLDOWN_MS = 60 * 1000;
const MAX_DEEP_COMPARE_DEPTH = 64;
const DEFAULT_SLIM_MAX_BYTES = 65536;
const MAX_COMPACT_BATCH_SIZE = 2000;
const WAL_PROTECTED_FIELDS = new Set(['id', 'status', 'createdAt', 'updatedAt']);
const FORBIDDEN_PATH_SEGS = new Set(['__proto__', 'prototype', 'constructor']);
const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

class SlimSkipSignal extends Error {
    constructor() {
        super('SLIM_SKIP');
        this.isSlimSkip = true;
    }
}

function isPlainObject(v) {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
}

function definedKeys(obj) {
    return Object.keys(obj).filter((k) => obj[k] !== undefined);
}

function canonicalDeepEqual(a, b, depth = 0) {
    if (Object.is(a, b)) return true;
    if (depth > MAX_DEEP_COMPARE_DEPTH) return false;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i += 1) {
            if (!canonicalDeepEqual(a[i], b[i], depth + 1)) return false;
        }
        return true;
    }
    if (!isPlainObject(a) || !isPlainObject(b)) return false;
    const keysA = definedKeys(a);
    const keysB = definedKeys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
        if (!Object.prototype.hasOwnProperty.call(b, k) || b[k] === undefined) return false;
        if (!canonicalDeepEqual(a[k], b[k], depth + 1)) return false;
    }
    return true;
}

function compileWalIgnorePaths(rawPaths, extraProtected = []) {
    const exact = new Set();
    const prefixes = new Set();
    const protectedRoots = new Set([...WAL_PROTECTED_FIELDS, ...extraProtected]);
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) return { exact, prefixes };
    for (const item of rawPaths) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        const segs = trimmed.split('.');
        if (segs.some((s) => !s || FORBIDDEN_PATH_SEGS.has(s))) continue;
        // System fields (id, status, createdAt, updatedAt), sensitiveFields and ownerField can NEVER be suppressed from WAL.
        if (protectedRoots.has(segs[0])) continue;
        exact.add(trimmed);
        for (let i = 1; i < segs.length; i += 1) {
            prefixes.add(segs.slice(0, i).join('.'));
        }
    }
    return { exact, prefixes };
}

function parseStrictNumber(raw, label, { allowZero = true, integer = false } = {}) {
    if (typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) {
        throw jsonrpc.INVALID_PARAM(`${label} must be a valid number`);
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || (allowZero ? n < 0 : n <= 0)) {
        throw jsonrpc.INVALID_PARAM(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} ${integer ? 'integer' : 'number'}`);
    }
    return n;
}

// WAL user context — microservices inject req.user.uid via walContext.run()
const walContext = new AsyncLocalStorage();

/**
 * Coerce a createdAt/updatedAt value to epoch ms for ORDERING purposes only.
 *
 * @why The factory standard is epoch ms (clock.now() / Date.now()), but a few
 *      services store the timestamp as an ISO-8601 string instead (storage assets,
 *      user passport/bot). A raw numeric subtract on an ISO string yields NaN, and a
 *      comparator that returns NaN makes Array.sort a no-op — so "newest-first" would
 *      silently degrade to the unordered Redis-SET order (sMembers is unordered).
 *      Coercing both shapes to ms keeps ordering correct regardless of stored format,
 *      and even across a collection that mixes the two. Non-throwing (unlike
 *      clock.toMs): an unparseable/absent value sorts last (treated as 0).
 *      This does NOT normalize what gets stored/returned — only the sort key.
 *
 * @note Delegates to clock.toMsOr() (v1.2.13) so the fleet has ONE home for this
 *       coercion — steward had independently re-written the same six lines as
 *       `hive/logic/node.js:lastSeenMs()`. Both the read side and the write side
 *       of this file now route through `library/clock` (`clock.now()` / `clock.toMsOr()`).
 */
function toSortableMs(v) {
    return clock.toMsOr(v, 0);
}

/**
 * @why Hardcoded status strings are used as a cross-service convention:
 *      1. Portal/AI consistency: Allows the Operator Portal and AI Agent to reliably
 *         filter and manage entities without per-service configuration.
 *      2. Soft-delete standard: Provides a predictable lifecycle state (ACTIVE -> DELETED)
 *         for all microservices utilizing the factory.
 */

/**
 * Shared Entity Factory
 * @why Standardizes CRUD operations across microservices to reduce boilerplate and ensure
 *      consistent Redis key/index naming conventions.
 *
 * @param {object} redis - Redis client instance.
 * @param {object} options - Factory options.
 * @param {string} options.serviceName - Name of the service (e.g., 'commodity').
 * @param {string} options.entityName - Name of the entity (e.g., 'product').
 * @param {string} [options.idPrefix=''] - Optional prefix for generated IDs.
 * @param {number} [options.idLength=16] - Length of the Base58 ID.
 * @param {boolean} [options.softDelete=false] - Whether to use soft deletion.
 * @param {string[]} [options.searchFields=[]] - Fields to search when keyword is provided in list().
 * @param {boolean} [options.ownable=true] - Whether row-level $owner isolation applies (set false for global public dictionary entities).
 * @param {object}  [options.retention=null] - Optional terminal-state lifecycle retention config:
 *                                             { ttlDays = 30, terminalStates = ['DONE','EXPIRED','CANCELLED','COMPLETED','FAILED','DELETED'], stateField = 'status', coldArchive = true, slimAfterDays, slimFields, slimMaxBytes = 65536 }
 * @param {string}  [options.ownerField=null] - Optional static $owner field name so unscoped admin updates & compact slimming protect it from WAL suppression / payload compaction.
 * @param {string[]} [options.walIgnoreFields=[]] - Declarative ephemeral/heartbeat fields (top-level or dot-path) that may change on update() without emitting a WAL row when no other field changed. System fields (id, status, createdAt), sensitiveFields, and ownerField/$owner are always protected.
 * @param {boolean} [options.autoMigrateCursor=false] - Opt-in factory-only single-flight auto-migration in list({ cursor }) for unscoped internal callers when zCard < setCard (with 60s drift cooldown). Default false keeps fail-loud contract.
 */
module.exports = (redis, { serviceName, entityName, idPrefix = '', idLength = 16, softDelete = false, storageType = 'string', sensitiveFields = [], searchFields = [], clientId = false, ownable = true, ownerField = null, retention = null, walIgnoreFields = [], autoMigrateCursor = false }) => {
    if (!redis) throw new Error('[EntityFactory] Redis client is required');
    if (!serviceName || !entityName) throw new Error('[EntityFactory] serviceName and entityName are required');

    const SERVICE_UPPER = serviceName.toUpperCase();
    const ENTITY_UPPER = entityName.toUpperCase();
    const useJson = storageType === 'json';

    // Key pattern: SERVICE:ENTITY:ID
    const getDataKey = (id) => {
        if ((typeof id !== 'string' && typeof id !== 'number') ||
            String(id).trim() === '' ||
            String(id).includes(':') ||
            ['INDEX', 'SEQ', 'CURSOR'].includes(String(id).toUpperCase())) {
            throw jsonrpc.INVALID_PARAM(`Invalid ${entityName} id: ${id}`);
        }
        return `${SERVICE_UPPER}:${ENTITY_UPPER}:${id}`;
    };
    // Index pattern: SERVICE:ENTITY:INDEX (Redis Set) — unordered, sMembers-only.
    const getIndexKey = () => `${SERVICE_UPPER}:${ENTITY_UPPER}:INDEX`;
    // Cursor index: SERVICE:ENTITY:INDEX:CURSOR (Redis ZSET, score = insertion sequence,
    // NOT createdAt — see create()). Lets list({cursor}) do a bounded ZRANGE instead of
    // sMembers-the-whole-set-then-slice. Maintained alongside getIndexKey() from create()
    // (zAdd) and hard-delete (zRem); pre-existing entities need migrateCursorIndex() once.
    const getCursorIndexKey = () => `${SERVICE_UPPER}:${ENTITY_UPPER}:INDEX:CURSOR`;
    const getCursorSeqKey = () => `${SERVICE_UPPER}:${ENTITY_UPPER}:INDEX:CURSOR:SEQ`;

    const entityLog = typeof logger.createLogger === 'function'
        ? logger.createLogger(`${serviceName}:${entityName}`)
        : { warn: (...args) => console.warn(...args) };
    let lastSlowScanWarnAt = null;
    let migrateInFlight = null;
    let lastAutoMigrateAt = null;

    const staticProtectedFields = [
        ...(Array.isArray(sensitiveFields) ? sensitiveFields.filter((f) => typeof f === 'string' && f.trim()) : []),
        ...(typeof ownerField === 'string' && ownerField.trim() ? [ownerField.trim()] : []),
    ];
    const { exact: walIgnoreExact, prefixes: walIgnorePrefixes } = compileWalIgnorePaths(walIgnoreFields, staticProtectedFields);
    const shouldSkipUpdateWal = (before, next, activeOwnerField = null) => {
        if (walIgnoreExact.size === 0) return false;
        if (!before || !next || !isPlainObject(before) || !isPlainObject(next)) return false;
        if (before.status !== next.status || before.id !== next.id || before.createdAt !== next.createdAt) {
            return false;
        }
        const effectiveOwnerField = activeOwnerField || (typeof ownerField === 'string' && ownerField.trim() ? ownerField.trim() : null);
        if (effectiveOwnerField && !canonicalDeepEqual(before[effectiveOwnerField], next[effectiveOwnerField], 0)) {
            return false;
        }
        const hasNonIgnoredDiff = (a, b, currentPath, depth) => {
            if (depth > MAX_DEEP_COMPARE_DEPTH) return true;
            if (currentPath) {
                if (currentPath === 'updatedAt') return false;
                const dotIdx = currentPath.indexOf('.');
                const rootSeg = dotIdx === -1 ? currentPath : currentPath.slice(0, dotIdx);
                const isProtected = WAL_PROTECTED_FIELDS.has(rootSeg)
                    || staticProtectedFields.includes(rootSeg)
                    || (effectiveOwnerField && rootSeg === effectiveOwnerField);
                if (!isProtected && walIgnoreExact.has(currentPath)) return false;
            }
            if (canonicalDeepEqual(a, b, depth)) return false;
            if ((currentPath === '' || walIgnorePrefixes.has(currentPath)) && isPlainObject(a) && isPlainObject(b)) {
                const keys = new Set([...definedKeys(a), ...definedKeys(b)]);
                for (const k of keys) {
                    const childPath = currentPath ? `${currentPath}.${k}` : k;
                    if (hasNonIgnoredDiff(a[k], b[k], childPath, depth + 1)) return true;
                }
                return false;
            }
            return true;
        };
        return !hasNonIgnoredDiff(before, next, '', 0);
    };

    // JSON-storage write helper. Only ever invoked on the useJson path (the non-atomic-WAL
    // fallback in update); string entities persist via optimisticUpdate, so this is JSON-only.
    const writeData = async (key, data) => redis.json.set(key, '$', data);
    const readData = async (key) => {
        if (useJson) return redis.json.get(key);
        const raw = await redis.get(key);
        return raw ? JSON.parse(raw) : null;
    };
    const readChunkData = async (chunkKeys) => {
        if (useJson) {
            const results = await redis.json.mGet(chunkKeys, '$');
            return results.map(r => (Array.isArray(r) && r.length > 0 ? r[0] : null));
        }
        const results = await redis.mGet(chunkKeys);
        return results.map(r => (r ? JSON.parse(r) : null));
    };
    const readManyData = async (keys, chunkSize = DEFAULT_READ_CHUNK_SIZE) => {
        if (!Array.isArray(keys) || keys.length === 0) return [];
        const step = Math.max(1, Math.floor(Number(chunkSize)) || DEFAULT_READ_CHUNK_SIZE);
        if (keys.length <= step) return readChunkData(keys);
        const out = [];
        for (let i = 0; i < keys.length; i += step) {
            const chunk = keys.slice(i, i + step);
            const parsed = await readChunkData(chunk);
            for (let j = 0; j < parsed.length; j += 1) out.push(parsed[j]);
            if (i + step < keys.length) await yieldEventLoop();
        }
        return out;
    };

    // --- WAL Helpers ---
    //
    // The ledger row (op/key/before/after/user/txn/stamp) is appended to a Redis
    // Stream (WAL.STREAM) **inside the same MULTI as the data write** — data and
    // ledger commit or fail together, so "state changed but no audit row" and
    // "audit row but no state change" are both structurally impossible. The file
    // copy (disaster-recovery path, walarchiver.js) is produced asynchronously by
    // a consumer group draining the stream into logger.insert().

    // Real node-redis clients can bind ledger writes into MULTI; unit-test mocks
    // (plain objects without xAdd) keep the legacy direct-to-file behavior.
    const canAtomicWal = typeof redis.multi === 'function' && typeof redis.xAdd === 'function';

    // ── 行隔离 ($owner) 自动执行 ──────────────────────────────────────────────
    // passport.md §3.7 在三处强制外部角色声明 ownerField（不声明就拒发会话），Router 把
    // constraints.$owner 原样下发——但执行这一环此前不存在：服务不自己读，外部主体就能
    // 看到全表（docs/feedback/done/passport-owner-isolation-declared-not-enforced.md）。
    // 服务经 requestContext(req) 把 $owner 注入 walContext 后，工厂在数据层自动执行：
    // create 盖章、get/update/delete/destroy 校验归属、list/multiGet 过滤。归属不符一律
    // NOT_FOUND（与 collection 的手工实现同语义——不泄露"这条存在但不是你的"）。
    // 内部/admin/bot 会话没有 $owner → ownerScope() 为 null → 行为与从前完全一致。
    // 注意 fail-closed 方向：外部会话只能看到**盖了自己章**的行；enforcement 之前就存在
    // 的行、或 admin 直建的行没有 owner 字段，对外部会话不可见——这是设计而非缺陷。
    const ownerScope = () => {
        if (!ownable) return null;
        const ctx = walContext.getStore();
        const o = ctx && ctx.owner;
        if (!o) return null;
        if (!o.field) {
            throw jsonrpc.FORBIDDEN('Invalid $owner row-isolation constraint');
        }
        if (Array.isArray(o.values)) {
            const clean = o.values.filter((v) => v !== undefined && v !== null && v !== '');
            if (clean.length === 0) {
                throw jsonrpc.FORBIDDEN('Invalid $owner.values row-isolation constraint (empty set)');
            }
            const valuesSet = new Set(clean);
            return {
                field: o.field,
                value: clean.length === 1 ? clean[0] : undefined,
                values: clean,
                matches: (val) => valuesSet.has(val),
            };
        }
        if (o.value === undefined || o.value === null || o.value === '') {
            throw jsonrpc.FORBIDDEN('Invalid $owner row-isolation constraint');
        }
        return {
            field: o.field,
            value: o.value,
            values: [o.value],
            matches: (val) => val === o.value,
        };
    };
    const stampOrValidateOwner = (targetObj, existingVal = undefined) => {
        const o = ownerScope();
        if (!o) return;
        if (existingVal !== undefined) {
            if (targetObj[o.field] !== undefined && targetObj[o.field] !== existingVal) {
                throw jsonrpc.FORBIDDEN(`Cannot reassign scope field "${o.field}" from "${existingVal}" to "${targetObj[o.field]}"`);
            }
            targetObj[o.field] = existingVal;
            return;
        }
        if (o.values.length === 1) {
            targetObj[o.field] = o.values[0];
            return;
        }
        const candidate = targetObj[o.field];
        if (candidate === undefined || candidate === null || candidate === '') {
            throw jsonrpc.INVALID_PARAM(`Missing required scope field "${o.field}" (permitted values: ${o.values.join(', ')})`);
        }
        if (!o.matches(candidate)) {
            throw jsonrpc.FORBIDDEN(`Value "${candidate}" for "${o.field}" is outside caller's permitted scope`);
        }
        targetObj[o.field] = candidate;
    };
    const ownerFilter = (filter) => {
        const o = ownerScope();
        if (!o) return filter;
        const pred = (item) => !!item && o.matches(item[o.field]);
        return filter ? (item) => pred(item) && filter(item) : pred;
    };
    const assertOwned = (data) => {
        const o = ownerScope();
        if (o && data && !o.matches(data[o.field])) throw jsonrpc.NOT_FOUND(entityName);
        return data;
    };

    /**
     * Strip sensitive fields from data before writing to WAL log.
     */
    const sanitize = (data) => {
        if (!data || sensitiveFields.length === 0) return data;
        const clean = { ...data };
        for (const field of sensitiveFields) {
            if (field in clean) clean[field] = '[REDACTED]';
        }
        return clean;
    };

    // Snapshot → JSON string, capped at WAL.MAX_SNAPSHOT. Oversize snapshots keep
    // an audit row (marker + preview + id) instead of silently dropping the entry.
    const snap = (data) => {
        if (data === null || data === undefined) return 'null';
        const s = JSON.stringify(sanitize(data));
        if (s.length <= WAL.MAX_SNAPSHOT) return s;
        /* istanbul ignore next -- defensive: the oversize-snapshot path always carries a full entity with an id */
        const id = data.id !== undefined ? data.id : null;
        return JSON.stringify({
            __truncated: true, size: s.length,
            preview: s.substring(0, 200), id
        });
    };

    // Flat field map for one ledger row (stream entries are string maps).
    // Lazily stamps a txn id on the walContext store: every entity op inside the
    // same request (walContext.run scope) shares it → multi-entity operations can
    // be grouped/reverted as a unit. trace passes through when a caller sets it.
    const walFields = (op, key, before, after) => {
        const ctx = walContext.getStore();
        if (ctx && !ctx.txn) ctx.txn = generator.generateId(12);
        return {
            op,
            key,
            before: snap(before),
            after: snap(after),
            user: ctx && ctx.uid ? String(ctx.uid) : '',
            txn: (ctx && ctx.txn) || '',
            trace: (ctx && ctx.trace) ? String(ctx.trace) : '',
            stamp: String(clock.now())
        };
    };

    // Append the ledger row to the SAME transaction as the data write.
    // MAXLEN ~ is a memory safety valve only — durable history lives in the
    // archiver's files; the stream is a bounded hot ring buffer.
    const walMulti = (multi, op, key, before, after) => {
        multi.xAdd(WAL.STREAM, '*', walFields(op, key, before, after), {
            TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: WAL.MAXLEN }
        });
    };

    /**
     * Legacy direct file write — degraded clients (mocks without xAdd) only.
     * Never throws — failures are logged to stderr only.
     */
    const walFile = (op, key, before, after) => {
        try {
            const ctx = walContext.getStore();
            if (ctx && !ctx.txn) ctx.txn = generator.generateId(12);
            logger.insert(key, {
                op,
                key,
                before: sanitize(before),
                after: sanitize(after),
                user: ctx?.uid || null,
                txn: ctx?.txn || null,
                stamp: clock.now()
            });
        } catch (e) {
            console.error(`[EntityFactory:WAL] Failed to write log for ${op} ${key}: ${e.message}`);
        }
    };

    // Chunk-wide id assignment for createMany(): generate in memory → de-dupe → prove free
    // with ONE pipelined EXISTS → regenerate only the collisions. create() proves the same
    // property with a SET NX round trip *per row*; this keeps the guarantee and drops the
    // round trips to one per chunk.
    const assignBulkIds = async (slice) => {
        const out = new Array(slice.length);
        const taken = new Set();
        const generated = [];

        slice.forEach((params, i) => {
            const supplied = clientId && params.id !== undefined && params.id !== null && params.id !== '';
            if (supplied) {
                const id = String(params.id);
                if (taken.has(id)) throw jsonrpc.INVALID_PARAM(`${entityName} id "${id}" appears twice in the same batch`);
                taken.add(id);
                out[i] = id;
            } else {
                generated.push(i);
            }
        });

        let unresolved = generated;
        let attempts = 0;
        while (attempts < 10) {
            for (const i of unresolved) {
                let id;
                do { id = idPrefix + generator.generateId(idLength); } while (taken.has(id));
                taken.add(id);
                out[i] = id;
            }
            // First pass probes every id (client-supplied included, so a duplicate of an
            // existing row still fails loudly); later passes only re-probe the collisions.
            const probeIdx = attempts === 0 ? slice.map((_, i) => i) : unresolved;
            const probe = redis.multi();
            for (const i of probeIdx) probe.exists(getDataKey(out[i]));
            const flags = await probe.exec();

            const collided = [];
            probeIdx.forEach((i, n) => {
                if (Number(flags[n]) === 0) return;
                const params = slice[i];
                if (clientId && params.id !== undefined && params.id !== null && params.id !== '') {
                    throw jsonrpc.INVALID_PARAM(`${entityName} id "${out[i]}" already exists`);
                }
                taken.delete(out[i]);
                collided.push(i);
            });
            if (collided.length === 0) return out;
            unresolved = collided;
            attempts++;
        }
        throw new Error('[EntityFactory] Failed to generate unique IDs for a batch after 10 attempts.');
    };

    return {
        /**
         * Create a new entity instance.
         */
        async create(params) {
            // Validate multi-value $owner scope BEFORE reserving the Redis key so invalid creates leave no orphan key.
            const _preCheck = { ...params };
            stampOrValidateOwner(_preCheck);

            let id;
            let key;

            if (clientId && params.id !== undefined && params.id !== null && params.id !== '') {
                // Client-supplied key (opt-in): use params.id verbatim as the entity id,
                // enforce uniqueness via NX. This is what services like fulfillment.profile
                // want — a meaningful key (e.g. 'standard_trade') rather than a generated one.
                id = String(params.id);
                key = getDataKey(id);
                const reserved = useJson
                    ? await redis.json.set(key, '$', {}, { NX: true })
                    : await redis.set(key, JSON.stringify({}), { NX: true });
                if (!(reserved === 'OK' || reserved === true)) {
                    throw jsonrpc.INVALID_PARAM(`${entityName} id "${id}" already exists`);
                }
            } else {
                // Generate a unique Base58 id.
                let success = false;
                let attempts = 0;
                const maxAttempts = 10;
                while (!success && attempts < maxAttempts) {
                    id = idPrefix + generator.generateId(idLength);
                    key = getDataKey(id);
                    const result = useJson
                        ? await redis.json.set(key, '$', {}, { NX: true })
                        : await redis.set(key, JSON.stringify({}), { NX: true });
                    if (result === 'OK' || result === true) success = true;
                    else attempts++;
                }
                if (!success) {
                    throw new Error(`[EntityFactory] Failed to generate unique ID after ${maxAttempts} attempts.`);
                }
            }

            const indexKey = getIndexKey();
            const now = clock.now();
            const data = {
                status: STATUS_ACTIVE,
                ...params,
                id, // force: data.id ALWAYS equals the Redis key id (params.id can never corrupt it)
                createdAt: params.createdAt !== undefined ? params.createdAt : now,
                updatedAt: now
            };
            // 行隔离盖章：owner-scoped 会话建的行归它所有。放在 params 展开之后 = 覆盖
            // 客户端传入的同名字段（防伪造归属），且先于 WAL 快照（账本记录的是终值）。
            stampOrValidateOwner(data);

            // Cursor index score = insertion sequence (INCR), not createdAt. createdAt can be
            // client-supplied (backdated imports) and two creates can land in the same ms —
            // either would make a createdAt-keyed ZSET score collide or tie ambiguously at the
            // page boundary. INCR is atomic and strictly increasing, so ties are structurally
            // impossible; the one-time extra round trip only happens on create(), never on list().
            const cursorIndexKey = getCursorIndexKey();
            const seq = await redis.incr(getCursorSeqKey());

            if (canAtomicWal) {
                // 数据 + 索引 + 账本同一个 MULTI:三者同生共死。
                // (node-redis v5 起 json.* 命令同样可入事务 — 旧注释"json 不支持 MULTI"已过时)
                const multi = redis.multi();
                if (useJson) multi.json.set(key, '$', data);
                else multi.set(key, JSON.stringify(data));
                multi.sAdd(indexKey, id);
                multi.zAdd(cursorIndexKey, { score: seq, value: id });
                walMulti(multi, 'create', key, null, data);
                await multi.exec();
            } else if (useJson) {
                await redis.json.set(key, '$', data);
                await redis.sAdd(indexKey, id);
                await redis.zAdd(cursorIndexKey, { score: seq, value: id });
                walFile('create', key, null, data);
            } else {
                const multi = redis.multi();
                multi.set(key, JSON.stringify(data));
                multi.sAdd(indexKey, id);
                multi.zAdd(cursorIndexKey, { score: seq, value: id });
                await multi.exec();
                walFile('create', key, null, data);
            }

            return data;
        },

        /**
         * Bulk create — the write side's counterpart to multiGet().
         *
         * @why create() costs 3 round trips per row (SET NX id probe → INCR sequence →
         *      MULTI[data + index + cursor + WAL]). At import scale — account balances,
         *      journal lines, statements arrive by the thousand — that serial cost is a
         *      structural ceiling, and the wall it hits first is the Router's 10s forward
         *      timeout, not memory or Redis. Worse, that timeout does not cancel the
         *      downstream handler: the caller gets -32099 while the write actually
         *      succeeds. This writes a whole chunk in ONE round trip with the identical
         *      key structure — same data key, same SET index, same cursor ZSET, same
         *      per-row WAL row — so the speedup is not bought by writing less.
         *      (docs/feedback/done/entity-factory-no-bulk-write.md)
         * @attention
         *   1. Sequence numbers come from one INCRBY per chunk instead of one INCR per row.
         *      The allocated range is contiguous and strictly increasing — the only property
         *      the cursor ZSET relies on (see create()).
         *   2. Uniqueness is proven per CHUNK, not per row (see assignBulkIds).
         *   3. Each chunk is one MULTI, so a chunk applies whole or not at all. Across
         *      chunks it is not one transaction: a failure mid-import leaves earlier chunks
         *      written. Import-style callers should be re-runnable anyway (see deleteMany).
         * @param {object[]} rows - Same shape you would pass to create(), one per entity.
         * @param {number} [chunkSize=500] - Rows per MULTI. Higher = fewer round trips and a
         *                                   bigger command buffer; 500 is where the curve flattens.
         * @returns {Promise<{items: object[], total: number}>} created rows, in input order.
         */
        async createMany(rows, { chunkSize = 500 } = {}) {
            if (!Array.isArray(rows)) throw jsonrpc.INVALID_PARAM('rows must be an array');
            if (rows.length === 0) return { items: [], total: 0 };
            // Degraded clients (unit-test mocks without MULTI) keep working, one row at a time.
            if (typeof redis.multi !== 'function') {
                const items = [];
                for (const params of rows) items.push(await this.create(params));
                return { items, total: items.length };
            }

            const indexKey = getIndexKey();
            const cursorIndexKey = getCursorIndexKey();
            const owner = ownerScope();
            const items = [];

            for (let start = 0; start < rows.length; start += chunkSize) {
                const slice = rows.slice(start, start + chunkSize);
                for (const params of slice) {
                    stampOrValidateOwner({ ...params });
                }
                const ids = await assignBulkIds(slice);
                const base = await redis.incrBy(getCursorSeqKey(), slice.length);
                const firstSeq = base - slice.length + 1;

                const now = clock.now();
                const multi = redis.multi();
                const batch = [];
                for (let i = 0; i < slice.length; i++) {
                    const params = slice[i];
                    const id = ids[i];
                    const key = getDataKey(id);
                    const data = {
                        status: STATUS_ACTIVE,
                        ...params,
                        id, // force: data.id ALWAYS equals the Redis key id
                        createdAt: params.createdAt !== undefined ? params.createdAt : now,
                        updatedAt: now
                    };
                    // 行隔离盖章：与 create() 同序（params 展开之后，先于 WAL 快照）。
                    if (owner) stampOrValidateOwner(data);

                    if (useJson) multi.json.set(key, '$', data);
                    else multi.set(key, JSON.stringify(data));
                    multi.sAdd(indexKey, id);
                    multi.zAdd(cursorIndexKey, { score: firstSeq + i, value: id });
                    if (canAtomicWal) walMulti(multi, 'create', key, null, data);
                    batch.push(data);
                }
                await multi.exec();
                if (!canAtomicWal) for (const d of batch) walFile('create', getDataKey(d.id), null, d);
                items.push(...batch);
            }
            return { items, total: items.length };
        },

        /**
         * Create or update an entity (Upsert).
         * @param {string|null} id - If null, creates new. If string, updates existing.
         */
        async save(id, data) {
            if (!id) {
                const res = await this.create(data);
                return res.id;
            }
            const res = await this.update({ id, ...data });
            return res.id;
        },

        /**
         * Retrieve a single entity by ID.
         */
        async get({ id }) {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            const key = getDataKey(id);
            const data = await readData(key);
            if (!data) throw jsonrpc.NOT_FOUND(entityName);
            return assertOwned(data);
        },

        /**
         * Update an existing entity.
         */
        async update({ id, ...updates }) {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            const key = getDataKey(id);

            // 行隔离：先验归属（不符 → NOT_FOUND，经 this.get 的 assertOwned），再锁死
            // owner 字段不可被 update 改走（否则 owner-scoped 会话能把行转让/脱离隔离）。
            const _owner = ownerScope();
            if (_owner) {
                const currentRow = await this.get({ id });
                stampOrValidateOwner(updates, currentRow[_owner.field]);
            }

            if (useJson) {
                // RedisJSON 存储:读改写本身仍非原子(并发 update 可互相覆盖,已知缺口 §8.2,
                // 目前无并发 patch 热点);但【写 + 账本】已绑进同一个 MULTI。
                const existing = await this.get({ id });
                const updated = { ...existing, ...updates, updatedAt: clock.now() };
                const skipWal = shouldSkipUpdateWal(existing, updated, _owner ? _owner.field : null);
                if (canAtomicWal) {
                    const multi = redis.multi();
                    multi.json.set(key, '$', updated);
                    if (!skipWal) walMulti(multi, 'update', key, existing, updated);
                    await multi.exec();
                } else {
                    await writeData(key, updated);
                    if (!skipWal) walFile('update', key, existing, updated);
                }
                return updated;
            }

            // string 存储:原子乐观 CAS(WATCH/MULTI),并发 update 不丢更新。
            // 账本 xAdd 经 onMulti 进同一个事务:CAS 重试时每轮用该轮真实 before/after 重建,
            // 只随最终成功的 EXEC 落地 → 账本链(本条 before === 上条 after)严格成立。
            let before = null;
            const ownerField = _owner ? _owner.field : null;
            const updated = await optimisticUpdate(redis, key, (existing) => {
                assertOwned(existing);
                before = existing;
                return {
                    ...existing,
                    ...updates,
                    ...(_owner ? { [_owner.field]: existing[_owner.field] } : {}),
                    updatedAt: clock.now()
                };
            }, canAtomicWal
                ? {
                    onMulti: (multi, { before: b, next }) => {
                        if (!shouldSkipUpdateWal(b, next, ownerField)) {
                            walMulti(multi, 'update', key, b, next);
                        }
                    }
                }
                : {});
            if (updated === null) throw jsonrpc.NOT_FOUND(entityName);

            if (!canAtomicWal && !shouldSkipUpdateWal(before, updated, ownerField)) {
                walFile('update', key, before, updated);
            }

            return updated;
        },

        /**
         * Delete an entity.
         * @strategy If softDelete=true, marks status as 'DELETED'. Otherwise purges the key.
         */
        async delete({ id }) {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            const key = getDataKey(id);
            const indexKey = getIndexKey();

            if (softDelete) {
                return this.update({ id, status: STATUS_DELETED });
            }

            // Hard delete: read before for WAL, then remove
            const existing = await readData(key);
            if (!existing) throw jsonrpc.NOT_FOUND(entityName);
            assertOwned(existing);   // 行隔离：不是你的行 → NOT_FOUND

            // Soft-delete never sRem's the SET index either (see the early return above), so
            // the cursor ZSET mirrors that: only a real hard delete removes the id from both.
            const cursorIndexKey = getCursorIndexKey();

            if (canAtomicWal) {
                // DEL 是核心命令,json/string 实体都走同一个 MULTI(删除 + 去索引 + 账本)
                const multi = redis.multi();
                multi.del(key);
                multi.sRem(indexKey, id);
                multi.zRem(cursorIndexKey, id);
                walMulti(multi, 'delete', key, existing, null);
                await multi.exec();
            } else {
                if (useJson) {
                    await redis.del(key);
                    await redis.sRem(indexKey, id);
                    await redis.zRem(cursorIndexKey, id);
                } else {
                    const multi = redis.multi();
                    multi.del(key);
                    multi.sRem(indexKey, id);
                    multi.zRem(cursorIndexKey, id);
                    await multi.exec();
                }
                walFile('delete', key, existing, null);
            }

            return { success: true };
        },

        /**
         * Bulk delete — the other half of the import problem. A re-import deletes the old
         * period before writing the new one, so both directions sit on the hot path: at
         * 21k rows finance was paying the per-row round trip twice.
         *
         * @attention
         *   1. Missing ids are SKIPPED and counted, not thrown. A bulk delete must be
         *      re-runnable (retried imports, at-least-once delivery); single-row delete()
         *      keeps its NOT_FOUND throw. For an owner-scoped session a row belonging to
         *      someone else is counted as skipped too — indistinguishable from absent, the
         *      same non-disclosure rule assertOwned() enforces elsewhere.
         *   2. On soft-delete entities this stamps status DELETED **without** the CAS retry
         *      update() performs: a concurrent write to a row inside the batch is
         *      last-write-wins. That is the deliberate bulk trade — use delete() per row
         *      for contended rows. Batch-replace entities (the import case) declare
         *      softDelete: false and take the hard-delete path below anyway.
         * @param {string[]} ids
         * @param {number} [chunkSize=500]
         * @returns {Promise<{deleted: number, skipped: number}>}
         */
        async deleteMany(ids, { chunkSize = 500 } = {}) {
            if (!Array.isArray(ids)) throw jsonrpc.INVALID_PARAM('ids must be an array');
            if (ids.length === 0) return { deleted: 0, skipped: 0 };
            if (typeof redis.multi !== 'function') {
                let deleted = 0, skipped = 0;
                for (const id of ids) {
                    try { await this.delete({ id }); deleted++; } catch (_) { skipped++; }
                }
                return { deleted, skipped };
            }

            const indexKey = getIndexKey();
            const cursorIndexKey = getCursorIndexKey();
            const owner = ownerScope();
            let deleted = 0;
            let skipped = 0;

            for (let start = 0; start < ids.length; start += chunkSize) {
                const slice = ids.slice(start, start + chunkSize);
                const existing = await readManyData(slice.map(getDataKey));
                const now = clock.now();
                const multi = redis.multi();
                const pendingWal = [];
                let queued = 0;

                for (let i = 0; i < slice.length; i++) {
                    const id = slice[i];
                    const before = existing[i];
                    // Absent, or not this session's row → skip (see @attention 1).
                    if (!before || (owner && !owner.matches(before[owner.field]))) { skipped++; continue; }
                    const key = getDataKey(id);

                    if (softDelete) {
                        const after = { ...before, status: STATUS_DELETED, updatedAt: now };
                        if (useJson) multi.json.set(key, '$', after);
                        else multi.set(key, JSON.stringify(after));
                        if (canAtomicWal) walMulti(multi, 'update', key, before, after);
                        else pendingWal.push(['update', key, before, after]);
                    } else {
                        // Hard delete drops the id from BOTH indexes, mirroring delete().
                        multi.del(key);
                        multi.sRem(indexKey, id);
                        multi.zRem(cursorIndexKey, id);
                        if (canAtomicWal) walMulti(multi, 'delete', key, before, null);
                        else pendingWal.push(['delete', key, before, null]);
                    }
                    queued++;
                }

                if (queued > 0) {
                    await multi.exec();
                    for (const [op, key, before, after] of pendingWal) walFile(op, key, before, after);
                    deleted += queued;
                }
            }
            return { deleted, skipped };
        },

        /**
         * Restore a soft-deleted entity to ACTIVE status.
         */
        async restore({ id }) {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            if (!softDelete) throw jsonrpc.INTERNAL_ERROR('Restore only available for soft-delete entities');

            const existing = await this.get({ id });
            if (existing.status !== STATUS_DELETED) {
                return existing;
            }

            return this.update({ id, status: STATUS_ACTIVE });
        },

        /**
         * Update the status of an entity.
         * @on_demand This is provided as a utility for custom state transitions (e.g., PENDING).
         *            Microservices should only expose this in their introspection if needed.
         */
        async status({ id, status }) {
            if (!id || !status) throw jsonrpc.INVALID_PARAM('id and status required');
            return this.update({ id, status: status.toUpperCase() });
        },

        /**
         * List entities with pagination and status filtering.
         *
         * @param {number}   [batchSize] - If set, fetch IDs in chunks of this size,
         *                                 applying `filter` per batch to reduce peak memory.
         *                                 Useful when total records are large but matches are few.
         *                                 ⚠️ When batchSize is set, `limit`/`offset` are IGNORED
         *                                 and EVERY match is returned — long-standing behavior,
         *                                 previously unwritten, now contractual. For an explicit
         *                                 fetch-all prefer listAll(), which doesn't materialize
         *                                 the whole index.
         * @param {Function} [filter]    - Per-item predicate applied inside each batch.
         *                                 Only matched items are kept; the raw batch is released.
         * @param {string}   [keyword]   - Optional keyword to search against configured searchFields.
         * @param {string|null} [cursor] - Opt into bounded cursor pagination instead of the
         *                                 default offset path (see _listByCursor). Pass `null`
         *                                 for the first page, then `response.nextCursor` for
         *                                 each subsequent call. Omit entirely (don't pass the
         *                                 key at all) to keep today's offset/total behavior —
         *                                 that path is untouched by cursor mode.
         * @param {string}   [onTruncate] - Offset path only. Pass 'throw' to fail loudly when the
         *                                 page drops matched items, instead of returning a partial
         *                                 `items` — for callers where a wrong number is worse than
         *                                 an error (reports, finance). Default: return the page
         *                                 with `truncated: true` (see multiGet).
         */
        async list({ status = STATUS_ACTIVE, limit = 50, offset = 0, includeDeleted = false, batchSize, filter, keyword, cursor, onTruncate } = {}) {
            // 行隔离在最外层合入：keyword 分支往下复合的是 finalFilter（而不是原始 filter），
            // owner 谓词才不会在那个分支被覆盖丢掉。
            let finalFilter = ownerFilter(filter);

            // Auto-construct keyword filter if searchFields are configured
            if (keyword && searchFields && searchFields.length > 0) {
                const kw = keyword.toLowerCase();
                const keywordFilter = (item) => {
                    for (const field of searchFields) {
                        const val = field.split('.').reduce((obj, key) => obj && obj[key], item);
                        if (val && String(val).toLowerCase().includes(kw)) return true;
                    }
                    return false;
                };
                const base = finalFilter;
                finalFilter = base ? (item) => base(item) && keywordFilter(item) : keywordFilter;
            }

            // cursor === undefined (key not sent at all) → every existing caller, unchanged.
            // cursor === null / a string → explicit opt-in to the bounded ZRANGE path below.
            if (cursor !== undefined) {
                return this._listByCursor({ cursor, limit, status, includeDeleted, filter: finalFilter });
            }

            const indexKey = getIndexKey();
            // 现有 offset 路径的既定行为：v1.1.13 起 list({cursor}) 是有界的快路径 opt-in，
            // 这里保持不变正是为了不传 cursor 的调用方零变化（见 CHANGELOG v1.1.13）。
            const ids = await redis.sMembers(indexKey); // SAFE: legacy path, cursor 是 opt-in 快路径

            if (!ids || ids.length === 0) return { items: [], total: 0, truncated: false };

            if (ids.length >= SLOW_SCAN_WARN_THRESHOLD) {
                const nowMs = clock.now();
                if (lastSlowScanWarnAt === null || (nowMs - lastSlowScanWarnAt) >= SLOW_SCAN_WARN_INTERVAL_MS) {
                    lastSlowScanWarnAt = nowMs;
                    try {
                        entityLog.warn(
                            `[entity:slow-scan] ${SERVICE_UPPER}:${ENTITY_UPPER} legacy list() scanned ${ids.length} ids ` +
                            `(>= ${SLOW_SCAN_WARN_THRESHOLD}) without cursor pagination — migrate to list({ cursor, limit }) ` +
                            `to avoid blocking the event loop.`
                        );
                    } catch (_) { /* diagnostic log must never abort list() */ }
                }
            }

            // Batched path: only when caller explicitly supplies a valid positive integer batchSize
            const parsedBatch = (typeof batchSize === 'number' || (typeof batchSize === 'string' && batchSize.trim() !== ''))
                ? Math.floor(Number(batchSize))
                : NaN;
            if (Number.isFinite(parsedBatch) && parsedBatch >= 1) {
                const step = Math.min(parsedBatch, DEFAULT_READ_CHUNK_SIZE);
                const matched = [];
                for (let i = 0; i < ids.length; i += step) {
                    const chunk = ids.slice(i, i + step);
                    const keys = chunk.map(id => getDataKey(id));
                    const results = await readChunkData(keys);
                    for (const item of results) {
                        if (!item) continue;
                        if (!includeDeleted && status && item.status !== status) continue;
                        if (finalFilter && !finalFilter(item)) continue;
                        matched.push(item);
                    }
                    // chunk + results go out of scope here → GC; yield to prevent event-loop starvation
                    if (i + step < ids.length) await yieldEventLoop();
                }
                // Same newest-first default as the multiGet path (see below).
                matched.sort((a, b) => toSortableMs(b.createdAt) - toSortableMs(a.createdAt));
                return { items: matched, total: matched.length, truncated: false };
            }

            return this.multiGet({ ids, status, limit, offset, includeDeleted, filter: finalFilter, onTruncate });
        },

        /**
         * Fetch ALL matching entities — the first-class "give me everything" form.
         *
         * @why Callers used to fake this with list({ limit: <a big number> }): anything past
         *      the guess is silently sliced away, and allOf-style callers that only read
         *      `items` never see the loss (`total` is honest, but nobody compares). This
         *      walks the bounded cursor path (_listByCursor) page by page instead: the
         *      result has no upper bound, and peak per-round-trip cost is one page.
         * @attention Entities created before the cursor ZSET existed need a one-time
         *      migrateCursorIndex(); rather than making every deploy environment remember
         *      to run it (forgetting = a hard 500), this self-heals: it catches that
         *      specific fail-loud refusal, runs the idempotent migration in place, and
         *      retries — the migration's full-scan cost is paid exactly once.
         *      (Upstreamed from finance's insight listAll wrapper.)
         * @returns {Promise<{items: Array, total: number, truncated: false}>} newest-first.
         */
        async listAll({ status = STATUS_ACTIVE, includeDeleted = false, filter, keyword, pageSize = 1000 } = {}) {
            const walk = async () => {
                const out = [];
                let cursor = null;
                do {
                    const { items, nextCursor } = await this.list({ cursor, limit: pageSize, status, includeDeleted, filter, keyword });
                    out.push(...items);
                    cursor = nextCursor;
                } while (cursor !== null);
                return out;
            };
            let items;
            try {
                items = await walk();
            } catch (e) {
                if (!/sorted index not migrated/.test(String(e && e.message))) throw e;
                await this.migrateCursorIndex();
                items = await walk();
            }
            return { items, total: items.length, truncated: false };
        },

        /**
         * Retrieve multiple entities by ID list.
         */
        async multiGet({ ids, status = STATUS_ACTIVE, limit, offset, includeDeleted = false, filter, onTruncate }) {
            if (!ids || !Array.isArray(ids) || ids.length === 0) return { items: [], total: 0, truncated: false };
            // 行隔离：multiGet 也被服务直接调用（不只经 list），这里再合一次。经 list 进来时
            // filter 已含 owner 谓词，重复合入是纯谓词、幂等无害。
            filter = ownerFilter(filter);

            // Validate all IDs upfront before reading any chunks from Redis
            const allKeys = ids.map(id => getDataKey(id));
            const filtered = [];
            for (let i = 0; i < allKeys.length; i += DEFAULT_READ_CHUNK_SIZE) {
                const keys = allKeys.slice(i, i + DEFAULT_READ_CHUNK_SIZE);
                const results = await readChunkData(keys);
                for (const item of results) {
                    if (!item) continue;
                    if (!includeDeleted && status && item.status !== status) continue;
                    if (filter && !filter(item)) continue;
                    filtered.push(item);
                }
                // Unmatched rows in this chunk go out of scope for GC; yield between chunks
                // so large unindexed scans never freeze the Node event loop.
                if (i + DEFAULT_READ_CHUNK_SIZE < allKeys.length) await yieldEventLoop();
            }

            // Default order: newest-first. The index is a Redis SET (sMembers is
            // unordered), so without this lists come back in arbitrary order. Sort by
            // createdAt desc BEFORE pagination so newest-first holds across pages, not
            // just within a page. Missing createdAt sorts last (treated as 0).
            // toSortableMs: createdAt may be epoch ms (factory standard) OR an ISO
            // string (storage/user) — coerce so newest-first holds for both.
            filtered.sort((a, b) => toSortableMs(b.createdAt) - toSortableMs(a.createdAt));

            // Pagination (Optional for multiGet if limit/offset provided)
            const start = offset || 0;
            const end = limit ? start + limit : filtered.length;
            const paged = filtered.slice(start, end);

            // Truncation is a signal, never silent: `truncated` = this response does not
            // contain every match (true on any non-final page — pagers read `total` and
            // don't care; fetch-all-by-big-limit callers finally get told). onTruncate
            // 'throw' upgrades the signal to an error for callers where a short list is
            // worse than a crash.
            const truncated = paged.length < filtered.length;
            if (truncated && onTruncate === 'throw') {
                throw jsonrpc.INVALID_PARAMS(
                    `list truncated: ${filtered.length} matched, only ${paged.length} returned ` +
                    `(offset=${start}, limit=${limit}). Page through, or use listAll() for the full set.`
                );
            }

            return {
                items: paged,
                total: filtered.length,
                truncated
            };
        },

        /**
         * Bounded cursor pagination — the fast path behind list({cursor}).
         *
         * @why The offset path above (and multiGet) must materialize the ENTIRE index
         *      (sMembers + mGet-everything + sort-everything) before it can slice out one
         *      page, because a plain Redis SET has no order. This path instead reads a
         *      ZRANGE window off the cursor ZSET (score = insertion sequence, see create()),
         *      so cost is proportional to `limit`, not to collection size.
         * @attention
         *   1. Requires migrateCursorIndex() to have run at least once for entities that
         *      existed before this ZSET was introduced — by design this throws rather than
         *      silently degrading to the slow path (see PR discussion): a silent fallback
         *      would make "is cursor mode actually fast right now" undiscoverable.
         *   2. `status`/`filter`/`keyword` are applied AFTER the bounded fetch, per page —
         *      a page can come back with fewer than `limit` items if most of the window
         *      doesn't match. No items are skipped across calls (nextCursor always advances
         *      past every id considered, matched or not), so repeated calls eventually walk
         *      the whole collection — it just isn't a firm "exactly limit per page" guarantee.
         *   3. No `total` — keyset/cursor pagination doesn't know "how many pages" without
         *      a maintained counter (a write-path cost every list() call must not incur just
         *      because SOME callers want cursor mode). Callers wanting cursor mode accept
         *      "load more" UX, not "page X of Y".
         */
        async _listByCursor({ cursor, limit = 50, status = STATUS_ACTIVE, includeDeleted = false, filter }) {
            const scopedOwner = ownerScope();
            filter = ownerFilter(filter);   // 行隔离（经 list 进来已含，幂等）
            const indexKey = getIndexKey();
            const cursorIndexKey = getCursorIndexKey();

            let [setCard, zCard] = await Promise.all([redis.sCard(indexKey), redis.zCard(cursorIndexKey)]);
            if (zCard < setCard) {
                // Only factory-configured autoMigrateCursor AND unscoped internal/admin callers may
                // self-heal the global cursor index — never allow $owner-scoped external tenants to
                // trigger cross-tenant full-table scans.
                if (!autoMigrateCursor || scopedOwner) {
                    throw jsonrpc.INVALID_PARAMS(
                        `Cursor pagination not available for ${entityName}: sorted index not migrated yet ` +
                        `(has ${zCard} of ${setCard} ids indexed). Run migrateCursorIndex() once for this entity, then retry.`
                    );
                }
                const nowMs = clock.now();
                if (!migrateInFlight && lastAutoMigrateAt !== null && (nowMs - lastAutoMigrateAt) < AUTO_MIGRATE_COOLDOWN_MS) {
                    throw jsonrpc.INVALID_PARAMS(
                        `Cursor pagination not available for ${entityName}: index drift persisted after recent auto-migration ` +
                        `(has ${zCard} of ${setCard} ids indexed). Check index integrity or retry after cooldown.`
                    );
                }
                if (!migrateInFlight) {
                    migrateInFlight = Promise.resolve()
                        .then(() => this.migrateCursorIndex())
                        .then((res) => {
                            // Only arm cooldown after a completed migration; transient Redis errors stay retryable.
                            lastAutoMigrateAt = clock.now();
                            return res;
                        })
                        .finally(() => {
                            migrateInFlight = null;
                        });
                }
                await migrateInFlight;
                [setCard, zCard] = await Promise.all([redis.sCard(indexKey), redis.zCard(cursorIndexKey)]);
                if (zCard < setCard) {
                    throw jsonrpc.INVALID_PARAMS(
                        `Cursor pagination not available for ${entityName}: sorted index still incomplete after auto-migration ` +
                        `(has ${zCard} of ${setCard} ids indexed).`
                    );
                }
            }

            let afterSeq = null;
            if (cursor !== null) {
                afterSeq = parseInt(cursor, 10);
                if (!Number.isFinite(afterSeq)) throw jsonrpc.INVALID_PARAMS(`Invalid cursor: ${cursor}`);
            }

            // ZRANGE ... BYSCORE REV takes the bounds as (max, min) — NOT (min, max) — when
            // REV is set. Passing them the "intuitive" way silently returns nothing or the
            // wrong order; verified against a live Redis before relying on this (see PR notes).
            const upperBound = afterSeq === null ? '+inf' : `(${afterSeq}`;
            const candidateIds = await redis.zRange(cursorIndexKey, upperBound, '-inf', {
                BY: 'SCORE', REV: true, LIMIT: { offset: 0, count: limit }
            });

            if (candidateIds.length === 0) return { items: [], nextCursor: null };

            const keys = candidateIds.map(id => getDataKey(id));
            const results = await readManyData(keys);
            const items = results.filter(item => {
                if (!item) return false;
                if (!includeDeleted && status && item.status !== status) return false;
                if (filter && !filter(item)) return false;
                return true;
            });

            // Cursor always advances past every candidate considered (not just matched ones),
            // so a filtered-out run never causes a stall or a re-fetch loop on the same window.
            const lastConsidered = candidateIds[candidateIds.length - 1];
            const lastSeq = await redis.zScore(cursorIndexKey, lastConsidered);
            const nextCursor = candidateIds.length < limit ? null : String(lastSeq);

            return { items, nextCursor };
        },

        /**
         * One-time backfill: build the cursor ZSET for entities that existed before it was
         * introduced. Idempotent (zAdd overwrites, SEQ is reset to the same count) — safe to
         * re-run. New entities never need this; create() maintains the ZSET going forward.
         * Not exposed as an RPC method by convention — call it from a maintenance script.
         */
        async migrateCursorIndex({ chunkSize = 2000 } = {}) {
            const step = Math.max(1, Math.floor(Number(chunkSize)) || 2000);
            const indexKey = getIndexKey();
            const cursorIndexKey = getCursorIndexKey();
            const seqKey = getCursorSeqKey();
            const ids = await redis.sMembers(indexKey); // SAFE: 一次性迁移脚本，非热路径

            if (ids.length === 0) {
                return { migrated: 0 };
            }

            // Identify ONLY ids not yet present in the cursor ZSET so existing scores are never
            // rewritten and concurrent creates / deletes cannot collide or resurrect zombies.
            const missingIds = [];
            for (let i = 0; i < ids.length; i += DEFAULT_READ_CHUNK_SIZE) {
                const slice = ids.slice(i, i + DEFAULT_READ_CHUNK_SIZE);
                const scores = await Promise.all(slice.map((id) => redis.zScore(cursorIndexKey, id)));
                for (let j = 0; j < slice.length; j += 1) {
                    if (scores[j] === null || scores[j] === undefined) missingIds.push(slice[j]);
                }
                if (i + DEFAULT_READ_CHUNK_SIZE < ids.length) await yieldEventLoop();
            }

            if (missingIds.length === 0) {
                return { migrated: 0 };
            }

            const keys = missingIds.map((id) => getDataKey(id));
            const items = await readManyData(keys);
            // Oldest-first assignment — skip ids whose data key was concurrently deleted.
            const ranked = [];
            for (let i = 0; i < missingIds.length; i += 1) {
                if (items[i] === null) continue;
                ranked.push({ id: missingIds[i], createdAt: items[i].createdAt || 0 });
            }
            if (ranked.length === 0) {
                return { migrated: 0 };
            }
            ranked.sort((a, b) => toSortableMs(a.createdAt) - toSortableMs(b.createdAt));

            // Atomically reserve a strictly monotonic, non-overlapping sequence range via INCRBY
            // (never resets SEQ backwards with SET, eliminating score collisions with live creates).
            let firstSeq;
            if (typeof redis.incrBy === 'function') {
                const endSeq = await redis.incrBy(seqKey, ranked.length);
                firstSeq = endSeq - ranked.length + 1;
            } else {
                const curSeq = Number(await redis.get(seqKey)) || 0;
                firstSeq = curSeq + 1;
                await redis.set(seqKey, String(curSeq + ranked.length));
            }

            for (let i = 0; i < ranked.length; i += step) {
                const chunk = ranked.slice(i, i + step);
                const multi = redis.multi();
                chunk.forEach((r, j) => {
                    multi.zAdd(cursorIndexKey, { score: firstSeq + i + j, value: r.id }, { NX: true });
                });
                await multi.exec();
                if (i + step < ranked.length) await yieldEventLoop();
            }

            return { migrated: ranked.length };
        },

        /**
         * Check if an entity can be permanently destroyed.
         * @on_demand These are utility methods for physical data purging.
         *            Microservices should only expose them in introspection if needed.
         */
        async purgeable({ id }) {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            return { canDestroy: true, reason: null, count: 0 };
        },

        /**
         * Permanently destroy an entity (Hard Delete).
         * @on_demand Bypasses soft-delete logic: purges the data key AND its index entries.
         * @when Not merely "dangerous, avoid it" — for entities carrying LARGE PAYLOADS
         *       (html/content/sample fields of 100KB+) this is the CORRECT cleanup path.
         *       `delete` on a softDelete entity only flips `status`: the payload keeps
         *       costing memory and keeps landing in backups, with no error and nothing
         *       in `list` to hint at it (measured once: 85 tombstones = 81% of an entity's
         *       10.39MB; hard-deleting them took the whole DB 44.64MB -> 24.03MB).
         *       Legitimate uses: records evicted by a retention cap, data already migrated
         *       elsewhere, raw material nobody will restore.
         *       See docs/authoring/modeling.md (要不要软删) + service.md §6.6 (c).
         */
        async destroy({ id }) {
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            const key = getDataKey(id);
            const indexKey = getIndexKey();

            // Read before for WAL
            const existing = await readData(key);
            if (!existing) throw jsonrpc.NOT_FOUND(entityName);
            assertOwned(existing);   // 行隔离：不是你的行 → NOT_FOUND

            // Purge drops the id from BOTH indexes. Before this, destroy() sRem'd the SET
            // but left the id in the cursor ZSET forever: reads stayed correct (the orphan
            // fetches null and is filtered out) but the ZSET grew unboundedly and every
            // cursor page wasted part of its window on ids whose data was gone.
            const cursorIndexKey = getCursorIndexKey();

            if (canAtomicWal) {
                const multi = redis.multi();
                multi.del(key);
                multi.sRem(indexKey, id);
                multi.zRem(cursorIndexKey, id);
                walMulti(multi, 'destroy', key, existing, null);
                await multi.exec();
            } else {
                if (useJson) {
                    await redis.del(key);
                    await redis.sRem(indexKey, id);
                    await redis.zRem(cursorIndexKey, id);
                } else {
                    const multi = redis.multi();
                    multi.del(key);
                    multi.sRem(indexKey, id);
                    multi.zRem(cursorIndexKey, id);
                    await multi.exec();
                }
                walFile('destroy', key, existing, null);
            }

            return { success: true };
        },

        /**
         * Lifecycle retention & cold archive compaction (`entity.compact`).
         *
         * @why High-turnover entities (`hive.job`, `scout.capture`, `gateway.delivery`,
         *      `orchestrator.run`) accumulate thousands of terminal records in hot Redis
         *      memory, slowing down unindexed `list()` scans while still needing audit
         *      traceability. `compact()` evicts terminal records older than `ttlDays` ONLY
         *      after appending and `fsync`ing them to a monthly JSONL cold archive file, and
         *      atomically cleans up the data key + SET index + cursor ZSET in one `MULTI`.
         *      (docs/feedback/done/entity-lifecycle-retention-and-oss-loopback-guard.md §一)
         */
        async compact({
            dryRun = false,
            batchSize = 500,
            archiveDir = null,
            ttlDays = undefined,
            terminalStates = undefined,
            stateField = undefined,
            coldArchive = undefined,
            timeBudgetMs = null,
            maxScan = null,
            cursor = null,
            slimAfterDays = undefined,
            slimFields = undefined,
            slimMaxBytes = undefined,
        } = {}) {
            const owner = ownerScope();
            if (owner) {
                throw jsonrpc.FORBIDDEN('compact() is a maintenance operation and cannot be invoked by row-scoped ($owner) callers');
            }
            if (archiveDir !== null && archiveDir !== undefined) {
                if (typeof archiveDir !== 'string' || !archiveDir.trim() || archiveDir.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(archiveDir)) {
                    throw jsonrpc.INVALID_PARAM('Invalid archiveDir: path traversal ("..") and null bytes are forbidden');
                }
            }
            const retCfg = retention || {};
            const rawTtlDays = (ttlDays !== undefined && ttlDays !== null) ? ttlDays : (retCfg.ttlDays !== undefined && retCfg.ttlDays !== null ? retCfg.ttlDays : 30);
            const effectiveTtlDays = parseStrictNumber(rawTtlDays, 'retention ttlDays', { allowZero: true });
            const effectiveStates = new Set(
                Array.isArray(terminalStates)
                    ? terminalStates
                    : (Array.isArray(retCfg.terminalStates)
                        ? retCfg.terminalStates
                        : ['DONE', 'EXPIRED', 'CANCELLED', 'COMPLETED', 'FAILED', 'DELETED'])
            );
            const effectiveStateField = stateField || retCfg.stateField || 'status';
            const shouldColdArchive = (coldArchive !== undefined && coldArchive !== null) ? Boolean(coldArchive) : (retCfg.coldArchive !== false);

            let effectiveTimeBudgetMs = null;
            if (timeBudgetMs !== null && timeBudgetMs !== undefined) {
                effectiveTimeBudgetMs = parseStrictNumber(timeBudgetMs, 'compact timeBudgetMs', { allowZero: false });
            }
            let effectiveMaxScan = null;
            if (maxScan !== null && maxScan !== undefined) {
                effectiveMaxScan = parseStrictNumber(maxScan, 'compact maxScan', { allowZero: false, integer: true });
            }
            const rawBatchSize = (batchSize !== undefined && batchSize !== null) ? batchSize : 500;
            const step = Math.min(
                parseStrictNumber(rawBatchSize, 'compact batchSize', { allowZero: false, integer: true }),
                MAX_COMPACT_BATCH_SIZE
            );

            const rawSlimAfter = (slimAfterDays !== undefined && slimAfterDays !== null) ? slimAfterDays : retCfg.slimAfterDays;
            let effectiveSlimAfterDays = null;
            if (rawSlimAfter !== undefined && rawSlimAfter !== null) {
                effectiveSlimAfterDays = parseStrictNumber(rawSlimAfter, 'retention slimAfterDays', { allowZero: true });
            }
            const rawSlimMaxBytes = (slimMaxBytes !== undefined && slimMaxBytes !== null)
                ? slimMaxBytes
                : (retCfg.slimMaxBytes !== undefined && retCfg.slimMaxBytes !== null ? retCfg.slimMaxBytes : DEFAULT_SLIM_MAX_BYTES);
            const effectiveSlimMaxBytes = parseStrictNumber(rawSlimMaxBytes, 'retention slimMaxBytes', { allowZero: true, integer: true });
            const rawSlimFields = Array.isArray(slimFields)
                ? slimFields
                : (Array.isArray(retCfg.slimFields) ? retCfg.slimFields : []);
            const slimProtected = new Set(['id', 'status', 'createdAt', 'updatedAt', effectiveStateField, ...staticProtectedFields]);
            const effectiveSlimFields = rawSlimFields.filter((f) => (
                typeof f === 'string' &&
                f.trim() !== '' &&
                !f.includes('.') &&
                !FORBIDDEN_PATH_SEGS.has(f) &&
                !slimProtected.has(f)
            ));
            const slimEnabled = effectiveSlimAfterDays !== null && effectiveSlimFields.length > 0;

            const indexKey = getIndexKey();
            const cursorIndexKey = getCursorIndexKey();
            const runStartedAt = clock.now();
            const now = runStartedAt;
            const cutoffMs = now - effectiveTtlDays * 86400 * 1000;
            const slimCutoffMs = slimEnabled ? (now - effectiveSlimAfterDays * 86400 * 1000) : null;
            const d = new Date(now);
            const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
            const baseLogDir = archiveDir || process.env.LOG_DIR || path.join(process.cwd(), 'logs');
            const coldDir = path.join(baseLogDir, 'archive');
            const archiveFilePath = shouldColdArchive
                ? path.join(coldDir, `${serviceName.toLowerCase()}-${entityName.toLowerCase()}-${ym}.jsonl`)
                : null;

            let scanned = 0;
            let archived = 0;
            let slimmed = 0;
            let skippedActive = 0;
            let wroteArchive = false;

            const findSlimCandidates = (row) => {
                const hits = [];
                for (const field of effectiveSlimFields) {
                    if (!Object.prototype.hasOwnProperty.call(row, field)) continue;
                    const val = row[field];
                    if (val === null || val === undefined) continue;
                    if (isPlainObject(val) && val._compacted === true) continue;
                    const serialized = JSON.stringify(val);
                    if (serialized === undefined) continue;
                    const byteLen = Buffer.byteLength(serialized, 'utf8');
                    if (byteLen > effectiveSlimMaxBytes) {
                        hits.push({ field, originalBytes: byteLen });
                    }
                }
                return hits;
            };

            const appendArchiveLines = (entries) => {
                if (!shouldColdArchive || !archiveFilePath || entries.length === 0) return;
                fs.mkdirSync(coldDir, { recursive: true });
                const lines = entries.map(({ row, action }) => JSON.stringify({
                    archivedAt: now,
                    service: serviceName,
                    entity: entityName,
                    ...(action ? { action } : {}),
                    record: sanitize(row),
                })).join('\n') + '\n';
                const fd = fs.openSync(archiveFilePath, 'a');
                try {
                    fs.writeFileSync(fd, lines, 'utf8');
                    fs.fsyncSync(fd);
                } finally {
                    fs.closeSync(fd);
                }
                wroteArchive = true;
            };

            const rowTimestampOrNull = (row) => {
                const upd = clock.toMsOr(row.updatedAt, null);
                if (upd !== null) return upd;
                return clock.toMsOr(row.createdAt, null);
            };

            const processSlice = async (slice) => {
                if (!slice || slice.length === 0) return;
                const validEntries = [];
                for (const id of slice) {
                    try {
                        validEntries.push({ id, key: getDataKey(id) });
                    } catch (_) {
                        try { entityLog.warn(`[entity:compact] skipping malformed id in ${indexKey}: ${String(id).slice(0, 64)}`); } catch (__) {}
                    }
                }
                if (validEntries.length === 0) return;
                const rows = await readManyData(validEntries.map((e) => e.key));
                const toEvict = [];
                const toSlim = [];

                for (let i = 0; i < validEntries.length; i++) {
                    const { id, key } = validEntries[i];
                    const row = rows[i];
                    if (!row) continue;
                    scanned++;

                    const stateVal = row[effectiveStateField];
                    const rowTs = rowTimestampOrNull(row);
                    // Fail-closed: never evict or slim a record with missing/unparseable timestamps.
                    if (!effectiveStates.has(stateVal) || rowTs === null) {
                        skippedActive++;
                        continue;
                    }
                    if (rowTs <= cutoffMs) {
                        toEvict.push({ id, key, row });
                        continue;
                    }
                    if (slimEnabled && rowTs <= slimCutoffMs) {
                        const hits = findSlimCandidates(row);
                        if (hits.length > 0) {
                            toSlim.push({ id, key, row, hits });
                            continue;
                        }
                    }
                    skippedActive++;
                }

                if (toEvict.length === 0 && toSlim.length === 0) return;

                if (dryRun) {
                    archived += toEvict.length;
                    slimmed += toSlim.length;
                    return;
                }

                // 1. Durable cold archive write + fsync BEFORE any Redis deletion for toEvict
                if (shouldColdArchive && archiveFilePath && toEvict.length > 0) {
                    appendArchiveLines(toEvict.map(({ row }) => ({ row })));
                }

                // 2. Atomic eviction of > ttlDays terminal records (data + SET + ZSET)
                if (toEvict.length > 0) {
                    if (typeof redis.multi === 'function') {
                        const multi = redis.multi();
                        for (const { id, key, row } of toEvict) {
                            multi.del(key);
                            multi.sRem(indexKey, id);
                            multi.zRem(cursorIndexKey, id);
                            if (canAtomicWal) walMulti(multi, 'compact', key, row, null);
                        }
                        await multi.exec();
                        if (!canAtomicWal) {
                            for (const { key, row } of toEvict) walFile('compact', key, row, null);
                        }
                    } else {
                        for (const { id, key, row } of toEvict) {
                            await redis.del(key);
                            await redis.sRem(indexKey, id);
                            if (typeof redis.zRem === 'function') await redis.zRem(cursorIndexKey, id);
                            walFile('compact', key, row, null);
                        }
                    }
                    archived += toEvict.length;
                }

                // 3. CAS payload slimming for slimAfterDays..ttlDays terminal records.
                // Preserves original updatedAt so final ttlDays eviction window does not drift.
                // Verifies live slimmed fields match the archived snapshot before committing so a
                // concurrent payload update can never be slimmed without first being archived.
                for (const { key, row: archivedRow, hits: initialHits } of toSlim) {
                    const expectedFields = new Set(initialHits.map((h) => h.field));
                    let archivedThisRow = false;
                    let beforeSnap = null;
                    const mutateSlim = (current) => {
                        if (!current) throw new SlimSkipSignal();
                        const curState = current[effectiveStateField];
                        const curTs = rowTimestampOrNull(current);
                        if (!effectiveStates.has(curState) || curTs === null || curTs > slimCutoffMs || curTs <= cutoffMs) {
                            throw new SlimSkipSignal();
                        }
                        const hits = findSlimCandidates(current);
                        if (hits.length === 0) throw new SlimSkipSignal();
                        // Ensure every field we are about to slim matches the exact snapshot archived
                        // (prevents silently discarding a concurrent payload mutation).
                        for (const { field } of hits) {
                            if (!expectedFields.has(field) || !canonicalDeepEqual(current[field], archivedRow[field], 0)) {
                                throw new SlimSkipSignal();
                            }
                        }
                        // Archive once right before the first valid CAS commit attempt for this record
                        if (shouldColdArchive && archiveFilePath && !archivedThisRow) {
                            appendArchiveLines([{ row: current, action: 'slim' }]);
                            archivedThisRow = true;
                        }
                        beforeSnap = current;
                        const next = { ...current };
                        for (const { field, originalBytes } of hits) {
                            next[field] = {
                                _compacted: true,
                                compactedAt: now,
                                originalBytes,
                            };
                        }
                        return next;
                    };

                    try {
                        const updater = useJson ? optimisticJsonUpdate : optimisticUpdate;
                        const updatedRow = await updater(
                            redis,
                            key,
                            mutateSlim,
                            canAtomicWal
                                ? { onMulti: (multi, { before: b, next }) => walMulti(multi, 'slim', key, b, next) }
                                : {}
                        );
                        if (updatedRow !== null) {
                            if (!canAtomicWal) walFile('slim', key, beforeSnap, updatedRow);
                            slimmed++;
                        }
                    } catch (e) {
                        if (e && e.isSlimSkip) continue;
                        throw e;
                    }
                }
            };

            const budgetedMode = (cursor !== null && cursor !== undefined) || effectiveTimeBudgetMs !== null || effectiveMaxScan !== null;
            let hasMore = false;
            let nextCursor = null;

            if (budgetedMode && typeof redis.sScan === 'function') {
                let scanCursor = (cursor === null || cursor === undefined || cursor === '') ? '0' : String(cursor);
                if (!/^\d{1,20}$/.test(scanCursor) || BigInt(scanCursor) > 18446744073709551615n) {
                    throw jsonrpc.INVALID_PARAM(`Invalid compact cursor: ${cursor}`);
                }
                const seenInRun = new Set();
                const seenCursors = new Set([scanCursor]);
                let processedIds = 0;

                while (true) {
                    const remainingBudget = effectiveMaxScan !== null ? Math.max(1, effectiveMaxScan - processedIds) : step;
                    const scanCount = Math.min(step, remainingBudget);
                    const reply = await redis.sScan(indexKey, scanCursor, { COUNT: scanCount });
                    const rawMembers = Array.isArray(reply && reply.members) ? reply.members : [];
                    const nextScanCursor = String(reply && reply.cursor !== undefined ? reply.cursor : '0');

                    const freshSlice = [];
                    for (const id of rawMembers) {
                        if (seenInRun.has(id)) continue;
                        seenInRun.add(id);
                        freshSlice.push(id);
                    }
                    processedIds += freshSlice.length;
                    await processSlice(freshSlice);

                    scanCursor = nextScanCursor;
                    if (scanCursor === '0') {
                        hasMore = false;
                        nextCursor = null;
                        break;
                    }
                    // Guard against stagnant/repeating non-zero cursors spinning indefinitely
                    if (seenCursors.has(scanCursor)) {
                        hasMore = true;
                        nextCursor = scanCursor;
                        break;
                    }
                    seenCursors.add(scanCursor);
                    const hitMaxScan = effectiveMaxScan !== null && processedIds >= effectiveMaxScan;
                    const hitTimeBudget = effectiveTimeBudgetMs !== null && (clock.now() - runStartedAt) >= effectiveTimeBudgetMs;
                    if (hitMaxScan || hitTimeBudget) {
                        hasMore = true;
                        nextCursor = scanCursor;
                        break;
                    }
                    await yieldEventLoop();
                }
            } else {
                const ids = await redis.sMembers(indexKey); // SAFE: explicit off-peak maintenance method
                if (!ids || ids.length === 0) {
                    return {
                        scanned: 0,
                        archived: 0,
                        evicted: 0,
                        slimmed: 0,
                        skippedActive: 0,
                        dryRun: !!dryRun,
                        hasMore: false,
                        nextCursor: null,
                        archiveFile: null,
                        archivedFile: null,
                    };
                }
                const orderedIds = budgetedMode ? [...ids].sort() : ids;
                let startOffset = 0;
                if (budgetedMode && cursor !== null && cursor !== undefined && cursor !== '') {
                    const cursorStr = String(cursor);
                    // Keyset cursor ("id:<lastProcessedId>") stays immune to sRem index shifting
                    // when earlier rounds evict records from the SET.
                    if (cursorStr.startsWith('id:')) {
                        const lastId = cursorStr.slice(3);
                        startOffset = orderedIds.findIndex((x) => x > lastId);
                        if (startOffset === -1) startOffset = orderedIds.length;
                    } else {
                        const parsedOffset = Number(cursorStr);
                        if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
                            throw jsonrpc.INVALID_PARAM(`Invalid compact cursor: ${cursor}`);
                        }
                        startOffset = parsedOffset;
                    }
                }
                let processedIds = 0;
                for (let start = startOffset; start < orderedIds.length; start += step) {
                    const end = effectiveMaxScan !== null
                        ? Math.min(orderedIds.length, start + step, startOffset + effectiveMaxScan)
                        : Math.min(orderedIds.length, start + step);
                    const slice = orderedIds.slice(start, end);
                    processedIds += slice.length;
                    await processSlice(slice);

                    const nextPos = end;
                    if (nextPos >= orderedIds.length) {
                        hasMore = false;
                        nextCursor = null;
                        break;
                    }
                    const hitMaxScan = effectiveMaxScan !== null && processedIds >= effectiveMaxScan;
                    const hitTimeBudget = effectiveTimeBudgetMs !== null && (clock.now() - runStartedAt) >= effectiveTimeBudgetMs;
                    if (hitMaxScan || hitTimeBudget) {
                        hasMore = true;
                        nextCursor = `id:${slice[slice.length - 1]}`;
                        break;
                    }
                    await yieldEventLoop();
                }
            }

            const archivePathOut = wroteArchive && shouldColdArchive ? archiveFilePath : null;
            return {
                scanned,
                archived,
                evicted: dryRun ? 0 : archived,
                slimmed,
                skippedActive,
                dryRun: !!dryRun,
                hasMore,
                nextCursor,
                archiveFile: archivePathOut,
                archivedFile: archivePathOut,
            };
        }
    };
};

// Export Constants and WAL context for cross-service usage
module.exports.STATUS_ACTIVE = STATUS_ACTIVE;
module.exports.STATUS_DELETED = STATUS_DELETED;
module.exports.walContext = walContext;

/**
 * Build the per-request walContext store from a Router-authenticated req.
 * @why 每个服务此前各自手写 `{ uid: req.user || null, trace: …, depth: … }`——一旦 store
 *      需要新字段（本次是行隔离的 owner），十几个副本不会跟着更新。收口成一个 helper，
 *      服务侧写 `walContext.run(requestContext(req), …)`，新字段自动到位。
 *      `owner` = Router 下发的 constraints.$owner（passport 外部会话才有）；工厂据此在
 *      数据层自动执行行隔离（见上方 ownerScope 注释）。内部/admin 会话该字段为 null。
 */
module.exports.requestContext = (req) => ({
    uid: req?.user || null,
    trace: req?.meta?.trace || null,
    depth: req?.meta?.depth ?? 0,
    owner: (req?.constraints && req.constraints.$owner) || null,
    ...(req?.meta?.fulfillmentId ? { fulfillmentId: req.meta.fulfillmentId } : {}),
    ...(req?.meta?.profileId ? { profileId: req.meta.profileId } : {}),
});

/**
 * 时刻归一，两种形态都吃。**转发自 `api/library/clock.js`，那里是正主。**
 *
 * @why 在这里再导出一次，纯粹是为了**被找到**。标准（"factory standard 是 epoch ms"）
 *      只写在本文件 `toSortableMs` 的头注里，服务作者读到它、需要自己处理混合形态时，
 *      第一反应是 `require('.../library/entity')`——而不是去猜 clock.js 也管这个。
 *      不转发的代价实测过：steward 一个仓库里手写了 **6 份**同样的 `toMs`
 *      （服务端 3 · 前端 1 · 插件 1 · 运维脚本 1），并因此在 3 个服务、2 个客户端、
 *      1 个脚本里留下 7 处静默 bug——每一处单看都是合理的 `Date.parse(a) || Date.parse(b) || 0`，
 *      作者只是不知道 a 和 b 是两种类型。
 *      （docs/feedback/time-field-shape-no-single-source.md §一、§二）
 *
 * - `toMs(v)`      严格档：解析不了就抛，用于"这里绝不该拿到坏值"的边界。
 * - `toMsOr(v, f)` 容错档：解析不了返回 f（缺省 null）。**排序键传 0**，
 *   做时间差/新鲜度判断传 `null` 再显式判空——传 0 会让"24 小时内"判成 false，
 *   那正是 steward bug #1 的形状。
 */
module.exports.toMs = clock.toMs;
module.exports.toMsOr = clock.toMsOr;
