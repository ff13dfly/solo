process.env.CLOCK_TEST_MODE = 'true';
const createLogic = require('../logic');
const { lintProfile } = require('../logic/lint');
const config = require('../config');
const clock = require('../../../library/clock');

function createMockRedis() {
    const kv = new Map();
    const sets = new Map();
    const zsets = new Map();

    const getSet = (k) => {
        if (!sets.has(k)) sets.set(k, new Set());
        return sets.get(k);
    };
    const getZset = (k) => {
        if (!zsets.has(k)) zsets.set(k, new Map());
        return zsets.get(k);
    };

    return {
        isOpen: true,
        kv,
        sets,
        zsets,
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async mGet(keys) { return keys.map((k) => (kv.has(k) ? kv.get(k) : null)); },
        async set(k, v, opts = {}) {
            if (opts && opts.NX && kv.has(k)) return null;
            kv.set(k, String(v));
            return 'OK';
        },
        async del(keys) {
            const arr = Array.isArray(keys) ? keys : [keys];
            let n = 0;
            for (const k of arr) if (kv.delete(k) || sets.delete(k) || zsets.delete(k)) n++;
            return n;
        },
        async incr(k) {
            const next = (parseInt(kv.get(k) || '0', 10) || 0) + 1;
            kv.set(k, String(next));
            return next;
        },
        async expire() { return 1; },
        async sAdd(k, m) { getSet(k).add(String(m)); return 1; },
        async sRem(k, m) { return getSet(k).delete(String(m)) ? 1 : 0; },
        async sMembers(k) { return [...getSet(k)]; },
        async sIsMember(k, m) { return getSet(k).has(String(m)) ? 1 : 0; },
        async zAdd(k, item) {
            const z = getZset(k);
            const items = Array.isArray(item) ? item : [item];
            for (const it of items) z.set(String(it.value), Number(it.score));
            return items.length;
        },
        async zRem(k, member) {
            const z = getZset(k);
            const arr = Array.isArray(member) ? member : [member];
            let n = 0;
            for (const m of arr) if (z.delete(String(m))) n++;
            return n;
        },
        async zRangeByScore(k, min, max) {
            const z = getZset(k);
            const lo = min === '-inf' ? -Infinity : Number(min);
            const hi = max === '+inf' ? Infinity : Number(max);
            return [...z.entries()]
                .filter(([, score]) => score >= lo && score <= hi)
                .sort((a, b) => a[1] - b[1])
                .map(([val]) => val);
        },
        async watch() { return 'OK'; },
        async unwatch() { return 'OK'; },
        multi() {
            const ops = [];
            return {
                set(k, v, opts) { ops.push(() => this._r.set(k, v, opts)); return this; },
                del(k) { ops.push(() => this._r.del(k)); return this; },
                sAdd(k, m) { ops.push(() => this._r.sAdd(k, m)); return this; },
                sRem(k, m) { ops.push(() => this._r.sRem(k, m)); return this; },
                zAdd(k, it) { ops.push(() => this._r.zAdd(k, it)); return this; },
                zRem(k, m) { ops.push(() => this._r.zRem(k, m)); return this; },
                _r: null,
                async exec() {
                    const out = [];
                    for (const fn of ops) out.push(await fn());
                    return out;
                },
            };
        },
    };
}

