/**
 * Entity Factory Declarative Equality Secondary Indexes (`indexFields` + `list({ where })` + `migrateFieldIndexes`)
 * — Hermetic Unit Tests with mGet instrumentation proving O(log N + limit) bounded reads.
 */
process.env.CLOCK_TEST_MODE = 'true';

const clock = require('../clock');
const createEntity = require('../entity');
const { walContext } = require('../entity');

function createInstrumentedRedis() {
    const store = new Map();
    const sets = new Map();
    const zsets = new Map();
    const counters = new Map();
    const stats = { mGetCalls: 0, mGetKeys: 0, sMembersCalls: 0, zRangeCalls: 0 };

    function getSortedEntries(key, rev = false) {
        const m = zsets.get(key);
        if (!m || m.size === 0) return [];
        const arr = Array.from(m.entries());
        arr.sort((a, b) => {
            if (a[1] !== b[1]) return rev ? (b[1] - a[1]) : (a[1] - b[1]);
            return rev ? (b[0].localeCompare(a[0])) : (a[0].localeCompare(b[0]));
        });
        return arr;
    }

    const client = {
        stats,
        resetStats() {
            stats.mGetCalls = 0;
            stats.mGetKeys = 0;
            stats.sMembersCalls = 0;
            stats.zRangeCalls = 0;
        },
        _raw: { store, sets, zsets },
        async set(key, val, opts) {
            if (opts && opts.NX && store.has(key)) return null;
            store.set(key, String(val));
            return 'OK';
        },
        async get(key) { return store.has(key) ? store.get(key) : null; },
        // Minimal Lua shim for library/lock.js (owner-checked release / extend) so migrateFieldIndexes()
        // runs through the REAL withLock() branch — the v1.4.9 arg-order bug hid behind an eval-less mock.
        evalCalls: [],
        async eval(script, { keys = [], arguments: args = [] } = {}) {
            client.evalCalls.push(script);
            const k = keys[0];
            if (!store.has(k) || store.get(k) !== String(args[0])) return 0;
            if (/PEXPIRE/.test(script)) return 1;
            if (/DEL/.test(script)) { store.delete(k); return 1; }
            throw new Error('Unexpected Lua script');
        },
        async exists(key) { return store.has(key) ? 1 : 0; },
        async del(key) {
            store.delete(key);
            sets.delete(key);
            zsets.delete(key);
            return 1;
        },
        async mGet(keys) {
            stats.mGetCalls += 1;
            stats.mGetKeys += keys.length;
            return keys.map((k) => (store.has(k) ? store.get(k) : null));
        },
        async sAdd(key, val) {
            if (!sets.has(key)) sets.set(key, new Set());
            const s = sets.get(key);
            if (Array.isArray(val)) val.forEach((v) => s.add(v));
            else s.add(val);
            return 1;
        },
        async sRem(key, val) {
            const s = sets.get(key);
            if (!s) return 0;
            if (Array.isArray(val)) val.forEach((v) => s.delete(v));
            else s.delete(val);
            return 1;
        },
        async sMembers(key) {
            stats.sMembersCalls += 1;
            return sets.has(key) ? Array.from(sets.get(key)) : [];
        },
        async sCard(key) { return sets.has(key) ? sets.get(key).size : 0; },
        async incr(key) {
            const v = (counters.get(key) || 0) + 1;
            counters.set(key, v);
            return v;
        },
        async incrBy(key, n) {
            const v = (counters.get(key) || 0) + n;
            counters.set(key, v);
            return v;
        },
        async zAdd(key, entry) {
            if (!zsets.has(key)) zsets.set(key, new Map());
            const z = zsets.get(key);
            const items = Array.isArray(entry) ? entry : [entry];
            for (const item of items) {
                z.set(String(item.value), Number(item.score));
            }
            return items.length;
        },
        async zRem(key, val) {
            const z = zsets.get(key);
            if (!z) return 0;
            const items = Array.isArray(val) ? val : [val];
            let removed = 0;
            for (const v of items) {
                if (z.delete(String(v))) removed += 1;
            }
            return removed;
        },
        async zCard(key) { return zsets.has(key) ? zsets.get(key).size : 0; },
        async zScore(key, val) {
            const z = zsets.get(key);
            if (!z || !z.has(String(val))) return null;
            return z.get(String(val));
        },
        async zRange(key, start, stop, opts = {}) {
            stats.zRangeCalls += 1;
            const rev = Boolean(opts && opts.REV);
            const entries = getSortedEntries(key, rev);
            if (opts && opts.BY === 'SCORE') {
                const maxBound = start === '+inf' ? Infinity : Number(String(start).replace('(', ''));
                const exclusiveMax = String(start).startsWith('(');
                const filtered = entries.filter(([, sc]) => (exclusiveMax ? sc < maxBound : sc <= maxBound));
                const lim = (opts.LIMIT && opts.LIMIT.count) || filtered.length;
                return filtered.slice(0, lim).map((e) => e[0]);
            }
            const len = entries.length;
            let s = Number(start);
            let e = Number(stop);
            if (s < 0) s = Math.max(0, len + s);
            if (e < 0) e = len + e;
            if (s >= len || e < s) return [];
            return entries.slice(s, e + 1).map((x) => x[0]);
        },
        multi() {
            const ops = [];
            const pipe = {
                set(k, v) { ops.push(() => client.set(k, v)); return pipe; },
                del(k) { ops.push(() => client.del(k)); return pipe; },
                exists(k) { ops.push(() => client.exists(k)); return pipe; },
                sAdd(k, v) { ops.push(() => client.sAdd(k, v)); return pipe; },
                sRem(k, v) { ops.push(() => client.sRem(k, v)); return pipe; },
                zAdd(k, entry) { ops.push(() => client.zAdd(k, entry)); return pipe; },
                zRem(k, v) { ops.push(() => client.zRem(k, v)); return pipe; },
                async exec() {
                    const out = [];
                    for (const fn of ops) out.push(await fn());
                    return out;
                },
            };
            return pipe;
        },
    };
    return client;
}

