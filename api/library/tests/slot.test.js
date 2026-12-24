/**
 * Hermetic unit tests for `api/library/slot.js` (scoped business-key slot index helper).
 */

const { walContext } = require('../entity');
const { createSlotIndex, COMPARE_AND_DEL_LUA, COMPARE_AND_SET_LUA } = require('../slot');

function makeFakeRedis() {
    const store = new Map();
    return {
        _store: store,
        async get(k) { return store.has(k) ? store.get(k) : null; },
        async mGet(keys) { return keys.map((k) => (store.has(k) ? store.get(k) : null)); },
        async set(k, v, opts = {}) {
            if (opts.NX && store.has(k)) return null;
            store.set(k, String(v));
            return 'OK';
        },
        async del(k) { return store.delete(k) ? 1 : 0; },
        async eval(script, { keys = [], arguments: args = [] } = {}) {
            const k = keys[0];
            if (script === COMPARE_AND_DEL_LUA) {
                if (store.get(k) === args[0]) {
                    store.delete(k);
                    return 1;
                }
                return 0;
            }
            if (script === COMPARE_AND_SET_LUA) {
                if (store.get(k) === args[0]) {
                    store.set(k, args[1]);
                    return 1;
                }
                return 0;
            }
            throw new Error('Unexpected Lua script');
        },
    };
}

function makeFakeEntity(records = {}) {
    const map = new Map(Object.entries(records));
    return {
        _map: map,
        async get({ id }) {
            const owner = walContext.getStore()?.owner;
            const rec = map.get(id);
            if (!rec) {
                const err = new Error('Not found');
                err.code = -32002;
                throw err;
            }
            if (owner && owner.field) {
                const vals = Array.isArray(owner.values) ? owner.values : [owner.value];
                if (!vals.includes(rec[owner.field])) {
                    const err = new Error('Not found');
                    err.code = -32002;
                    throw err;
                }
            }
            return rec;
        },
        async multiGet({ ids, status = 'ACTIVE', includeDeleted = false }) {
            const owner = walContext.getStore()?.owner;
            const items = [];
            for (const id of ids) {
                const rec = map.get(id);
                if (!rec) continue;
                if (!includeDeleted && status && rec.status !== status) continue;
                if (owner && owner.field) {
                    const vals = Array.isArray(owner.values) ? owner.values : [owner.value];
                    if (!vals.includes(rec[owner.field])) continue;
                }
                items.push(rec);
            }
            return { items, total: items.length, truncated: false };
        },
    };
}

