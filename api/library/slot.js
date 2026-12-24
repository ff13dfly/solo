/**
 * Scoped Business-Key Slot Index Helper (`api/library/slot.js`)
 *
 * Thin, opt-in secondary unique-slot helper designed to sit alongside `library/entity.js`
 * without bloating Entity Factory into a mini-ORM.
 *
 * Solves the exact four pitfalls repeated when services hand-roll `slotKey`:
 *   1. Automatic `$owner` row-isolation scoping (reads `walContext`, fail-closed on multi-value writes).
 *   2. Safe key encoding (`encodeURIComponent`) so colons/special chars in business values
 *      cannot collide across tenants or slot namespaces.
 *   3. Soft-delete dangling-pointer self-healing: `entity.get({ id })` intentionally returns
 *      `status: 'DELETED'` records (for `restore()`). `slot.get()` / `slot.claim()` verify
 *      liveness and atomically clean/swap dead pointers via Lua compare-and-del / compare-and-set.
 *   4. Batch lookup (`getMany(values)`) via `mGet` + `entity.multiGet({ ids })`, eliminating
 *      raw `${SVC}:${ENTITY}:${id}` key concatenation in business logic.
 */

const { walContext } = require('./entity');
const { STATUS } = require('./constants');
const jsonrpc = require('./jsonrpc');

const SAFE_IDENT_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const UNSAFE_VAL_RE = /[\x00-\x1f\x7f]/;
const MAX_SLOT_VAL_LEN = 256;
const MAX_BATCH_VALUES = 500;

const COMPARE_AND_DEL_LUA = [
    'if redis.call("GET", KEYS[1]) == ARGV[1] then',
    '  return redis.call("DEL", KEYS[1])',
    'end',
    'return 0',
].join('\n');

const COMPARE_AND_SET_LUA = [
    'if redis.call("GET", KEYS[1]) == ARGV[1] then',
    '  redis.call("SET", KEYS[1], ARGV[2])',
    '  return 1',
    'end',
    'return 0',
].join('\n');

function validateIdent(raw, label) {
    if (typeof raw !== 'string' || !SAFE_IDENT_RE.test(raw.trim())) {
        throw jsonrpc.INVALID_PARAMS(`slot: ${label} must match ${SAFE_IDENT_RE}`);
    }
    return raw.trim().toUpperCase();
}

function normalizeSlotValue(value, normalizer) {
    if (value === undefined || value === null) {
        throw jsonrpc.INVALID_PARAMS('slot: value is required');
    }
    const raw = typeof normalizer === 'function' ? normalizer(value) : String(value).trim();
    if (typeof raw !== 'string' || !raw || raw.length > MAX_SLOT_VAL_LEN || UNSAFE_VAL_RE.test(raw)) {
        throw jsonrpc.INVALID_PARAMS('slot: value must be a valid non-empty string without control characters');
    }
    return raw;
}

function normalizeId(id) {
    if (typeof id !== 'string' || !id.trim() || /[\s*?\x00-\x1f\x7f]/.test(id.trim()) || id.trim().length > 128) {
        throw jsonrpc.INVALID_PARAMS('slot: id must be a valid non-empty string');
    }
    return id.trim();
}

