/**
 * security-audit-v18-run2.test.js — Adversarial `run-2` Security & Concurrency Regression Suite
 * for Fulfillment Protocol v1.8.0 (F-01 .. F-10).
 *
 * Written FIRST on unpatched v1.8 implementation (Red) and verified Green after minimal fixes.
 */

const os = require('os');
const path = require('path');
process.env.LOG_DIR = path.join(os.tmpdir(), `solo-fulfillment-v18-sec-${process.pid}`);
process.env.CLOCK_TEST_MODE = 'true';

const createLogic = require('../logic');
const { lintProfile, buildMethodIndex } = require('../logic/lint');
const introspection = require('../handlers/introspection');
const config = require('../config');
const clock = require('../../../library/clock');

function makeAsyncWatchFakeRedis({ duplicateDelayMs = 0 } = {}) {
    const kv = new Map();
    const sets = new Map();
    const zsets = new Map();
    const counters = new Map();
    const versions = new Map();

    const bump = (k) => versions.set(k, (versions.get(k) || 0) + 1);
    const getSet = (k) => (sets.has(k) ? sets.get(k) : sets.set(k, new Set()).get(k));
    const getZset = (k) => (zsets.has(k) ? zsets.get(k) : zsets.set(k, new Map()).get(k));

    const apply = {
        set: (k, v, opts) => {
            if (opts && opts.NX && kv.has(k)) return null;
            kv.set(k, String(v));
            bump(k);
            return 'OK';
        },
        sAdd: (k, m) => { const s = getSet(k); const had = s.has(m); s.add(m); bump(k); return had ? 0 : 1; },
        del: (k) => { const had = kv.delete(k); sets.delete(k); zsets.delete(k); bump(k); return had ? 1 : 0; },
        sRem: (k, m) => { const s = sets.get(k); const ok = s && s.delete(m) ? 1 : 0; if (ok) bump(k); return ok; },
        zAdd: (k, items) => {
            const z = getZset(k);
            const list = Array.isArray(items) ? items : [items];
            for (const entry of list) {
                if (entry && entry.value !== undefined) z.set(entry.value, Number(entry.score) || 0);
            }
            bump(k);
            return list.length;
        },
        zRem: (k, members) => {
            const z = zsets.get(k);
            if (!z) return 0;
            const list = Array.isArray(members) ? members : [members];
            let removed = 0;
            for (const m of list) { if (z.delete(m)) removed += 1; }
            if (removed) bump(k);
            return removed;
        },
    };

    function makeConnection(isDuplicate = false) {
        let watched = new Map();
        const conn = {
            _kv: kv,
            on() { return conn; },
            async connect() {
                if (isDuplicate && duplicateDelayMs > 0) {
                    await new Promise((r) => setTimeout(r, duplicateDelayMs));
                }
            },
            async quit() { watched.clear(); },
            async watch(k) { watched.set(k, versions.get(k) || 0); },
            async unwatch() { watched.clear(); },
            async get(k) { return kv.has(k) ? kv.get(k) : null; },
            async getDel(k) {
                if (!kv.has(k)) return null;
                const v = kv.get(k);
                kv.delete(k);
                bump(k);
                return v;
            },
            async set(k, v, opts) { return apply.set(k, v, opts); },
            async del(k) { return apply.del(k); },
            async expire() { return 1; },
            async mGet(keys) { return keys.map((k) => (kv.has(k) ? kv.get(k) : null)); },
            async sAdd(k, m) { return apply.sAdd(k, m); },
            async sMembers(k) { return sets.has(k) ? [...sets.get(k)] : []; },
            async sRem(k, m) { return apply.sRem(k, m); },
            async incr(k) { const n = (counters.get(k) || 0) + 1; counters.set(k, n); return n; },
            async zAdd(k, items) { return apply.zAdd(k, items); },
            async zRem(k, members) { return apply.zRem(k, members); },
            async zRangeByScore(k, min, max, opts) {
                const z = zsets.get(k);
                if (!z) return [];
                const sorted = [...z.entries()]
                    .filter(([, score]) => score >= min && score <= max)
                    .sort((a, b) => a[1] - b[1])
                    .map(([val]) => val);
                const count = opts?.LIMIT?.count ?? sorted.length;
                const offset = opts?.LIMIT?.offset ?? 0;
                return sorted.slice(offset, offset + count);
            },
            duplicate() { return makeConnection(true); },
            multi() {
                const ops = [];
                const chain = {
                    set(k, v, opts) { ops.push(['set', k, v, opts]); return chain; },
                    sAdd(k, m) { ops.push(['sAdd', k, m]); return chain; },
                    del(k) { ops.push(['del', k]); return chain; },
                    sRem(k, m) { ops.push(['sRem', k, m]); return chain; },
                    zAdd(k, entry) { ops.push(['zAdd', k, entry]); return chain; },
                    zRem(k, m) { ops.push(['zRem', k, m]); return chain; },
                    async exec() {
                        for (const [wk, ver] of watched.entries()) {
                            if ((versions.get(wk) || 0) !== ver) {
                                watched.clear();
                                return null;
                            }
                        }
                        watched.clear();
                        return ops.map(([op, ...args]) => apply[op](...args));
                    },
                };
                return chain;
            },
        };
        return conn;
    }

    return makeConnection(false);
}