describe('library/slot.js', () => {
    test('claim, get, release, rebind, and soft-delete dangling self-healing', async () => {
        const redis = makeFakeRedis();
        const entity = makeFakeEntity({
            id1: { id: 'id1', skuCode: 'C4744A', status: 'ACTIVE' },
            id2: { id: 'id2', skuCode: 'C4744A', status: 'ACTIVE' },
        });

        const skuSlot = createSlotIndex(redis, {
            serviceName: 'content',
            entityName: 'material',
            slotName: 'sku',
            entity,
            normalize: (v) => String(v).trim().toUpperCase(),
        });

        // Claim succeeds for id1
        expect(await skuSlot.claim('c4744a', 'id1')).toEqual({ claimed: true, id: 'id1' });
        // Idempotent self-claim
        expect(await skuSlot.claim('C4744A', 'id1')).toEqual({ claimed: true, id: 'id1' });
        // Competing claim blocked while id1 is ACTIVE
        expect(await skuSlot.claim('C4744A', 'id2')).toEqual({ claimed: false, holderId: 'id1' });
        expect(await skuSlot.get('c4744a')).toEqual({ id: 'id1', skuCode: 'C4744A', status: 'ACTIVE' });

        // Soft-delete id1 -> get() returns null and atomically cleans up stale slot
        entity._map.set('id1', { id: 'id1', skuCode: 'C4744A', status: 'DELETED' });
        expect(await skuSlot.get('C4744A')).toBeNull();
        expect(await skuSlot.getId('C4744A')).toBeNull();

        // Now simulate stale slot still pointing to DELETED id1 when id2 claims -> atomic swap!
        await skuSlot.set('C4744A', 'id1');
        expect(await skuSlot.claim('C4744A', 'id2')).toEqual({ claimed: true, id: 'id2' });
        expect(await skuSlot.get('C4744A')).toEqual({ id: 'id2', skuCode: 'C4744A', status: 'ACTIVE' });

        // Wrong expectedId cannot release id2's slot
        expect(await skuSlot.release('C4744A', 'id1')).toBe(false);
        expect(await skuSlot.getId('C4744A')).toBe('id2');

        // Rebind moves id2 from C4744A -> C4744B
        expect(await skuSlot.rebind('C4744A', 'C4744B', 'id2')).toEqual({ ok: true, id: 'id2' });
        expect(await skuSlot.getId('C4744A')).toBeNull();
        expect(await skuSlot.getId('C4744B')).toBe('id2');
    });

    test('$owner scoping isolates tenants, blocks cross-tenant writes, and encodes colons safely', async () => {
        const redis = makeFakeRedis();
        const entity = makeFakeEntity({
            recA: { id: 'recA', tenantId: 't1', status: 'ACTIVE' },
            recB: { id: 'recB', tenantId: 't2', status: 'ACTIVE' },
        });
        const slot = createSlotIndex(redis, {
            serviceName: 'content',
            entityName: 'shop',
            slotName: 'erp_shop',
            entity,
        });

        await walContext.run({ owner: { field: 'tenantId', value: 't1' } }, async () => {
            expect(await slot.claim('SHOP:001', 'recA')).toEqual({ claimed: true, id: 'recA' });
            expect(slot.keyFor('SHOP:001')).toContain('SHOP%3A001');
            // Explicit mismatched ownerValue rejected
            await expect(slot.claim('SHOP:002', 'recA', { ownerValue: 't2' }))
                .rejects.toMatchObject({ code: -32005 });
        });

        // Different tenant can claim the exact same natural key without collision
        await walContext.run({ owner: { field: 'tenantId', value: 't2' } }, async () => {
            expect(await slot.get('SHOP:001')).toBeNull();
            expect(await slot.claim('SHOP:001', 'recB')).toEqual({ claimed: true, id: 'recB' });
            expect(await slot.get('SHOP:001')).toEqual({ id: 'recB', tenantId: 't2', status: 'ACTIVE' });
        });

        // Multi-value $owner.values requires explicit ownerValue on write (fail-closed)
        await walContext.run({ owner: { field: 'tenantId', values: ['t1', 't2'] } }, async () => {
            await expect(slot.claim('SHOP:003', 'recA')).rejects.toMatchObject({ code: -32602 });
            expect(await slot.claim('SHOP:003', 'recA', { ownerValue: 't1' })).toEqual({ claimed: true, id: 'recA' });
            // Read finds across permitted values
            expect(await slot.get('SHOP:003')).toEqual({ id: 'recA', tenantId: 't1', status: 'ACTIVE' });
        });
    });

    test('getMany batches slot resolution via mGet + entity.multiGet and heals stale slots', async () => {
        const redis = makeFakeRedis();
        const entity = makeFakeEntity({
            r1: { id: 'r1', status: 'ACTIVE' },
            r2: { id: 'r2', status: 'DELETED' },
            r3: { id: 'r3', status: 'ACTIVE' },
        });
        const slot = createSlotIndex(redis, {
            serviceName: 'content',
            entityName: 'template',
            slotName: 'code',
            entity,
        });

        await slot.set('T1', 'r1');
        await slot.set('T2', 'r2'); // deleted
        await slot.set('T3', 'r3');

        const { items, byValue } = await slot.getMany(['T1', 'T2', 'T3', 'MISSING', 'T1']);
        expect(items.map((x) => x.id)).toEqual(['r1', 'r3']);
        expect(Object.keys(byValue).sort()).toEqual(['T1', 'T3']);
        // Stale slot T2 was healed
        expect(await slot.getId('T2')).toBeNull();
    });
});
