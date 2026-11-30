process.env.CLOCK_TEST_MODE = 'true';
const createSchedule = require('../logic/schedule');
const createScheduler = require('../logic/scheduler');
const clock = require('../../../library/clock');

function createMockNexusRedis() {
    const jsonDocs = new Map();
    const zsets = new Map();
    const lists = new Map();

    const getZ = (k) => {
        if (!zsets.has(k)) zsets.set(k, new Map());
        return zsets.get(k);
    };

    return {
        jsonDocs,
        zsets,
        lists,
        json: {
            async get(k) { return jsonDocs.has(k) ? JSON.parse(jsonDocs.get(k)) : null; },
            async set(k, _path, val) { jsonDocs.set(k, JSON.stringify(val)); return 'OK'; },
            async del(k) { return jsonDocs.delete(k) ? 1 : 0; },
            async mGet(keys) { return keys.map((k) => (jsonDocs.has(k) ? [JSON.parse(jsonDocs.get(k))] : null)); },
        },
        async zAdd(k, item) {
            const z = getZ(k);
            const arr = Array.isArray(item) ? item : [item];
            for (const it of arr) z.set(String(it.value), Number(it.score));
            return arr.length;
        },
        async zRem(k, member) {
            return getZ(k).delete(String(member)) ? 1 : 0;
        },
        async zRange(k) {
            return [...getZ(k).entries()].sort((a, b) => a[1] - b[1]).map(([v]) => v);
        },
        async zPopMinCount(k, count) {
            const z = getZ(k);
            const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]).slice(0, count);
            for (const [v] of sorted) z.delete(v);
            return sorted.map(([value, score]) => ({ value, score }));
        },
        async lPush(k, v) {
            if (!lists.has(k)) lists.set(k, []);
            lists.get(k).unshift(String(v));
            return lists.get(k).length;
        },
    };
}

const TEST_CONFIG = {
    redis: {
        scheduleZset: 'NEXUS:SCHEDULE',
        scheduleDefPrefix: 'NEXUS:SCHEDULE:DEF:',
        orchRunQueuePending: 'ORCHESTRATOR:RUNQ:PENDING',
    },
    scheduler: { tickMs: 1000 },
};