function ownersEqual(a, b) {
    if (!a && !b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (a.field !== b.field) return false;
    if (Array.isArray(a.values) || Array.isArray(b.values)) {
        if (!Array.isArray(a.values) || !Array.isArray(b.values)) return false;
        const sa = a.values.slice().map(String).sort();
        const sb = b.values.slice().map(String).sort();
        return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
    }
    return a.value === b.value;
}

function getWalOwner() {
    const store = walContext && typeof walContext.getStore === 'function' ? walContext.getStore() : null;
    return (store && store.owner) || null;
}

function resolveOwnerScope(ownable, explicitOwner) {
    const walOwner = getWalOwner();
    if (!ownable) return null;
    if (explicitOwner !== undefined) {
        if (walOwner && !ownersEqual(explicitOwner, walOwner)) {
            throw jsonrpc.FORBIDDEN('slot: explicit owner override does not match active $owner context');
        }
        return explicitOwner || null;
    }
    return walOwner;
}

function buildOwnerSegment(owner, { ownerValue, forWrite = false } = {}) {
    if (!owner || typeof owner !== 'object' || !owner.field) return '';
    const field = encodeURIComponent(String(owner.field));

    if (Array.isArray(owner.values)) {
        const clean = owner.values.filter((v) => v !== undefined && v !== null && v !== '');
        if (clean.length === 0) {
            throw jsonrpc.FORBIDDEN('slot: invalid $owner.values row-isolation constraint (empty set)');
        }
        if (ownerValue !== undefined && ownerValue !== null && ownerValue !== '') {
            if (!clean.includes(ownerValue)) {
                throw jsonrpc.FORBIDDEN(`slot: ownerValue "${ownerValue}" is outside caller's permitted $owner scope`);
            }
            return `OWNER:${field}=${encodeURIComponent(String(ownerValue))}:`;
        }
        if (clean.length === 1) {
            return `OWNER:${field}=${encodeURIComponent(String(clean[0]))}:`;
        }
        if (forWrite) {
            throw jsonrpc.INVALID_PARAMS(`slot: explicit ownerValue is required when caller has multiple $owner.values for "${owner.field}"`);
        }
        return null; // Caller must iterate candidate owner segments on read
    }

    if (owner.value === undefined || owner.value === null || owner.value === '') {
        throw jsonrpc.FORBIDDEN('slot: invalid $owner row-isolation constraint');
    }
    if (ownerValue !== undefined && ownerValue !== null && ownerValue !== '' && ownerValue !== owner.value) {
        throw jsonrpc.FORBIDDEN(`slot: ownerValue "${ownerValue}" does not match caller's $owner scope`);
    }
    return `OWNER:${field}=${encodeURIComponent(String(owner.value))}:`;
}

function candidateOwnerSegments(owner, opts = {}) {
    if (!owner || typeof owner !== 'object' || !owner.field) return [''];
    const single = buildOwnerSegment(owner, { ownerValue: opts.ownerValue, forWrite: false });
    if (single !== null) return [single];
    const field = encodeURIComponent(String(owner.field));
    const clean = owner.values.filter((v) => v !== undefined && v !== null && v !== '');
    return clean.map((v) => `OWNER:${field}=${encodeURIComponent(String(v))}:`);
}

async function compareAndDel(redis, key, expectedId) {
    if (typeof redis.eval === 'function') {
        const res = await redis.eval(COMPARE_AND_DEL_LUA, {
            keys: [key],
            arguments: [expectedId],
        });
        return Number(res) === 1;
    }
    const cur = await redis.get(key);
    if (cur !== expectedId) return false;
    const deleted = await redis.del(key);
    return Number(deleted) > 0;
}

async function compareAndSet(redis, key, expectedOldId, newId) {
    if (typeof redis.eval === 'function') {
        const res = await redis.eval(COMPARE_AND_SET_LUA, {
            keys: [key],
            arguments: [expectedOldId, newId],
        });
        return Number(res) === 1;
    }
    const cur = await redis.get(key);
    if (cur !== expectedOldId) return false;
    await redis.set(key, newId);
    return true;
}

/**
 * Create a scoped unique business-key slot index backed by Redis.
 *
 * @param {object} redis - Redis client
 * @param {object} options
 * @param {string} options.serviceName - Service name (e.g. 'content')
 * @param {string} options.entityName  - Entity name (e.g. 'material')
 * @param {string} options.slotName    - Natural key slot name (e.g. 'sku', 'erpShopId')
 * @param {object} [options.entity]    - Optional entity factory instance for liveness check & multiGet
 * @param {boolean} [options.ownable=true] - Automatically scope keys by walContext `$owner`
 * @param {Function} [options.normalize]   - Optional value normalizer (e.g. (v) => String(v).trim().toUpperCase())
 */
function createSlotIndex(redis, {
    serviceName,
    entityName,
    slotName,
    entity = null,
    ownable = true,
    normalize = null,
} = {}) {
    if (!redis || typeof redis.get !== 'function' || typeof redis.set !== 'function') {
        throw new Error('slot: valid Redis client is required');
    }
    const SVC = validateIdent(serviceName, 'serviceName');
    const ENT = validateIdent(entityName, 'entityName');
    const SLOT = validateIdent(slotName, 'slotName');
    const basePrefix = `${SVC}:${ENT}:SLOT:${SLOT}:`;

    function buildKey(ownerSeg, cleanVal) {
        return `${basePrefix}${ownerSeg}${encodeURIComponent(cleanVal)}`;
    }

    function canTrustEntityAbsence() {
        // When `ownable: false` (global unique slot) while a `$owner`-scoped walContext is active,
        // `entity.get` / `entity.multiGet` returning NOT_FOUND (-32002) cannot distinguish a truly
        // deleted record from a live record owned by another tenant — refuse destructive auto-heal.
        if (!entity) return false;
        const walOwner = getWalOwner();
        if (!ownable && walOwner) return false;
        return true;
    }

    async function loadActiveRecord(id) {
        if (!entity || typeof entity.get !== 'function') {
            return { alive: true, canHeal: false, record: null };
        }
        try {
            const rec = await entity.get({ id });
            if (!rec || rec.status === STATUS.DELETED) {
                return { alive: false, canHeal: true, record: null };
            }
            return { alive: true, canHeal: false, record: rec };
        } catch (err) {
            // Strictly match entity NOT_FOUND (-32002); never swallow Redis/script errors.
            if (err && err.code === -32002) {
                return { alive: false, canHeal: canTrustEntityAbsence(), record: null };
            }
            throw err;
        }
    }

    async function claimNormalized(cleanVal, cleanId, opts = {}) {
        const owner = resolveOwnerScope(ownable, opts.owner);
        const seg = buildOwnerSegment(owner, { ownerValue: opts.ownerValue, forWrite: true });
        const k = buildKey(seg, cleanVal);

        const ok = await redis.set(k, cleanId, { NX: true });
        if (ok === 'OK' || ok === true) {
            return { claimed: true, id: cleanId };
        }

        const holderId = await redis.get(k);
        if (!holderId) {
            const retry = await redis.set(k, cleanId, { NX: true });
            if (retry === 'OK' || retry === true) {
                return { claimed: true, id: cleanId };
            }
            const nextHolder = await redis.get(k);
            return { claimed: false, holderId: nextHolder || null };
        }
        if (holderId === cleanId) {
            return { claimed: true, id: cleanId };
        }

        // Self-heal dangling / soft-deleted holder atomically ONLY when absence/deletion is provable
        if (entity) {
            const { alive, canHeal } = await loadActiveRecord(holderId);
            if (!alive && canHeal) {
                const swapped = await compareAndSet(redis, k, holderId, cleanId);
                if (swapped) {
                    return { claimed: true, id: cleanId };
                }
                const latestHolder = await redis.get(k);
                if (latestHolder === cleanId) return { claimed: true, id: cleanId };
                return { claimed: false, holderId: latestHolder || null };
            }
        }

        return { claimed: false, holderId };
    }

    async function releaseNormalized(cleanVal, cleanId, opts = {}) {
        const owner = resolveOwnerScope(ownable, opts.owner);
        const seg = buildOwnerSegment(owner, { ownerValue: opts.ownerValue, forWrite: true });
        return compareAndDel(redis, buildKey(seg, cleanVal), cleanId);
    }

    return {
        keyFor(value, opts = {}) {
            const cleanVal = normalizeSlotValue(value, normalize);
            const owner = resolveOwnerScope(ownable, opts.owner);
            const seg = buildOwnerSegment(owner, { ownerValue: opts.ownerValue, forWrite: true });
            return buildKey(seg, cleanVal);
        },

        async getId(value, opts = {}) {
            const cleanVal = normalizeSlotValue(value, normalize);
            const owner = resolveOwnerScope(ownable, opts.owner);
            const segs = candidateOwnerSegments(owner, opts);
            for (const seg of segs) {
                const id = await redis.get(buildKey(seg, cleanVal));
                if (id) return id;
            }
            return null;
        },

        /**
         * Resolve slot value to active entity record.
         * Automatically heals provably dangling / soft-deleted pointers via Lua compare-and-del.
         */
        async get(value, opts = {}) {
            const cleanVal = normalizeSlotValue(value, normalize);
            const owner = resolveOwnerScope(ownable, opts.owner);
            const segs = candidateOwnerSegments(owner, opts);

            for (const seg of segs) {
                const k = buildKey(seg, cleanVal);
                const id = await redis.get(k);
                if (!id) continue;
                const { alive, canHeal, record } = await loadActiveRecord(id);
                if (!alive) {
                    if (canHeal) {
                        await compareAndDel(redis, k, id).catch(() => {});
                    }
                    continue;
                }
                return entity ? record : id;
            }
            return null;
        },

        /**
         * Batch resolve multiple slot values in O(1) Redis round trips (`mGet` + `entity.multiGet`).
         * Uses null-prototype `byValue` map, preserves all non-DELETED entity statuses, and heals
         * provably stale slots without touching cross-tenant live slots.
         */
        async getMany(values, opts = {}) {
            if (!Array.isArray(values)) {
                throw jsonrpc.INVALID_PARAMS('slot: values must be an array');
            }
            if (values.length === 0) {
                return { items: [], byValue: Object.create(null) };
            }
            if (values.length > MAX_BATCH_VALUES) {
                throw jsonrpc.INVALID_PARAMS(`slot: values length must not exceed ${MAX_BATCH_VALUES}`);
            }

            const cleanValues = [];
            const seenVal = new Set();
            for (const v of values) {
                const clean = normalizeSlotValue(v, normalize);
                if (!seenVal.has(clean)) {
                    seenVal.add(clean);
                    cleanValues.push(clean);
                }
            }

            const owner = resolveOwnerScope(ownable, opts.owner);
            const segs = candidateOwnerSegments(owner, opts);

            const keyRefs = [];
            for (const val of cleanValues) {
                for (const seg of segs) {
                    keyRefs.push({ val, key: buildKey(seg, val) });
                }
            }

            const rawIds = typeof redis.mGet === 'function'
                ? await redis.mGet(keyRefs.map((r) => r.key))
                : await Promise.all(keyRefs.map((r) => redis.get(r.key)));

            const valToCandidates = new Map();
            const uniqueIds = [];
            const seenIds = new Set();
            keyRefs.forEach((ref, idx) => {
                const id = rawIds[idx];
                if (!id) return;
                let list = valToCandidates.get(ref.val);
                if (!list) {
                    list = [];
                    valToCandidates.set(ref.val, list);
                }
                list.push({ id, key: ref.key });
                if (!seenIds.has(id)) {
                    seenIds.add(id);
                    uniqueIds.push(id);
                }
            });

            if (uniqueIds.length === 0) {
                return { items: [], byValue: Object.create(null) };
            }

            if (!entity || typeof entity.multiGet !== 'function') {
                const byValue = Object.create(null);
                for (const [val, list] of valToCandidates.entries()) {
                    byValue[val] = list[0].id;
                }
                return { items: uniqueIds, byValue };
            }

            // Pass status:null + includeDeleted:true so non-ACTIVE live records (PENDING/PAUSED/etc.)
            // are preserved and we can explicitly distinguish DELETED vs missing/cross-owner.
            const { items: fetchedItems } = await entity.multiGet({
                ids: uniqueIds,
                status: null,
                includeDeleted: true,
            });
            const byId = new Map();
            for (const item of fetchedItems) {
                if (item && item.id) byId.set(item.id, item);
            }

            const canHealMissing = canTrustEntityAbsence();
            const byValue = Object.create(null);
            const orderedItems = [];
            const emittedIds = new Set();
            const staleCleanups = [];

            for (const val of cleanValues) {
                const candidates = valToCandidates.get(val);
                if (!candidates || candidates.length === 0) continue;
                for (const entry of candidates) {
                    const rec = byId.get(entry.id);
                    if (rec && rec.status === STATUS.DELETED) {
                        staleCleanups.push(compareAndDel(redis, entry.key, entry.id).catch(() => {}));
                        continue;
                    }
                    if (!rec) {
                        if (canHealMissing) {
                            staleCleanups.push(compareAndDel(redis, entry.key, entry.id).catch(() => {}));
                        }
                        continue;
                    }
                    byValue[val] = rec;
                    if (!emittedIds.has(rec.id)) {
                        emittedIds.add(rec.id);
                        orderedItems.push(rec);
                    }
                    break;
                }
            }

            if (staleCleanups.length > 0) {
                await Promise.all(staleCleanups);
            }

            return { items: orderedItems, byValue };
        },

        /**
         * Atomically claim a unique slot for `id`.
         * If the slot points to a provably missing or soft-deleted entity, atomically swaps
         * the stale pointer via Lua compare-and-set.
         */
        async claim(value, id, opts = {}) {
            const cleanVal = normalizeSlotValue(value, normalize);
            const cleanId = normalizeId(id);
            return claimNormalized(cleanVal, cleanId, opts);
        },

        /**
         * Unconditionally bind slot value to `id` (for explicit upsert semantics).
         */
        async set(value, id, opts = {}) {
            const cleanVal = normalizeSlotValue(value, normalize);
            const cleanId = normalizeId(id);
            const owner = resolveOwnerScope(ownable, opts.owner);
            const seg = buildOwnerSegment(owner, { ownerValue: opts.ownerValue, forWrite: true });
            const k = buildKey(seg, cleanVal);
            await redis.set(k, cleanId);
            return { key: k, id: cleanId };
        },

        /**
         * Release a slot ONLY if it currently points to `expectedId`.
         */
        async release(value, expectedId, opts = {}) {
            const cleanVal = normalizeSlotValue(value, normalize);
            const cleanId = normalizeId(expectedId);
            return releaseNormalized(cleanVal, cleanId, opts);
        },

        /**
         * Move a unique slot from `oldValue` to `newValue` for `id`.
         * Normalizes each value once; claims `newValue` first and releases `oldValue` afterward.
         */
        async rebind(oldValue, newValue, id, opts = {}) {
            const cleanOld = normalizeSlotValue(oldValue, normalize);
            const cleanNew = normalizeSlotValue(newValue, normalize);
            const cleanId = normalizeId(id);
            if (cleanOld === cleanNew) {
                const res = await claimNormalized(cleanNew, cleanId, opts);
                return res.claimed ? { ok: true, id: cleanId } : { ok: false, holderId: res.holderId };
            }
            const claimed = await claimNormalized(cleanNew, cleanId, opts);
            if (!claimed.claimed) {
                return { ok: false, holderId: claimed.holderId };
            }
            try {
                await releaseNormalized(cleanOld, cleanId, opts);
                return { ok: true, id: cleanId };
            } catch (err) {
                return { ok: true, id: cleanId, oldSlotReleased: false, releaseError: err.message };
            }
        },
    };
}

module.exports = {
    createSlotIndex,
    COMPARE_AND_DEL_LUA,
    COMPARE_AND_SET_LUA,
};