describe('fulfillment declarative action delay (delayMs & notBefore)', () => {
    let redis;
    let fakeNow;
    const ADMIN_REQ = { user: 'admin', permit: 'admin' };

    beforeEach(() => {
        redis = createMockRedis();
        const origMulti = redis.multi.bind(redis);
        redis.multi = () => {
            const m = origMulti();
            m._r = redis;
            return m;
        };
        fakeNow = Date.parse('2026-11-30T02:00:00+08:00'); // 02:00 CST inside 00:00-08:00 maintenance window
        clock.freeze(fakeNow);
    });

    afterEach(() => {
        clock.reset();
    });

    test('1. task action with dynamic delayMs / notBefore defers _tasks until due, and protects instance from premature stateTtls reap', async () => {
        const logic = createLogic(redis, config);
        const windowOpenAt = Date.parse('2026-11-30T08:05:00+08:00'); // 6h05m later

        await logic.profile.create({
            id: 'c3-invoice-prof',
            name: '1688 Invoice Cooldown Profile',
            stateTtls: {
                EXECUTING_TASK: { ttlMs: 30 * 60 * 1000, event: 'task_exec_timeout' }, // 30m TTL
            },
            transitions: [
                {
                    event: 'c3_package_queued',
                    from: 'DRAFT',
                    to: 'EXECUTING_TASK',
                    actions: [
                        {
                            type: 'task',
                            delayMs: { var: 'instance.meta.cooldownMs' },
                            notBefore: { var: 'instance.meta.nextWindowOpenAt' },
                            service: 'company',
                            method: 'company.fulfillment.step',
                            params: {
                                instanceId: { var: 'instance.id' },
                                stage: 'invoice_execute_dispatch',
                            },
                        },
                    ],
                },
                { event: 'task_exec_timeout', from: 'EXECUTING_TASK', to: 'ASSIST_REQUIRED' },
            ],
        });

        const inst = await logic.instance.create({
            sourceId: 'INV-1688-001',
            profileId: 'c3-invoice-prof',
            meta: {
                cooldownMs: 320000, // 320s
                nextWindowOpenAt: windowOpenAt,
            },
        }, ADMIN_REQ);

        const tr = await logic.instance.transition({ id: inst.id, event: 'c3_package_queued' }, ADMIN_REQ);
        expect(tr.state).toBe('EXECUTING_TASK');
        // Must NOT fire immediately!
        expect(tr._tasks).toEqual([]);
        expect(tr.pending_delayed_actions).toHaveLength(1);
        expect(tr.pending_delayed_actions[0].fireAt).toBe(windowOpenAt);

        // Advance clock by 2 hours (04:00 CST): 4x past 30m stateTtls, but still inside legal notBefore window!
        fakeNow = Date.parse('2026-11-30T04:00:00+08:00');
        clock.freeze(fakeNow);

        const earlyFlush = await logic.instance.flush({}, ADMIN_REQ);
        expect(earlyFlush.executed).toBe(0);

        const reapDuringWindow = await logic.instance.reap({}, ADMIN_REQ);
        expect(reapDuringWindow.reaped).toEqual([]); // Must NOT falsely reap while waiting for scheduled fireAt!

        // Advance clock to 08:05:01 CST -> flush must now emit the delayed _task
        fakeNow = Date.parse('2026-11-30T08:05:01+08:00');
        clock.freeze(fakeNow);

        const dueFlush = await logic.instance.flush({}, ADMIN_REQ);
        expect(dueFlush.executed).toBe(1);
        expect(dueFlush._tasks).toHaveLength(1);
        expect(dueFlush._tasks[0]).toMatchObject({
            service: 'company',
            method: 'company.fulfillment.step',
            fulfillmentId: inst.id,
            profileId: 'c3-invoice-prof',
            params: {
                instanceId: inst.id,
                stage: 'invoice_execute_dispatch',
            },
        });

        // 20 minutes after firing (08:25 CST) -> still within 30m TTL measured from fireAt!
        fakeNow = Date.parse('2026-11-30T08:25:00+08:00');
        clock.freeze(fakeNow);
        const reapAfter20m = await logic.instance.reap({}, ADMIN_REQ);
        expect(reapAfter20m.reaped).toEqual([]);

        // 35 minutes after firing (08:40:10 CST) -> now genuinely timed out, reap fires!
        fakeNow = Date.parse('2026-11-30T08:40:10+08:00');
        clock.freeze(fakeNow);
        const reapAfter35m = await logic.instance.reap({}, ADMIN_REQ);
        expect(reapAfter35m.reaped).toHaveLength(1);
        expect(reapAfter35m.reaped[0].toState).toBe('ASSIST_REQUIRED');
    });

    test('2. cancelling or suspending an instance during cooldown automatically invalidates pending delayed actions (zero orphan callbacks)', async () => {
        const peerCalls = [];
        const logic = createLogic(redis, {
            ...config,
            peers: { steward: { endpoint: 'https://rpa-api.w3os.net/jsonrpc' } },
            peerRelayFactory() {
                return {
                    async call(method, params) {
                        peerCalls.push({ method, params });
                        return { id: 'BR-1' };
                    },
                };
            },
        });

        await logic.profile.create({
            id: 'erp-cool-prof',
            name: 'ERP 26s Cooldown',
            transitions: [
                {
                    event: 'queue_export',
                    from: 'DRAFT',
                    to: 'EXPORTING',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        delayMs: 26000,
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        callback: { allowedEvents: ['export_done'], ttlMs: 60000 },
                    }],
                },
                { event: 'export_done', from: 'EXPORTING', to: 'COMPLETED' },
                { event: 'cancel_requested', from: 'EXPORTING', to: 'CANCELLED' },
            ],
        });

        // Case A: Cancelled before 26s cooldown elapses -> proactively purged from ZSET + cleared on instance
        const instA = await logic.instance.create({ sourceId: 'ERP-A', profileId: 'erp-cool-prof' }, ADMIN_REQ);
        await logic.instance.transition({ id: instA.id, event: 'queue_export' }, ADMIN_REQ);
        expect(peerCalls).toHaveLength(0);

        const cancelledA = await logic.instance.cancel({ id: instA.id, reason: 'Operator aborted' }, ADMIN_REQ);
        expect(cancelledA.pending_delayed_actions).toEqual([]);

        // Also simulate a residual ZSET entry (e.g. if zRem transiently missed) to verify flush's expectedTransitionId guard drops it
        await redis.zAdd(config.redis.delayedQueueZset, { score: fakeNow + 1000, value: `${instA.id}|${instA.id}-T2:A0` });

        // Case B: Normal instance reaches 26s cooldown and dispatches peer_rpc_with_callback with fresh flcb_ token
        const instB = await logic.instance.create({ sourceId: 'ERP-B', profileId: 'erp-cool-prof' }, ADMIN_REQ);
        await logic.instance.transition({ id: instB.id, event: 'queue_export' }, ADMIN_REQ);

        fakeNow += 30000;
        clock.freeze(fakeNow);

        const flushRes = await logic.instance.flush({}, ADMIN_REQ);
        expect(flushRes.dropped).toBe(1); // residual instA entry dropped cleanly
        expect(flushRes.executed).toBe(1); // instB dispatched
        expect(peerCalls).toHaveLength(1);
        expect(peerCalls[0].params.upstream.instanceId).toBe(instB.id);

        // Token minted at flush time is valid and advances instB
        const doneInst = await logic.instance.callback(
            { event: 'export_done' },
            { callbackToken: peerCalls[0].params.upstream.callbackToken }
        );
        expect(doneInst.state).toBe('COMPLETED');
    });

    test('3. lintProfile validates delayMs and notBefore bounds & expressions', () => {
        const methodIndex = { 'company.fulfillment.step': { params: [] } };
        const badProfile = {
            id: 'bad-delay-prof',
            transitions: [
                {
                    event: 'go',
                    from: 'DRAFT',
                    to: 'RUNNING',
                    actions: [
                        { type: 'task', delayMs: -50, method: 'company.fulfillment.step' },
                        { type: 'task', delayMs: 999 * 86400 * 1000, method: 'company.fulfillment.step' },
                        { type: 'task', notBefore: 'not-a-timestamp', method: 'company.fulfillment.step' },
                    ],
                },
            ],
        };
        const r = lintProfile(badProfile, methodIndex);
        expect(r.errors.length).toBeGreaterThanOrEqual(3);
    });
});