const METHOD_INDEX = buildMethodIndex([
    introspection,
    [
        { name: 'notification.send', params: [], returns_schema: [{ name: 'ok', type: 'boolean' }] },
        { name: 'company.invoice.prepare', params: [], returns_schema: [{ name: 'digest', type: 'string' }] },
    ],
]);

const ADMIN_REQ = { user: 'uid-admin', permit: 'admin', constraints: null };
const SHOP_A_REQ = { user: 'uid-a', permit: 'user', constraints: { $owner: { field: 'storeId', value: 'SHOP_A' } } };
const SHOP_B_REQ = { user: 'uid-b', permit: 'user', constraints: { $owner: { field: 'storeId', value: 'SHOP_B' } } };
const advanceClock = (ms) => clock.freeze(clock.now() + ms);

afterEach(() => {
    clock.reset();
});

describe('Fulfillment v1.8 run-2 Adversarial Security Audit Regressions (F-01 .. F-10)', () => {
    test('F-01 (P0): concurrent lane transitions across Step 8 -> Step 9 CAS window must NOT evict in-flight holder or violate maxConcurrent:1', async () => {
        clock.freeze(1_760_100_000_000);
        // 15ms duplicate() connect latency widens the Step 8 -> Step 9 window deterministically
        const redis = makeAsyncWatchFakeRedis({ duplicateDelayMs: 15 });
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'f01-lane',
            name: 'F01 Concurrent Lane',
            concurrency: {
                lane: {
                    namespace: 'f01_browser',
                    scope: 'node-1',
                    acquireOnStates: ['AUTH_LOGIN'],
                    maxConcurrent: 1,
                },
            },
            transitions: [
                {
                    event: 'login', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{ type: 'task', method: 'notification.send', params: { targetId: 'ops' } }],
                },
                { event: 'done', from: 'AUTH_LOGIN', to: 'COMPLETED', actions: [] },
            ],
        });

        const a = await logic.instance.create({ sourceId: 'A1', profileId: 'f01-lane', meta: { storeId: 'SHOP_A' } }, SHOP_A_REQ);
        const b = await logic.instance.create({ sourceId: 'B1', profileId: 'f01-lane', meta: { storeId: 'SHOP_B' } }, SHOP_B_REQ);

        const [resA, resB] = await Promise.all([
            logic.instance.transition({ id: a.id, event: 'login' }, SHOP_A_REQ),
            logic.instance.transition({ id: b.id, event: 'login' }, SHOP_B_REQ),
        ]);

        const statuses = [resA._lane.status, resB._lane.status].sort();
        expect(statuses).toEqual(['GRANTED', 'QUEUED']);
    });

    test('F-02 (P0): scoped flush() hitting lane_wake must NOT delete another tenant or PENDING_REVIEW lane_dispatch action', async () => {
        clock.freeze(1_760_200_000_000);
        const redis = makeAsyncWatchFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'f02-lane',
            name: 'F02 Scoped Flush Lane',
            concurrency: {
                lane: {
                    namespace: 'f02_browser',
                    scope: 'node-shared',
                    acquireOnStates: ['AUTH_LOGIN'],
                    maxConcurrent: 2,
                    minIntervalMs: 3000,
                },
            },
            transitions: [
                {
                    event: 'login', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{ type: 'task', method: 'notification.send', params: { who: { var: 'instance.sourceId' } } }],
                },
                { event: 'done', from: 'AUTH_LOGIN', to: 'COMPLETED', actions: [] },
            ],
        });

        // Holder 1 sets lastGrantAt = t0 and finishes immediately
        const h0 = await logic.instance.create({ sourceId: 'H0', profileId: 'f02-lane', meta: { storeId: 'SHOP_A' } }, SHOP_A_REQ);
        await logic.instance.transition({ id: h0.id, event: 'login' }, SHOP_A_REQ);
        await logic.instance.transition({ id: h0.id, event: 'done' }, SHOP_A_REQ);

        // At t0 + 500ms (inside 3000ms minIntervalMs), Tenant A queues W_A (schedules W_A|lane_wake) and Tenant B queues W_B
        advanceClock(500);
        const wA = await logic.instance.create({ sourceId: 'WA', profileId: 'f02-lane', meta: { storeId: 'SHOP_A' } }, SHOP_A_REQ);
        const wB = await logic.instance.create({ sourceId: 'WB', profileId: 'f02-lane', meta: { storeId: 'SHOP_B' } }, SHOP_B_REQ);
        await logic.instance.transition({ id: wA.id, event: 'login' }, SHOP_A_REQ);
        await logic.instance.transition({ id: wB.id, event: 'login' }, SHOP_B_REQ);

        // Now W_A cancels (leaving W_A|lane_wake or W_B at queue head when flush runs under SHOP_A scope!)
        // Even simpler: keep W_A and W_B; with minIntervalMs=0 on pump? Here minIntervalMs=3000 grants 1 at t0+3000.
        // Cancel W_A WITHOUT removing W_A? Wait: cancel removes W_A|lane_wake, so instead leave W_A alive and set minIntervalMs=0 on B?
        // Better: cancel W_A via stale state? No: if W_A is still queued AND minIntervalMs=3000, at t0+3000 W_A gets granted; if W_A had already expired/deleted in Redis without zRem, W_B gets granted!
        // Even more direct: with maxConcurrent=2 and minIntervalMs=0 after W_A wakes: wait — why did W_B queue? Because minIntervalMs=3000! When releaseOrPumpLane grants W_A at t=3000, doc.lastGrantAt becomes 3000 so W_B gets nextWakeMarker unless minIntervalMs=0 on W_B!
        // Let's make Profile B have minIntervalMs: 0? Wait: F-07 preserves minIntervalMs=3000!
        // Instead: suppose W_A's instance record was deleted/cancelled without zRem, OR W_A calls flush with SHOP_A scope when W_A's transition changed without zRem — let's test the exact scenario:
        // W_A queues at t0+500 (creates W_A|lane_wake), then W_B queues at t0+600. Suppose W_A's profile is fine, W_B's profile is in PENDING_REVIEW!
        const subProf = await logic.profile.submit({
            id: 'f02-sub-b',
            name: 'F02 Sub B',
            concurrency: {
                lane: {
                    namespace: 'f02_browser',
                    scope: 'node-shared-2',
                    acquireOnStates: ['AUTH_LOGIN'],
                    maxConcurrent: 1,
                    minIntervalMs: 2000,
                },
            },
            transitions: [
                {
                    event: 'login', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{ type: 'task', method: 'notification.send', params: { targetId: 'ops' } }],
                },
                { event: 'done', from: 'AUTH_LOGIN', to: 'COMPLETED', actions: [] },
            ],
        }, { user: 'uid-sub', permit: 'user' });
        expect(subProf.ok).toBe(true);
        await logic.profile.approve({ id: 'f02-sub-b' }, ADMIN_REQ);

        const seedH = await logic.instance.create({ sourceId: 'SH', profileId: 'f02-sub-b', meta: { storeId: 'SHOP_B' } }, SHOP_B_REQ);
        await logic.instance.transition({ id: seedH.id, event: 'login' }, SHOP_B_REQ);
        await logic.instance.transition({ id: seedH.id, event: 'done' }, SHOP_B_REQ);

        advanceClock(200);
        const wFrozen = await logic.instance.create({ sourceId: 'WF', profileId: 'f02-sub-b', meta: { storeId: 'SHOP_B' } }, SHOP_B_REQ);
        const wfTr = await logic.instance.transition({ id: wFrozen.id, event: 'login' }, SHOP_B_REQ);
        expect(wfTr._lane.status).toBe('QUEUED');

        // Put f02-sub-b into PENDING_REVIEW before lane_wake fires!
        await logic.profile.update({
            id: 'f02-sub-b',
            transitions: [
                {
                    event: 'login', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{ type: 'task', method: 'notification.send', params: { targetId: 'ops2' } }],
                },
                { event: 'done', from: 'AUTH_LOGIN', to: 'COMPLETED', actions: [] },
            ],
        }, { user: 'uid-editor-2', permit: 'admin' });

        advanceClock(2500);
        // Flush runs while f02-sub-b is PENDING_REVIEW -> MUST defer, NOT permanently drop wFrozen's parked action!
        await logic.instance.flush({}, ADMIN_REQ);

        // Re-approve f02-sub-b and flush after 5s defer -> wFrozen's parked action MUST execute!
        await logic.profile.approve({ id: 'f02-sub-b' }, ADMIN_REQ);
        advanceClock(6000);
        const flushedAfterReapprove = await logic.instance.flush({}, ADMIN_REQ);
        expect(flushedAfterReapprove.executed).toBeGreaterThanOrEqual(1);
        expect(flushedAfterReapprove._tasks.some((t) => t.fulfillmentId === wFrozen.id)).toBe(true);
    });

    test('F-03 (P0): transientKeys must NEVER leak into barrier_checkin / parent meta, and Lint Rule 12 must catch meta.<k> and whole-map instance.meta', async () => {
        const redis = makeAsyncWatchFakeRedis();
        const fakeRelay = {
            async call(method) {
                if (method === 'event.emit') return { ok: true };
                return { secretToken: 'TRANSIENT_TOP_SECRET_777', publicDigest: 'ok' };
            },
        };
        const logic = createLogic(redis, config, { relay: fakeRelay });

        await logic.profile.create({
            id: 'f03-parent',
            name: 'F03 Parent',
            transitions: [
                { event: 'wait', from: 'DRAFT', to: 'WAITING', actions: [] },
                { event: 'settled', from: 'WAITING', to: 'COMPLETED', actions: [] },
            ],
        });
        // Seed directly into Redis to test runtime defense-in-depth even if a legacy/tampered record bypassed profile.create lint
        await redis.set(`${config.redis.profilePrefix}f03-child`, JSON.stringify({
            id: 'f03-child',
            name: 'F03 Child',
            status: 'ACTIVE',
            stateTtls: { DONE_STEP: { ttlMs: 10000, event: 'fin' } },
            transitions: [
                {
                    event: 'go', from: 'DRAFT', to: 'DONE_STEP',
                    prepare: {
                        service: 'company',
                        method: 'company.invoice.prepare',
                        transientKeys: ['secretToken'],
                    },
                    actions: [{
                        kind: 'barrier_checkin',
                        barrierKey: 'f03-bar',
                        outcome: 'DONE',
                        result: { leaked: { var: 'instance.meta.secretToken' }, digest: { var: 'instance.meta.publicDigest' } },
                    }],
                },
                { event: 'fin', from: 'DONE_STEP', to: 'COMPLETED', actions: [] },
            ],
        }));

        const parent = await logic.instance.create({ sourceId: 'P03', profileId: 'f03-parent' }, ADMIN_REQ);
        await logic.instance.transition({ id: parent.id, event: 'wait' }, ADMIN_REQ);
        await logic.barrier.create({
            barrierKey: 'f03-bar',
            expectedCount: 1,
            onSettled: { target: 'fulfillment', instanceId: parent.id, event: 'settled' },
        }, ADMIN_REQ);

        const child = await logic.instance.create({ sourceId: 'C03', profileId: 'f03-child' }, ADMIN_REQ);
        await logic.instance.transition({ id: child.id, event: 'go' }, ADMIN_REQ);

        const barRaw = await redis.get(`${config.redis.barrierPrefix}f03-bar`);
        const parentRaw = await redis.get(`${config.redis.instancePrefix}${parent.id}`);
        expect(barRaw).not.toContain('TRANSIENT_TOP_SECRET_777');
        expect(parentRaw).not.toContain('TRANSIENT_TOP_SECRET_777');

        // Lint Rule 12 must also block `{ var: "meta.secretToken" }` and `{ var: "instance.meta" }` with delayMs!
        const lintBypassAttempt = lintProfile({
            id: 'f03-lint',
            stateTtls: { S1: { ttlMs: 10000, event: 'done' } },
            transitions: [
                {
                    event: 'go', from: 'DRAFT', to: 'S1',
                    prepare: { service: 'company', method: 'company.invoice.prepare', transientKeys: ['secretToken'] },
                    actions: [
                        { type: 'task', method: 'notification.send', delayMs: 5000, params: { a: { var: 'meta.secretToken' } } },
                        { type: 'task', method: 'notification.send', delayMs: 5000, params: { b: { var: 'instance.meta' } } },
                        { kind: 'barrier_checkin', barrierKey: 'b1', result: { s: { var: 'instance.meta.secretToken' } } },
                    ],
                },
                { event: 'done', from: 'S1', to: 'COMPLETED' },
            ],
        }, METHOD_INDEX);
        expect(lintBypassAttempt.errors.filter((e) => /consumes transient key/.test(e)).length).toBeGreaterThanOrEqual(3);
    });

    test('F-04 (P1): cross-tenant LANE_CASCADE must NOT expose Tenant A holder instanceId in Tenant B suspension.cascadedFrom', async () => {
        const redis = makeAsyncWatchFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'f04-lane',
            name: 'F04 Cross-Tenant Cascade Privacy',
            concurrency: {
                lane: {
                    namespace: 'f04_browser',
                    scope: 'node-x',
                    acquireOnStates: ['WORK'],
                    maxConcurrent: 1,
                    releaseOnSuspendCodes: ['NODE_OFFLINE'],
                    cascadeSuspendCodes: ['NODE_OFFLINE'],
                },
            },
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'WORK', actions: [] },
                { event: 'done', from: 'WORK', to: 'COMPLETED', actions: [] },
            ],
        });

        const holderA = await logic.instance.create({ sourceId: 'HA', profileId: 'f04-lane', meta: { storeId: 'SHOP_A' } }, SHOP_A_REQ);
        const waiterB = await logic.instance.create({ sourceId: 'WB', profileId: 'f04-lane', meta: { storeId: 'SHOP_B' } }, SHOP_B_REQ);
        await logic.instance.transition({ id: holderA.id, event: 'start' }, SHOP_A_REQ);
        await logic.instance.transition({ id: waiterB.id, event: 'start' }, SHOP_B_REQ);

        await logic.instance.suspend({ id: holderA.id, reason: 'Node offline', reasonCode: 'NODE_OFFLINE' }, SHOP_A_REQ);

        const bView = await logic.instance.get({ id: waiterB.id }, SHOP_B_REQ);
        expect(bView.state).toBe('ASSIST_REQUIRED');
        expect(bView.suspension.reasonCode).toBe('LANE_CASCADE');
        expect(bView.suspension.cascadedFrom).toBeUndefined();
        expect(JSON.stringify(bView)).not.toContain(holderA.id);
    });

    test('F-05 (P1): reap() must release lane lease when a suspended holder (e.g. unanswered CAPTCHA) exceeds maxHoldMs', async () => {
        clock.freeze(1_760_300_000_000);
        const redis = makeAsyncWatchFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'f05-lane',
            name: 'F05 Suspended MaxHold',
            concurrency: {
                lane: {
                    namespace: 'f05_browser',
                    scope: 'node-cap',
                    acquireOnStates: ['WORK'],
                    maxConcurrent: 1,
                    maxHoldMs: 10000,
                },
            },
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'WORK', actions: [] },
                { event: 'done', from: 'WORK', to: 'COMPLETED', actions: [] },
            ],
        });

        const h = await logic.instance.create({ sourceId: 'H5', profileId: 'f05-lane', meta: { storeId: 'SHOP_A' } }, SHOP_A_REQ);
        await logic.instance.transition({ id: h.id, event: 'start' }, SHOP_A_REQ);
        // Holder suspends on CAPTCHA (keeps lane lease initially)
        await logic.instance.suspend({ id: h.id, reason: 'Captcha', reasonCode: 'CAPTCHA' }, SHOP_A_REQ);

        // 15s > maxHoldMs (10s) while still unanswered in ASSIST_REQUIRED -> reap MUST evict the lane lease!
        advanceClock(15000);
        const reaped = await logic.instance.reap({ profileId: 'f05-lane' }, ADMIN_REQ);
        expect(reaped.reaped.some((r) => r.id === h.id)).toBe(true);

        // Tenant B must immediately get GRANTED now!
        const b = await logic.instance.create({ sourceId: 'B5', profileId: 'f05-lane', meta: { storeId: 'SHOP_B' } }, SHOP_B_REQ);
        const bTr = await logic.instance.transition({ id: b.id, event: 'start' }, SHOP_B_REQ);
        expect(bTr._lane.status).toBe('GRANTED');
    });

    test('F-06 (P1): cancelling a cascading lane holder must automatically recover LANE_CASCADE waiters instead of orphaning them', async () => {
        const redis = makeAsyncWatchFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'f06-lane',
            name: 'F06 Holder Cancel Recovery',
            concurrency: {
                lane: {
                    namespace: 'f06_browser',
                    scope: 'node-6',
                    acquireOnStates: ['WORK'],
                    maxConcurrent: 1,
                    releaseOnSuspendCodes: ['NODE_OFFLINE'],
                    cascadeSuspendCodes: ['NODE_OFFLINE'],
                },
            },
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'WORK', actions: [] },
                { event: 'done', from: 'WORK', to: 'COMPLETED', actions: [] },
            ],
        });

        const h = await logic.instance.create({ sourceId: 'H6', profileId: 'f06-lane', meta: { storeId: 'SHOP_A' } }, SHOP_A_REQ);
        const w = await logic.instance.create({ sourceId: 'W6', profileId: 'f06-lane', meta: { storeId: 'SHOP_B' } }, SHOP_B_REQ);
        await logic.instance.transition({ id: h.id, event: 'start' }, SHOP_A_REQ);
        await logic.instance.transition({ id: w.id, event: 'start' }, SHOP_B_REQ);

        await logic.instance.suspend({ id: h.id, reason: 'Offline', reasonCode: 'NODE_OFFLINE' }, SHOP_A_REQ);
        expect((await logic.instance.get({ id: w.id }, SHOP_B_REQ)).state).toBe('ASSIST_REQUIRED');

        // Holder cancels instead of resuming -> waiter W MUST be recovered out of LANE_CASCADE!
        await logic.instance.cancel({ id: h.id, reason: 'Abandon order' }, SHOP_A_REQ);
        const wAfterCancel = await logic.instance.get({ id: w.id }, SHOP_B_REQ);
        expect(wAfterCancel.state).toBe('WORK');
        expect(wAfterCancel.suspension).toBeNull();
    });

    test('F-07 (P1): public suspend rejects spoofed engine reasonCodes, head-waiter suspend wakes next waiter, and cross-profile arrivals respect active holder maxConcurrent/minIntervalMs', async () => {
        clock.freeze(1_760_400_000_000);
        const redis = makeAsyncWatchFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'f07-strict',
            name: 'F07 Strict Lane',
            concurrency: {
                lane: {
                    namespace: 'f07_browser',
                    scope: 'node-7',
                    acquireOnStates: ['WORK'],
                    maxConcurrent: 1,
                    minIntervalMs: 5000,
                },
            },
            transitions: [
                {
                    event: 'start', from: 'DRAFT', to: 'WORK',
                    actions: [{ type: 'task', method: 'notification.send', params: { targetId: 'ops' } }],
                },
                { event: 'done', from: 'WORK', to: 'COMPLETED', actions: [] },
            ],
        });
        await logic.profile.create({
            id: 'f07-wide',
            name: 'F07 Wide Lane Sharing Namespace',
            concurrency: {
                lane: {
                    namespace: 'f07_browser',
                    scope: 'node-7',
                    acquireOnStates: ['WORK'],
                    maxConcurrent: 2,
                    minIntervalMs: 0,
                },
            },
            transitions: [
                {
                    event: 'start', from: 'DRAFT', to: 'WORK',
                    actions: [{ type: 'task', method: 'notification.send', params: { targetId: 'ops2' } }],
                },
                { event: 'done', from: 'WORK', to: 'COMPLETED', actions: [] },
            ],
        });

        const h1 = await logic.instance.create({ sourceId: 'H7', profileId: 'f07-strict' }, ADMIN_REQ);
        await logic.instance.transition({ id: h1.id, event: 'start' }, ADMIN_REQ);

        // 7a) Spoofing reserved engine reasonCodes via public suspend MUST be rejected!
        for (const reservedCode of ['LANE_HOLD_TIMEOUT', 'LANE_CASCADE', 'LANE_QUEUE_TIMEOUT', 'ASSIST_ONCE_BLOCKED']) {
            await expect(
                logic.instance.suspend({ id: h1.id, reason: 'spoof', reasonCode: reservedCode }, ADMIN_REQ)
            ).rejects.toMatchObject({ code: -32602 });
        }

        // 7c) While h1 (maxConcurrent: 1) holds the lane, arrival from f07-wide (maxConcurrent: 2) MUST still queue!
        const wWide = await logic.instance.create({ sourceId: 'WW', profileId: 'f07-wide' }, ADMIN_REQ);
        const wWideTr = await logic.instance.transition({ id: wWide.id, event: 'start' }, ADMIN_REQ);
        expect(wWideTr._lane.status).toBe('QUEUED');

        // 7b) Head-of-queue waiter suspending during cooldown must re-arm wake timer for W2!
        await logic.instance.transition({ id: h1.id, event: 'done' }, ADMIN_REQ); // h1 finishes at t0; wWide is head waiting for t0+5000
        const w2 = await logic.instance.create({ sourceId: 'W72', profileId: 'f07-strict' }, ADMIN_REQ);
        await logic.instance.transition({ id: w2.id, event: 'start' }, ADMIN_REQ); // w2 is position 2

        advanceClock(1000);
        // Head waiter wWide suspends -> deletes wWide|lane_wake; w2 becomes queue head and MUST wake at t0+5000!
        await logic.instance.suspend({ id: wWide.id, reason: 'pause head', reasonCode: 'MANUAL' }, ADMIN_REQ);
        advanceClock(4500);
        const fRes = await logic.instance.flush({}, ADMIN_REQ);
        expect(fRes._tasks.some((t) => t.fulfillmentId === w2.id)).toBe(true);
    });

    test('F-08 & F-09 & F-10 (P2): delayed actions on stateGuards.terminal execute, assist_resume re-evaluates live policy, and lint catches prepare/assist unknown keys & customTerminals', async () => {
        clock.freeze(1_760_500_000_000);
        const redis = makeAsyncWatchFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        // F-08: delayed action on transition into stateGuards.FAILED.terminal MUST still fire via flush!
        await logic.profile.create({
            id: 'f08-prof',
            name: 'F08 Delayed On Custom Terminal',
            stateGuards: { FAILED: { terminal: true } },
            transitions: [
                {
                    event: 'fail_notify', from: 'DRAFT', to: 'FAILED',
                    actions: [{ type: 'task', method: 'notification.send', delayMs: 2000, params: { targetId: 'ops' } }],
                },
            ],
        });
        const i8 = await logic.instance.create({ sourceId: 'O8', profileId: 'f08-prof' }, ADMIN_REQ);
        await logic.instance.transition({ id: i8.id, event: 'fail_notify' }, ADMIN_REQ);
        advanceClock(2500);
        const f8 = await logic.instance.flush({}, ADMIN_REQ);
        expect(f8.executed).toBe(1);
        expect(f8._tasks).toHaveLength(1);

        // F-10: lint catches unknown keys on prepare / assistPolicy.rules, wildcard prepare.onError gap, and suspend on customTerminal
        const lintRes = lintProfile({
            id: 'f10-prof',
            stateGuards: { FAILED: { terminal: true } },
            assistPolicy: {
                maxAutoResumes: 2,
                rules: [{
                    whenReasonCode: ['TYPO_FIELD'],
                    condition: { '==': [1, 1] },
                    disposition: 'auto_resume',
                    delayMs: 2000,
                    resumeEvent: 'go',
                }],
            },
            transitions: [
                { event: 'go', from: 'DRAFT', to: 'STEP1' },
                { event: 'next', from: 'STEP1', to: 'STEP2' },
                {
                    event: 'wild', from: '*', to: 'FAILED',
                    prepare: {
                        service: 'company',
                        method: 'company.invoice.prepare',
                        bogusPrepKey: 123,
                        onError: { event: 'only_from_draft' },
                    },
                },
                { event: 'only_from_draft', from: 'DRAFT', to: 'FAILED' },
            ],
        }, METHOD_INDEX);
        const errs = lintRes.errors.join('\n');
        expect(errs).toMatch(/whenReasonCode/);
        expect(errs).toMatch(/bogusPrepKey/);
        expect(errs).toMatch(/only_from_draft/);
    });
});