let redis;

beforeEach(() => {
    clock.freeze(1700000000000);
    redis = createInstrumentedRedis();
});

afterEach(() => {
    clock.reset();
});

describe('createEntity indexFields validation', () => {
    test('rejects invalid indexFields (>8, sensitiveFields, __proto__, colon)', () => {
        expect(() => createEntity(redis, { serviceName: 'fin', entityName: 'issued', indexFields: 'companyId' })).toThrow(/array/);
        expect(() => createEntity(redis, { serviceName: 'fin', entityName: 'issued', indexFields: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] })).toThrow(/at most 8/);
        expect(() => createEntity(redis, { serviceName: 'fin', entityName: 'issued', sensitiveFields: ['secret'], indexFields: ['secret'] })).toThrow(/Sensitive/);
        expect(() => createEntity(redis, { serviceName: 'fin', entityName: 'issued', indexFields: ['__proto__'] })).toThrow(/Invalid indexField/);
        expect(() => createEntity(redis, { serviceName: 'fin', entityName: 'issued', indexFields: ['bad:key'] })).toThrow(/Invalid indexField/);
    });
});

describe('entity.list({ where }) secondary index fast path & write-path sync', () => {
    test('single & multi-field where intersection reads only matching keys (no full table scan)', async () => {
        const issued = createEntity(redis, {
            serviceName: 'company',
            entityName: 'issued',
            idLength: 8,
            indexFields: ['companyId', 'redState', 'status', 'meta.storeId'],
        });

        const rows = [];
        for (let i = 0; i < 60; i++) {
            rows.push({
                companyId: i % 3 === 0 ? 'CO_A' : 'CO_B',
                redState: i < 5 ? 'approved_red' : 'normal',
                meta: { storeId: i % 2 === 0 ? 'S_EVEN' : 'S_ODD' },
                createdAt: 1700000000000 + i * 1000,
            });
        }
        await issued.createMany(rows);

        // Single field query with `status` indexed → direct O(log N + limit) slice: mGet touches ONLY limit (4) keys!
        redis.resetStats();
        const page = await issued.list({ where: { companyId: 'CO_A' }, limit: 4, offset: 0 });
        expect(page.total).toBe(20);
        expect(page.items).toHaveLength(4);
        expect(page.truncated).toBe(true);
        expect(redis.stats.mGetKeys).toBe(4);
        expect(page.items[0].createdAt).toBeGreaterThan(page.items[1].createdAt);

        // Multi-field intersection including dot-path: redState='approved_red' (5 rows) ∩ companyId='CO_A' (i=0,3) ∩ meta.storeId='S_EVEN' (i=0)
        redis.resetStats();
        const narrow = await issued.list({
            where: { companyId: 'CO_A', redState: 'approved_red', 'meta.storeId': 'S_EVEN' },
            limit: 20,
        });
        expect(narrow.total).toBe(1);
        expect(narrow.items).toHaveLength(1);
        expect(narrow.items[0].createdAt).toBe(1700000000000);
        expect(redis.stats.mGetKeys).toBe(1);

        // Empty bucket short-circuits with 0 mGet calls!
        redis.resetStats();
        const none = await issued.list({ where: { companyId: 'NO_SUCH_CO' } });
        expect(none).toEqual({ items: [], total: 0, truncated: false });
        expect(redis.stats.mGetCalls).toBe(0);
    });

    test('update, soft-delete, restore, deleteMany, destroy, and compact keep field indexes consistent', async () => {
        const entity = createEntity(redis, {
            serviceName: 'company',
            entityName: 'clean',
            idLength: 8,
            softDelete: true,
            indexFields: ['companyId', 'redState', 'status'],
            retention: { ttlDays: 0, terminalStates: ['DELETED'], coldArchive: false },
        });

        const r1 = await entity.create({ companyId: 'C1', redState: 'pending', createdAt: 1000 });
        const r2 = await entity.create({ companyId: 'C1', redState: 'pending', createdAt: 2000 });
        const r3 = await entity.create({ companyId: 'C1', redState: 'pending', createdAt: 3000 });

        // update mutates redState
        await entity.update({ id: r1.id, redState: 'approved_red' });
        expect((await entity.list({ where: { redState: 'approved_red' } })).items.map((x) => x.id)).toEqual([r1.id]);
        expect((await entity.list({ where: { redState: 'pending' } })).total).toBe(2);

        // soft-delete updates status index; restore brings it back
        await entity.delete({ id: r2.id });
        expect((await entity.list({ where: { companyId: 'C1' } })).total).toBe(2);
        expect((await entity.list({ where: { companyId: 'C1' }, includeDeleted: true })).total).toBe(3);

        await entity.restore({ id: r2.id });
        expect((await entity.list({ where: { companyId: 'C1' } })).total).toBe(3);

        // deleteMany soft-delete + compact eviction
        await entity.deleteMany([r2.id]);
        expect((await entity.list({ where: { companyId: 'C1' } })).total).toBe(2);

        // destroy purges r3 from all indexes
        await entity.destroy({ id: r3.id });
        expect((await entity.list({ where: { companyId: 'C1' }, includeDeleted: true })).items.map((x) => x.id).sort()).toEqual([r1.id, r2.id].sort());

        // compact evicts soft-deleted r2 and cleans its field indexes
        clock.freeze(1700099999999);
        const cmp = await entity.compact({ ttlDays: 0, coldArchive: false });
        expect(cmp.archived).toBe(1);
        expect((await entity.list({ where: { companyId: 'C1' }, includeDeleted: true })).items.map((x) => x.id)).toEqual([r1.id]);
    });

    test('upgrade safety: pre-existing legacy rows fall back cleanly before migrateFieldIndexes(), then hit ZSET fast path after', async () => {
        const entity = createEntity(redis, {
            serviceName: 'company',
            entityName: 'legacyinv',
            idLength: 8,
            indexFields: ['companyId', 'redState'],
        });

        // Seed 25 legacy rows directly into INDEX SET without running create() or migrateFieldIndexes()
        for (let i = 0; i < 25; i++) {
            const id = `LEG${String(i).padStart(5, '0')}`;
            const row = {
                id,
                status: 'ACTIVE',
                companyId: i < 3 ? 'TARGET_CO' : 'OTHER_CO',
                redState: i === 1 ? 'approved_red' : 'normal',
                createdAt: 1700000000000 + i * 1000,
                updatedAt: 1700000000000 + i * 1000,
            };
            await redis.set(`COMPANY:LEGACYINV:${id}`, JSON.stringify(row));
            await redis.sAdd('COMPANY:LEGACYINV:INDEX', id);
        }

        // Before migrateFieldIndexes: fallback MUST still return exact matching rows (zero missing rows!)
        const before = await entity.list({ where: { companyId: 'TARGET_CO', redState: 'approved_red' } });
        expect(before.total).toBe(1);
        expect(before.items[0].id).toBe('LEG00001');

        // Run idempotent backfill
        const mig = await entity.migrateFieldIndexes();
        expect(mig.migrated).toBe(25);
        expect(mig.fields).toEqual(['companyId', 'redState']);

        // After migrateFieldIndexes: mGet reads ONLY the 1 matching row (not 25!)
        redis.resetStats();
        const after = await entity.list({ where: { companyId: 'TARGET_CO', redState: 'approved_red' } });
        expect(after.total).toBe(1);
        expect(after.items[0].id).toBe('LEG00001');
        expect(redis.stats.mGetKeys).toBe(1);
    });

    test('$owner isolation, sensitiveFields rejection, scalar type separation, cursor & batchSize compatibility', async () => {
        const entity = createEntity(redis, {
            serviceName: 'company',
            entityName: 'scoped',
            idLength: 8,
            sensitiveFields: ['secretToken'],
            indexFields: ['code', 'status'],
        });

        await expect(entity.list({ where: { secretToken: 'abc' } }))
            .rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/sensitive/) });
        await expect(entity.list({ where: JSON.parse('{"__proto__":"x"}') }))
            .rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/invalid field/) });
        await expect(entity.list({ where: { code: { bad: true } } }))
            .rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/scalar/) });

        const ctxA = { uid: 'ua', owner: { field: 'tenantId', value: 'T_A' } };
        const ctxB = { uid: 'ub', owner: { field: 'tenantId', value: 'T_B' } };

        const a1 = await walContext.run(ctxA, () => entity.create({ code: '100', createdAt: 1000 }));
        await walContext.run(ctxA, () => entity.create({ code: 100, createdAt: 2000 }));
        await walContext.run(ctxB, () => entity.create({ code: '100', createdAt: 3000 }));
        await walContext.run(ctxB, () => entity.create({ code: '100', createdAt: 4000 }));

        // Tenant A sees ONLY its own string '100' row (not numeric 100, not Tenant B's two '100' rows)
        const listA = await walContext.run(ctxA, () => entity.list({ where: { code: '100' } }));
        expect(listA.total).toBe(1);
        expect(listA.items.map((x) => x.id)).toEqual([a1.id]);

        // batchSize contract preserved (ignores limit/offset and returns all matches)
        const batched = await walContext.run(ctxB, () => entity.list({ where: { code: '100' }, batchSize: 1, limit: 1 }));
        expect(batched.total).toBe(2);
        expect(batched.items).toHaveLength(2);

        // cursor + where combination works cleanly
        const curPage = await walContext.run(ctxB, () => entity.list({ cursor: null, where: { code: '100' }, limit: 10 }));
        expect(curPage.items).toHaveLength(2);
    });

    test('run-2 regressions (P0-1/P0-3/P1-1/P1-4/P2-1): soft-delete bypass blocked, migrateFieldIndexes $owner-guarded, remove-then-readd pruned, listAll/batchSize/non-finite limit fixed', async () => {
        const entity = createEntity(redis, {
            serviceName: 'company',
            entityName: 'r2check',
            idLength: 8,
            softDelete: true,
            indexFields: ['companyId', 'status'],
        });

        const a1 = await entity.create({ companyId: 'CO1', createdAt: 1000 });
        const a2 = await entity.create({ companyId: 'CO1', createdAt: 2000 });
        const d1 = await entity.create({ companyId: 'CO1', createdAt: 3000 });
        await entity.delete({ id: d1.id }); // status = DELETED

        // P0-1: where: { status: 'DELETED' } MUST NOT bypass soft-delete when includeDeleted=false!
        const blockedDeleted = await entity.list({ where: { status: 'DELETED' } });
        expect(blockedDeleted).toEqual({ items: [], total: 0, truncated: false });
        const allowedDeleted = await entity.list({ where: { status: 'DELETED' }, includeDeleted: true });
        expect(allowedDeleted.items.map((x) => x.id)).toEqual([d1.id]);
        // Conflicting status param vs where.status returns empty
        expect(await entity.list({ status: 'PENDING', where: { status: 'ACTIVE' } })).toEqual({ items: [], total: 0, truncated: false });

        // P0-3: row-scoped $owner caller CANNOT run migrateFieldIndexes()
        await expect(
            walContext.run({ uid: 'u1', owner: { field: 'tenantId', value: 'T1' } }, () => entity.migrateFieldIndexes())
        ).rejects.toMatchObject({ code: -32005 });

        // P2-1: listAll forwards `where`
        await entity.create({ companyId: 'CO2', createdAt: 4000 });
        const allCo1 = await entity.listAll({ where: { companyId: 'CO1' } });
        expect(allCo1.items.map((x) => x.id).sort()).toEqual([a1.id, a2.id].sort());

        // P2-1: batchSize: null / 0 does NOT bypass limit!
        const limNullBatch = await entity.list({ where: { companyId: 'CO1' }, batchSize: null, limit: 1 });
        expect(limNullBatch.items).toHaveLength(1);
        expect(limNullBatch.total).toBe(2);
        const limZeroBatch = await entity.list({ where: { companyId: 'CO1' }, batchSize: 0, limit: 1 });
        expect(limZeroBatch.items).toHaveLength(1);

        // P2-1: non-finite limit/offset rejected cleanly; limit: 0 matches multiGet (returns all)
        await expect(entity.list({ where: { companyId: 'CO1' }, limit: NaN })).rejects.toMatchObject({ code: -32602 });
        await expect(entity.list({ where: { companyId: 'CO1' }, offset: Infinity })).rejects.toMatchObject({ code: -32602 });
        const lim0 = await entity.list({ where: { companyId: 'CO1' }, limit: 0 });
        expect(lim0.items).toHaveLength(2);

        // P1-4: removing an indexField in Release 2 and re-adding it in Release 3 does NOT silently drop Release 2 rows
        const rel2 = createEntity(redis, {
            serviceName: 'company',
            entityName: 'r2check',
            idLength: 8,
            softDelete: true,
            indexFields: [], // removed companyId
        });
        const r2Row = await rel2.create({ companyId: 'CO_REL2', createdAt: 5000 });

        const rel3 = createEntity(redis, {
            serviceName: 'company',
            entityName: 'r2check',
            idLength: 8,
            softDelete: true,
            indexFields: ['companyId', 'status'], // re-added companyId
        });
        // Even before migrateFieldIndexes(), rel3 MUST find r2Row (because rel2 pruned stale IDX:READY)!
        const foundRel2 = await rel3.list({ where: { companyId: 'CO_REL2' } });
        expect(foundRel2.items.map((x) => x.id)).toEqual([r2Row.id]);
    });
});