describe('nexus.schedule calendar cron, timezone, active_window & misfire_policy', () => {
    let redis;
    let relayCalls;
    let schedule;
    let scheduler;

    beforeEach(() => {
        redis = createMockNexusRedis();
        relayCalls = [];
        const mockRelay = {
            async call(method, params) {
                relayCalls.push({ method, params });
                return { ok: true };
            },
        };
        schedule = createSchedule(redis, { config: TEST_CONFIG });
        scheduler = createScheduler(redis, { config: TEST_CONFIG, relay: mockRelay });
    });

    afterEach(() => {
        clock.reset();
    });

    test('1. creates daily cron schedule in Asia/Shanghai without manual fire_at and survives multi-day outage with zero time-of-day drift and single catch-up fire', async () => {
        // Current time: 2026-11-30 10:30:00 CST -> today's 10:00 has passed, so initial fire_at must be 2026-12-01 10:00:00 CST!
        const t0 = Date.parse('2026-11-30T10:30:00+08:00');
        clock.freeze(t0);

        const created = await schedule.create({
            schedule_id: 'company-qiming-daily-invoice',
            cron: '0 10 * * *',
            timezone: 'Asia/Shanghai',
            misfire_policy: 'fire_once_within_window',
            active_window: {
                start: '08:05',
                end: '20:55',
                timezone: 'Asia/Shanghai',
            },
            action: {
                kind: 'call_method',
                method: 'company.fulfillment.autoinvoice',
                params: { storeKey: 'hz-01' },
            },
        }, { isAdmin: false, user: 'system.company', owner: null });

        expect(created.fire_at).toBe(Date.parse('2026-12-01T10:00:00+08:00'));

        // Simulate host outage across 2 missed days, recovering at 2026-12-02 11:25:00 CST (inside active_window)
        const recoveryNow = Date.parse('2026-12-02T11:25:00+08:00');
        clock.freeze(recoveryNow);

        const firedCount1 = await scheduler.tick(recoveryNow);
        expect(firedCount1).toBe(1);
        expect(relayCalls).toHaveLength(1);

        // Next tick 1 second later MUST NOT burst-fire a second catch-up run!
        const firedCount2 = await scheduler.tick(recoveryNow + 1000);
        expect(firedCount2).toBe(0);
        expect(relayCalls).toHaveLength(1);

        // And next scheduled fire_at must be anchored cleanly back to 2026-12-03 10:00:00 CST (NO drift to 11:25!)
        const updatedDef = await schedule.get('company-qiming-daily-invoice', { isAdmin: true });
        expect(updatedDef.fire_at).toBe(Date.parse('2026-12-03T10:00:00+08:00'));
    });

    test('2. active_window defers firing when tick occurs during 00:00-08:05 CST blackout window', async () => {
        const t0 = Date.parse('2026-11-30T23:00:00+08:00');
        clock.freeze(t0);

        // One-shot or recurring due at 02:00 CST, guarded by 08:05-20:55 CST active_window
        const blackoutFireAt = Date.parse('2026-12-01T02:00:00+08:00');
        await schedule.create({
            schedule_id: 'company-night-guarded',
            fire_at: blackoutFireAt,
            recurrence_ms: 3600 * 1000,
            active_window: {
                start: '08:05',
                end: '20:55',
                timezone: 'Asia/Shanghai',
            },
            action: {
                kind: 'call_method',
                method: 'company.fulfillment.step',
                params: {},
            },
        }, { isAdmin: true });

        // Tick at 02:10 CST (outside window) -> must defer without calling relay!
        const tickAtBlackout = Date.parse('2026-12-01T02:10:00+08:00');
        clock.freeze(tickAtBlackout);
        const fired = await scheduler.tick(tickAtBlackout);
        expect(fired).toBe(0);
        expect(relayCalls).toHaveLength(0);

        const deferred = await schedule.get('company-night-guarded', { isAdmin: true });
        expect(deferred.fire_at).toBeGreaterThanOrEqual(Date.parse('2026-12-01T08:05:00+08:00'));
    });

    test('3. misfire_policy="skip_to_next" skips stale missed slot, and legacy recurrence_ms never catch-up-bursts after outage', async () => {
        const t0 = Date.parse('2026-12-01T09:00:00+08:00');
        clock.freeze(t0);

        await schedule.create({
            schedule_id: 'skip-stale-cron',
            cron: '0 10 * * *',
            timezone: 'Asia/Shanghai',
            misfire_policy: 'skip_to_next',
            action: { kind: 'call_method', method: 'catalog.pulse.sync', params: {} },
        }, { isAdmin: true });

        // Recover 2 hours late at 12:00 CST (> 15m misfire threshold) -> skipped!
        const lateNow = Date.parse('2026-12-01T12:00:00+08:00');
        clock.freeze(lateNow);
        const firedSkip = await scheduler.tick(lateNow);
        expect(firedSkip).toBe(0);
        const skippedDef = await schedule.get('skip-stale-cron', { isAdmin: true });
        expect(skippedDef.fire_at).toBe(Date.parse('2026-12-02T10:00:00+08:00'));

        // Legacy recurrence_ms (15m) after 3-hour outage: fires ONCE, jumps to future > lateNow (not 12 bursts!)
        await schedule.create({
            schedule_id: 'heartbeat-15m',
            fire_at: Date.parse('2026-12-01T09:00:00+08:00'),
            recurrence_ms: 15 * 60 * 1000,
            action: { kind: 'call_method', method: 'bence.probe.ping', params: {} },
        }, { isAdmin: true });

        expect(await scheduler.tick(lateNow)).toBe(1);
        expect(await scheduler.tick(lateNow + 1000)).toBe(0);
        const hbDef = await schedule.get('heartbeat-15m', { isAdmin: true });
        expect(hbDef.fire_at).toBe(Date.parse('2026-12-01T12:15:00+08:00'));
    });
});
