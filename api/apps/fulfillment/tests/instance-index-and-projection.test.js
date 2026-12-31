/**
 * Fulfillment Secondary Index, Lightweight Projection & Reindex — Unit Tests (hermetic).
 *
 * Uses a full ZSET-capable mock Redis with mGet read-counter instrumentation to PROVE
 * O(log N + limit) bounded reads on `fulfillment.instance.list` and `reap`.
 */
process.env.CLOCK_TEST_MODE = 'true';

const clock = require('../../../library/clock');
const createLogic = require('../logic');
const config = require('../config');
const { lintProfile } = require('../logic/lint');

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
        // Minimal Lua shim for library/lock.js (owner-checked release / extend) so reindex() runs
        // through the REAL withLock() branch — the v1.4.9 arg-order bug hid behind an eval-less mock.
        evalCalls: [],
        async eval(script, { keys = [], arguments: args = [] } = {}) {
            client.evalCalls.push(script);
            const k = keys[0];
            if (!store.has(k) || store.get(k) !== String(args[0])) return 0;
            if (/PEXPIRE/.test(script)) return 1;
            if (/DEL/.test(script)) { store.delete(k); return 1; }
            throw new Error('Unexpected Lua script');
        },
        async del(key) {
            store.delete(key);
            sets.delete(key);
            zsets.delete(key);
            return 1;
        },
        async exists(key) { return store.has(key) ? 1 : 0; },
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
                // Simple score-range handling when needed
                return entries.map((e) => e[0]);
            }
            const len = entries.length;
            let s = Number(start);
            let e = Number(stop);
            if (s < 0) s = Math.max(0, len + s);
            if (e < 0) e = len + e;
            if (s >= len || e < s) return [];
            return entries.slice(s, e + 1).map((x) => x[0]);
        },
        async watch() { return 'OK'; },
        async unwatch() { return 'OK'; },
        multi() {
            const ops = [];
            const pipe = {
                set(k, v) { ops.push(() => client.set(k, v)); return pipe; },
                del(k) { ops.push(() => client.del(k)); return pipe; },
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

const ADMIN_REQ = { user: 'admin-1', permit: 'admin', constraints: null };
const USER_REQ = { user: 'operator-1', permit: 'operator', constraints: null };

function makeInvoiceProfile(id = 'inv_prof', extra = {}) {
    return {
        id,
        name: 'Invoice Fulfillment',
        indexMetaFields: ['bookId', 'companyId', 'storeId', 'code'],
        stateGuards: {
            ARCHIVED: { terminal: true },
        },
        stateTtls: {
            PROCESSING: { ttlMs: 60000, event: 'timeout' },
        },
        transitions: [
            { event: 'start', from: 'DRAFT', to: 'PROCESSING', condition: null, actions: [] },
            { event: 'complete', from: 'PROCESSING', to: 'COMPLETED', condition: null, actions: [] },
            { event: 'archive', from: 'PROCESSING', to: 'ARCHIVED', condition: null, actions: [] },
            { event: 'timeout', from: 'PROCESSING', to: 'CANCELLED', condition: null, actions: [] },
            { event: 'cancel_requested', from: 'PROCESSING', to: 'CANCELLED', condition: null, actions: [] },
        ],
        ...extra,
    };
}

let redis;
let logic;

beforeEach(() => {
    clock.freeze(1700000000000);
    redis = createInstrumentedRedis();
    logic = createLogic(redis, config);
});

afterEach(() => {
    clock.reset();
});

describe('fulfillment profile indexMetaFields validation & governance', () => {
    test('rejects invalid indexMetaFields (>8, duplicates, unsafe keys, callbackToken)', () => {
        expect(lintProfile({ name: 'p', indexMetaFields: 'companyId' }).errors.length).toBeGreaterThan(0);
        expect(lintProfile({ name: 'p', indexMetaFields: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }).errors.length).toBeGreaterThan(0);
        expect(lintProfile({ name: 'p', indexMetaFields: ['companyId', 'companyId'] }).errors.length).toBeGreaterThan(0);
        expect(lintProfile({ name: 'p', indexMetaFields: ['__proto__'] }).errors.length).toBeGreaterThan(0);
        expect(lintProfile({ name: 'p', indexMetaFields: ['_internal'] }).errors.length).toBeGreaterThan(0);
        expect(lintProfile({ name: 'p', indexMetaFields: ['callbackToken'] }).errors.length).toBeGreaterThan(0);
        expect(lintProfile({ name: 'p', indexMetaFields: ['bad:key'] }).errors.length).toBeGreaterThan(0);
        expect(lintProfile({ name: 'p', indexMetaFields: ['bookId', 'companyId'] }).errors).toEqual([]);
    });

    test('updating indexMetaFields on an APPROVED profile does NOT invalidate reviewState / approvedDigest', async () => {
        const sub = await logic.profile.submit(makeInvoiceProfile('gov_prof', { indexMetaFields: ['companyId'] }), { user: 'author-1' });
        expect(sub.ok).toBe(true);
        const approved = await logic.profile.approve({ id: 'gov_prof' }, { user: 'reviewer-1', permit: 'admin' });
        expect(approved.reviewState).toBe('APPROVED');

        const updated = await logic.profile.update(
            { id: 'gov_prof', indexMetaFields: ['companyId', 'storeId'] },
            ADMIN_REQ
        );
        expect(updated.reviewState).toBe('APPROVED');
        expect(updated.approvedDigest).toBe(approved.approvedDigest);
        expect(updated.indexMetaFields).toEqual(['companyId', 'storeId']);
    });
});

describe('fulfillment.instance.list secondary indexes & lightweight projection', () => {
    test('single-field metaFilter reads ONLY limit keys via ZSET fast path (O(log N + limit))', async () => {
        await logic.profile.create(makeInvoiceProfile());

        // Seed 30 instances: 12 for compA, 18 for compB
        for (let i = 0; i < 30; i++) {
            clock.fastForward(1000);
            const comp = i % 5 < 2 ? 'compA' : 'compB';
            const inst = await logic.instance.create({
                sourceId: `src-${i}`,
                profileId: 'inv_prof',
                meta: {
                    bookId: 'book-1',
                    companyId: comp,
                    storeId: `st-${i % 3}`,
                    trace: 'x'.repeat(2048),
                    bound: { huge: 'y'.repeat(1024) },
                },
            }, ADMIN_REQ);
            await logic.instance.transition({ id: inst.id, event: 'start' }, ADMIN_REQ);
        }

        redis.resetStats();
        const page1 = await logic.instance.list({
            profileId: 'inv_prof',
            metaFilter: { companyId: 'compA' },
            includeHistory: false,
            metaFields: ['bookId', 'companyId', 'storeId'],
            limit: 5,
            offset: 0,
        }, ADMIN_REQ);

        expect(page1.total).toBe(12);
        expect(page1.items).toHaveLength(5);
        // Proof of O(log N + limit): mGet fetched ONLY 5 keys (NOT 30!) and zero sMembers full scan!
        expect(redis.stats.mGetKeys).toBe(5);
        expect(redis.stats.sMembersCalls).toBe(0);

        // Verify lightweight projection
        for (const item of page1.items) {
            expect(item.history).toBeUndefined();
            expect(item.historyCount).toBe(2); // DRAFT + PROCESSING
            expect(item.lastTransitionId).toMatch(/-T2$/);
            expect(item.meta).toEqual({
                bookId: 'book-1',
                companyId: 'compA',
                storeId: expect.stringMatching(/^st-/),
            });
            expect(item.meta.trace).toBeUndefined();
            expect(item.meta.bound).toBeUndefined();
        }

        // Verify newest-first ordering across page 1 and page 2 without overlap
        const page2 = await logic.instance.list({
            profileId: 'inv_prof',
            metaFilter: { companyId: 'compA' },
            includeHistory: false,
            limit: 5,
            offset: 5,
        }, ADMIN_REQ);
        expect(page2.total).toBe(12);
        expect(page2.items).toHaveLength(5);
        expect(page1.items[4].createdAt).toBeGreaterThan(page2.items[0].createdAt);
    });

    test('activeOnly, state, multi-field metaFilter intersection & live index sync on transition/suspend/resume/update', async () => {
        await logic.profile.create(makeInvoiceProfile());

        const a1 = await logic.instance.create({ sourceId: 's1', profileId: 'inv_prof', meta: { companyId: 'C1', storeId: 'S1' } }, ADMIN_REQ);
        const a2 = await logic.instance.create({ sourceId: 's2', profileId: 'inv_prof', meta: { companyId: 'C1', storeId: 'S1' } }, ADMIN_REQ);
        const a3 = await logic.instance.create({ sourceId: 's3', profileId: 'inv_prof', meta: { companyId: 'C1', storeId: 'S2' } }, ADMIN_REQ);
        const a4 = await logic.instance.create({ sourceId: 's4', profileId: 'inv_prof', meta: { companyId: 'C1', storeId: 'S1' } }, ADMIN_REQ);

        await logic.instance.transition({ id: a1.id, event: 'start' }, ADMIN_REQ);
        await logic.instance.transition({ id: a1.id, event: 'complete' }, ADMIN_REQ); // built-in terminal COMPLETED

        await logic.instance.transition({ id: a2.id, event: 'start' }, ADMIN_REQ);
        await logic.instance.transition({ id: a2.id, event: 'archive' }, ADMIN_REQ); // custom stateGuards.terminal ARCHIVED

        await logic.instance.transition({ id: a3.id, event: 'start' }, ADMIN_REQ);
        await logic.instance.suspend({ id: a3.id, reason: 'CAPTCHA' }, ADMIN_REQ); // ASSIST_REQUIRED (still active!)

        await logic.instance.transition({ id: a4.id, event: 'start' }, ADMIN_REQ);

        // activeOnly should exclude a1 (COMPLETED) and a2 (ARCHIVED), keeping a3 (ASSIST_REQUIRED) and a4 (PROCESSING)
        redis.resetStats();
        const active = await logic.instance.list({ profileId: 'inv_prof', activeOnly: true }, ADMIN_REQ);
        expect(active.total).toBe(2);
        expect(active.items.map((x) => x.id).sort()).toEqual([a3.id, a4.id].sort());
        expect(redis.stats.mGetKeys).toBe(2);

        // state filter catches ASSIST_REQUIRED after suspend
        const suspended = await logic.instance.list({ profileId: 'inv_prof', state: 'ASSIST_REQUIRED' }, ADMIN_REQ);
        expect(suspended.items.map((x) => x.id)).toEqual([a3.id]);

        // resume moves a3 from ASSIST_REQUIRED back to PROCESSING in STATE ZSET
        await logic.instance.resume({ id: a3.id, resolution: 'solved' }, ADMIN_REQ);
        expect((await logic.instance.list({ profileId: 'inv_prof', state: 'ASSIST_REQUIRED' }, ADMIN_REQ)).total).toBe(0);
        expect((await logic.instance.list({ profileId: 'inv_prof', state: 'PROCESSING' }, ADMIN_REQ)).items.map((x) => x.id).sort()).toEqual([a3.id, a4.id].sort());

        // update mutating indexed meta field moves a3 from storeId=S2 to storeId=S1
        await logic.instance.update({ id: a3.id, meta: { storeId: 'S1' } }, ADMIN_REQ);
        const multi = await logic.instance.list({
            profileId: 'inv_prof',
            activeOnly: true,
            metaFilter: { companyId: 'C1', storeId: 'S1' },
        }, ADMIN_REQ);
        expect(multi.total).toBe(2);
        expect(multi.items.map((x) => x.id).sort()).toEqual([a3.id, a4.id].sort());
        expect((await logic.instance.list({ profileId: 'inv_prof', metaFilter: { storeId: 'S2' } }, ADMIN_REQ)).total).toBe(0);
    });

    test('metaFilter rejects missing profileId, undeclared fields, non-scalars, and separates scalar types / key-injection payloads', async () => {
        await logic.profile.create(makeInvoiceProfile());

        await expect(logic.instance.list({ metaFilter: { companyId: 'C1' } }, ADMIN_REQ))
            .rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/requires profileId/) });
        await expect(logic.instance.list({ profileId: 'inv_prof', metaFilter: { undeclared: 'x' } }, ADMIN_REQ))
            .rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/not declared/) });
        await expect(logic.instance.list({ profileId: 'inv_prof', metaFilter: { companyId: { nested: 1 } } }, ADMIN_REQ))
            .rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/scalar/) });
        await expect(logic.instance.list({ profileId: 'inv_prof', metaFilter: JSON.parse('{"__proto__":"x"}') }, ADMIN_REQ))
            .rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/invalid field/) });

        // Type safety & key-injection safety
        const iStr = await logic.instance.create({ sourceId: 't1', profileId: 'inv_prof', meta: { code: '123' } }, ADMIN_REQ);
        const iNum = await logic.instance.create({ sourceId: 't2', profileId: 'inv_prof', meta: { code: 123 } }, ADMIN_REQ);
        const iBool = await logic.instance.create({ sourceId: 't3', profileId: 'inv_prof', meta: { code: true } }, ADMIN_REQ);
        const iInj = await logic.instance.create({ sourceId: 't4', profileId: 'inv_prof', meta: { code: 'a:b*c\r\n:d' } }, ADMIN_REQ);

        expect((await logic.instance.list({ profileId: 'inv_prof', metaFilter: { code: '123' } }, ADMIN_REQ)).items.map((x) => x.id)).toEqual([iStr.id]);
        expect((await logic.instance.list({ profileId: 'inv_prof', metaFilter: { code: 123 } }, ADMIN_REQ)).items.map((x) => x.id)).toEqual([iNum.id]);
        expect((await logic.instance.list({ profileId: 'inv_prof', metaFilter: { code: true } }, ADMIN_REQ)).items.map((x) => x.id)).toEqual([iBool.id]);
        expect((await logic.instance.list({ profileId: 'inv_prof', metaFilter: { code: 'a:b*c\r\n:d' } }, ADMIN_REQ)).items.map((x) => x.id)).toEqual([iInj.id]);
    });

    test('upgrade safety: pre-existing unindexed instances fall back accurately before reindex(), then switch to O(log N + limit) after reindex()', async () => {
        await logic.profile.create(makeInvoiceProfile());

        // Simulate 10 pre-v1.4.9 legacy instances seeded directly in INDEX SET without any IDX:* ZSETs
        for (let i = 0; i < 10; i++) {
            const id = `FL-LEGACY-000${i}`;
            const state = i < 7 ? 'COMPLETED' : 'PROCESSING';
            const inst = {
                id,
                sourceId: `leg-${i}`,
                profileId: 'inv_prof',
                state,
                prevState: 'DRAFT',
                stateChangedAt: 1700000000000 + i * 1000,
                createdAt: 1700000000000 + i * 1000,
                createdBy: 'legacy',
                meta: { companyId: i % 2 === 0 ? 'C_EVEN' : 'C_ODD', big: 'z'.repeat(1000) },
                history: [{ state: 'DRAFT', event: 'created', transition_id: `${id}-T1`, stamp: 1700000000000 + i * 1000 }],
            };
            await redis.set(`${config.redis.instancePrefix}${id}`, JSON.stringify(inst));
            await redis.sAdd(config.redis.instanceIndex, id);
        }

        // Before reindex: MUST still return 100% accurate results (fallback scan) + projection works!
        const before = await logic.instance.list({
            profileId: 'inv_prof',
            activeOnly: true,
            metaFilter: { companyId: 'C_ODD' },
            includeHistory: false,
        }, ADMIN_REQ);
        expect(before.total).toBe(2); // indices 7 and 9
        expect(before.items.map((x) => x.id).sort()).toEqual(['FL-LEGACY-0007', 'FL-LEGACY-0009']);
        expect(before.items[0].history).toBeUndefined();
        expect(before.items[0].historyCount).toBe(1);

        // Non-admin blocked from reindex
        await expect(logic.instance.reindex({}, USER_REQ))
            .rejects.toMatchObject({ code: -32005, message: expect.stringMatching(/requires admin/) });

        // Admin runs idempotent reindex
        const rx = await logic.instance.reindex({}, ADMIN_REQ);
        expect(rx.scanned).toBe(10);
        expect(rx.indexed).toBe(10);
        expect(rx.activeCount).toBe(3); // 7, 8, 9
        expect(rx.profiles).toContain('inv_prof');

        // After reindex: fast path reads ONLY the 2 matching keys, zero sMembers scan!
        redis.resetStats();
        const after = await logic.instance.list({
            profileId: 'inv_prof',
            activeOnly: true,
            metaFilter: { companyId: 'C_ODD' },
            includeHistory: false,
        }, ADMIN_REQ);
        expect(after.total).toBe(2);
        expect(after.items.map((x) => x.id).sort()).toEqual(['FL-LEGACY-0007', 'FL-LEGACY-0009']);
        expect(redis.stats.mGetKeys).toBe(2);
        expect(redis.stats.sMembersCalls).toBe(0);

        // reap() also reads ONLY the 3 active instances, skipping the 7 COMPLETED historical instances!
        redis.resetStats();
        const reapRes = await logic.instance.reap({ profileId: 'inv_prof', dryRun: true }, ADMIN_REQ);
        expect(reapRes.scanned).toBe(3);
        expect(redis.stats.mGetKeys).toBe(3);
    });

    test('schema evolution: adding a new indexMetaField keeps existing field fast and falls back safely for new field until reindex', async () => {
        await logic.profile.create(makeInvoiceProfile('evo_prof', { indexMetaFields: ['companyId'] }));
        const inst = await logic.instance.create({
            sourceId: 'evo-1',
            profileId: 'evo_prof',
            meta: { companyId: 'C1', storeId: 'ST-99' },
        }, ADMIN_REQ);

        // Add storeId later without reindexing yet
        await logic.profile.update({ id: 'evo_prof', indexMetaFields: ['companyId', 'storeId'] }, ADMIN_REQ);

        // Querying new field storeId MUST still find the existing instance (not return empty!)
        const preReindex = await logic.instance.list({
            profileId: 'evo_prof',
            metaFilter: { storeId: 'ST-99' },
        }, ADMIN_REQ);
        expect(preReindex.total).toBe(1);
        expect(preReindex.items[0].id).toBe(inst.id);

        // After single-profile reindex, storeId switches to direct ZSET fast path
        await logic.instance.reindex({ profileId: 'evo_prof' }, ADMIN_REQ);
        redis.resetStats();
        const postReindex = await logic.instance.list({
            profileId: 'evo_prof',
            metaFilter: { storeId: 'ST-99' },
        }, ADMIN_REQ);
        expect(postReindex.total).toBe(1);
        expect(postReindex.items[0].id).toBe(inst.id);
        expect(redis.stats.mGetKeys).toBe(1);
    });

    test('$owner row isolation is strictly enforced with metaFilter & activeOnly (zero cross-tenant total/row leak)', async () => {
        await logic.profile.create(makeInvoiceProfile());

        const tenantAReq = { user: 'u-a', permit: 'partner', constraints: { $owner: { field: 'tenantId', value: 'T_A' } } };
        const tenantBReq = { user: 'u-b', permit: 'partner', constraints: { $owner: { field: 'tenantId', value: 'T_B' } } };

        const a1 = await logic.instance.create({ sourceId: 'oa1', profileId: 'inv_prof', meta: { companyId: 'SHARED_CO' } }, tenantAReq);
        await logic.instance.create({ sourceId: 'ob1', profileId: 'inv_prof', meta: { companyId: 'SHARED_CO' } }, tenantBReq);
        await logic.instance.create({ sourceId: 'ob2', profileId: 'inv_prof', meta: { companyId: 'SHARED_CO' } }, tenantBReq);

        const resA = await logic.instance.list({
            profileId: 'inv_prof',
            activeOnly: true,
            metaFilter: { companyId: 'SHARED_CO' },
            includeHistory: false,
        }, tenantAReq);
        expect(resA.total).toBe(1);
        expect(resA.items.map((x) => x.id)).toEqual([a1.id]);

        const resB = await logic.instance.list({
            profileId: 'inv_prof',
            activeOnly: true,
            metaFilter: { companyId: 'SHARED_CO' },
            includeHistory: false,
        }, tenantBReq);
        expect(resB.total).toBe(2);
    });

    test('run-2 regressions (P0-2/P0-3/P1-1/P1-3/P2-1/P2-2): malformed $owner fails closed, single metaFilter avoids profile ZRANGE, orphan IDs do not disable indexing, stateGuards terminal change & non-finite limit handled', async () => {
        // P2-2: profile.submit normalizes indexMetaFields: null cleanly
        const subNull = await logic.profile.submit(makeInvoiceProfile('sub_null', { indexMetaFields: null }), { user: 'author-2' });
        expect(subNull.ok).toBe(true);
        const storedSub = await logic.profile.get({ id: 'sub_null' });
        expect(storedSub.indexMetaFields).toBeUndefined();

        await logic.profile.create(makeInvoiceProfile());
        const i1 = await logic.instance.create({ sourceId: 'r2-1', profileId: 'inv_prof', meta: { companyId: 'C_FAST' } }, ADMIN_REQ);
        await logic.instance.transition({ id: i1.id, event: 'start' }, ADMIN_REQ);

        // P0-3: malformed truthy $owner (missing field) fails closed with FORBIDDEN (never bypasses into direct_paged!)
        await expect(logic.instance.list({ profileId: 'inv_prof' }, { user: 'u', permit: 'partner', constraints: { $owner: {} } }))
            .rejects.toMatchObject({ code: -32005 });
        await expect(logic.instance.reap({ profileId: 'inv_prof' }, { user: 'u', permit: 'partner', constraints: { $owner: {} } }))
            .rejects.toMatchObject({ code: -32005 });

        // P2-1: non-finite limit/offset rejected cleanly instead of crashing Redis zRange
        await expect(logic.instance.list({ profileId: 'inv_prof', limit: NaN }, ADMIN_REQ))
            .rejects.toMatchObject({ code: -32602 });
        await expect(logic.instance.list({ profileId: 'inv_prof', offset: Infinity }, ADMIN_REQ))
            .rejects.toMatchObject({ code: -32602 });

        // P1-1: single-field metaFilter hits direct_paged with ONLY 1 zRange call (does NOT scan IDX:PROFILE!)
        redis.resetStats();
        const fast = await logic.instance.list({ profileId: 'inv_prof', metaFilter: { companyId: 'C_FAST' }, limit: 1 }, ADMIN_REQ);
        expect(fast.total).toBe(1);
        expect(redis.stats.zRangeCalls).toBe(1);
        expect(redis.stats.mGetKeys).toBe(1);

        // P0-2: orphan ID in INDEX does NOT permanently disable global indexing after reindex()
        await redis.sAdd(config.redis.instanceIndex, 'FL-ORPHAN-MISSING-KEY');
        const rx = await logic.instance.reindex({}, ADMIN_REQ);
        expect(rx.skipped).toBe(1);
        expect(rx.indexed).toBe(1);
        redis.resetStats();
        const afterOrphan = await logic.instance.list({ profileId: 'inv_prof', metaFilter: { companyId: 'C_FAST' } }, ADMIN_REQ);
        expect(afterOrphan.total).toBe(1);
        expect(redis.stats.sMembersCalls).toBe(0);
        expect(redis.stats.mGetKeys).toBe(1);

        // P1-3: changing stateGuards.terminal on profile invalidates stale ACTIVE index so activeOnly stays accurate immediately
        await logic.profile.update({
            id: 'inv_prof',
            stateGuards: { ARCHIVED: { terminal: true }, PROCESSING: { terminal: true } },
        }, ADMIN_REQ);
        const activeAfterGuard = await logic.instance.list({ profileId: 'inv_prof', activeOnly: true }, ADMIN_REQ);
        expect(activeAfterGuard.total).toBe(0);
        // After reindex, active-stale flag clears and ACTIVE ZSET fast path resumes
        await logic.instance.reindex({ profileId: 'inv_prof' }, ADMIN_REQ);
        redis.resetStats();
        const activeReindexed = await logic.instance.list({ profileId: 'inv_prof', activeOnly: true }, ADMIN_REQ);
        expect(activeReindexed.total).toBe(0);
        expect(redis.stats.mGetCalls).toBe(0);
    });
});