// ── v1.4.9 hotfix: withLock(redis, key, ttlMs, fn, opts) argument order ─────────────────
// docs/feedback/2026-12-31-v149-withlock-arg-order-bug.md — on any real Redis (eval present)
// migrateFieldIndexes() threw INVALID_LOCK_FN 100% of the time.
describe('migrateFieldIndexes() distributed lock (real withLock branch)', () => {
    const LOCK_KEY = 'FIN:LOCKED:IDX:LOCK:MIGRATE';
    const make = () => createEntity(redis, { serviceName: 'fin', entityName: 'locked', idLength: 8, indexFields: ['companyId'] });

    test('runs under the lock, releases it afterwards, and is repeatable', async () => {
        const entity = make();
        await entity.create({ companyId: 'C1' });
        const res = await entity.migrateFieldIndexes();
        expect(res.fields).toEqual(['companyId']);
        expect(redis._raw.store.has(LOCK_KEY)).toBe(false);
        expect(redis.evalCalls.some((s) => /DEL/.test(s))).toBe(true);
        await expect(entity.migrateFieldIndexes()).resolves.toMatchObject({ fields: ['companyId'] });
    });

    test('a concurrent run is CONFLICT (-32009), never a raw LOCK_BUSY / INVALID_LOCK_FN', async () => {
        const entity = make();
        await redis.set(LOCK_KEY, 'held-by-another-node');
        await expect(entity.migrateFieldIndexes()).rejects.toMatchObject({ code: -32009 });
        expect(redis._raw.store.get(LOCK_KEY)).toBe('held-by-another-node');
    });

    test('eval-less clients keep the in-process single-flight fallback', async () => {
        delete redis.eval;
        await expect(make().migrateFieldIndexes()).resolves.toMatchObject({ fields: ['companyId'] });
    });
});