// ── v1.4.9 hotfix: withLock(redis, key, ttlMs, fn, opts) argument order ─────────────────
// docs/feedback/2026-12-31-v149-withlock-arg-order-bug.md — on any real Redis (eval present)
// reindex() threw INVALID_LOCK_FN 100% of the time.
describe('reindex() distributed lock (real withLock branch)', () => {
    const LOCK_KEY = `${config.redis.indexPrefix || 'FULFILLMENT:IDX:'}LOCK:REINDEX`;

    test('runs under the lock, releases it afterwards, and is repeatable', async () => {
        await logic.profile.create(makeInvoiceProfile());
        const first = await logic.instance.reindex({}, ADMIN_REQ);
        expect(first).toMatchObject({ scanned: expect.any(Number) });
        expect(redis._raw.store.has(LOCK_KEY)).toBe(false);                 // released
        expect(redis.evalCalls.some((s) => /DEL/.test(s))).toBe(true);     // via owner-checked Lua release
        await expect(logic.instance.reindex({}, ADMIN_REQ)).resolves.toBeTruthy();
    });

    test('a concurrent run is CONFLICT (-32009), never a raw LOCK_BUSY / INVALID_LOCK_FN', async () => {
        await redis.set(LOCK_KEY, 'held-by-another-node');
        await expect(logic.instance.reindex({}, ADMIN_REQ)).rejects.toMatchObject({ code: -32009 });
        expect(redis._raw.store.get(LOCK_KEY)).toBe('held-by-another-node');   // foreign lock untouched
    });

    test('eval-less clients keep the in-process single-flight fallback', async () => {
        delete redis.eval;
        await expect(logic.instance.reindex({}, ADMIN_REQ)).resolves.toBeTruthy();
    });

    test('REBUILDING marker is renewed for the whole (lock-extended) rebuild and removed at the end', async () => {
        clock.reset(); // real timers drive the renewal interval
        const fastCfg = { ...config, rebuildMarkerTtlSec: 1 }; // renew every ~333ms
        const slowLogic = createLogic(redis, fastCfg);
        await slowLogic.profile.create(makeInvoiceProfile());
        const inst = { id: 'FL-SLOW-0001', sourceId: 's', profileId: 'inv_prof', state: 'PROCESSING', createdAt: 1, stateChangedAt: 1, meta: {}, history: [] };
        await redis.set(`${config.redis.instancePrefix}${inst.id}`, JSON.stringify(inst));
        await redis.sAdd(config.redis.instanceIndex, inst.id);

        const markerKey = `${config.redis.indexPrefix || 'FULFILLMENT:IDX:'}REBUILDING`;
        const markerSets = [];
        const realSet = redis.set.bind(redis);
        redis.set = async (key, val, opts) => {
            if (key === markerKey) markerSets.push(opts && opts.EX);
            return realSet(key, val, opts);
        };
        const realMGet = redis.mGet.bind(redis);
        redis.mGet = async (keys) => { await new Promise((r) => setTimeout(r, 900)); return realMGet(keys); };

        await slowLogic.instance.reindex({}, ADMIN_REQ);
        expect(markerSets.length).toBeGreaterThanOrEqual(2);     // initial set + at least one renewal
        expect(markerSets.every((ex) => ex === 1)).toBe(true);   // still TTL-bounded (crash safety)
        expect(redis._raw.store.has(markerKey)).toBe(false);     // removed, not resurrected
        await new Promise((r) => setTimeout(r, 450));            // no late renewal after finish
        expect(redis._raw.store.has(markerKey)).toBe(false);
    });
});
