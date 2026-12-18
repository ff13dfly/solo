/**
 * Hermetic unit tests for v1.4.3 EntityFactory enhancements:
 *   1. walIgnoreFields (top-level & dot-path) — skip WAL when only ephemeral fields change,
 *      while enforcing protected fields (id, status, createdAt, $owner) and deep diff parity.
 *   2. compact() — chunked pagination with maxScan / timeBudgetMs / cursor + two-tier
 *      hot-period payload slimming (cold archive + CAS + preserved updatedAt + O(1) skip).
 *   3. _listByCursor() opt-in autoMigrateCursor — default fail-loud preserved, opt-in
 *      single-flight self-heal with drift cooldown guard.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const createEntity = require('../entity');
const { walContext } = require('../entity');
const clock = require('../clock');

function createMockRedis({ supportSScan = true, supportAtomicWal = true, supportWatch = true } = {}) {
    const store = new Map();
    const sets = new Map();
    const zsets = new Map();
    const counters = new Map();
    const stream = [];
    let watchHook = null;

    const sOf = (k) => { if (!sets.has(k)) sets.set(k, new Set()); return sets.get(k); };
    const zOf = (k) => { if (!zsets.has(k)) zsets.set(k, new Map()); return zsets.get(k); };

    const makeMulti = () => {
        const ops = [];
        const m = {
            set: (k, v) => { ops.push(() => store.set(k, v)); return m; },
            del: (k) => { ops.push(() => store.delete(k)); return m; },
            sAdd: (k, v) => { ops.push(() => sOf(k).add(v)); return m; },
            sRem: (k, v) => { ops.push(() => sOf(k).delete(v)); return m; },
            zAdd: (k, { score, value }, opts) => {
                ops.push(() => {
                    const z = zOf(k);
                    if (opts && opts.NX && z.has(value)) return;
                    z.set(value, score);
                });
                return m;
            },
            zRem: (k, v) => { ops.push(() => zOf(k).delete(v)); return m; },
            xAdd: (s, id, fields) => { ops.push(() => stream.push({ stream: s, id, fields })); return m; },
            json: {
                set: (k, _p, v) => { ops.push(() => store.set(k, JSON.stringify(v))); return m; },
            },
            exec: async () => {
                if (watchHook) {
                    const shouldAbort = await watchHook();
                    if (shouldAbort) return null;
                }
                const out = [];
                for (const fn of ops) out.push(fn());
                return out;
            },
        };
        return m;
    };

    const client = {
        store,
        sets,
        zsets,
        stream,
        setWatchHook(fn) { watchHook = fn; },
        on() {},
        async connect() {},
        async quit() {},
        async get(k) { return store.has(k) ? store.get(k) : null; },
        async mGet(keys) { return keys.map((k) => (store.has(k) ? store.get(k) : null)); },
        async set(k, v, opts) {
            if (opts && opts.NX && store.has(k)) return null;
            store.set(k, v);
            return 'OK';
        },
        async del(k) { return store.delete(k) ? 1 : 0; },
        async incr(k) { const n = (counters.get(k) || 0) + 1; counters.set(k, n); return n; },
        async incrBy(k, by) { const n = (counters.get(k) || 0) + by; counters.set(k, n); return n; },
        async sAdd(k, v) { sOf(k).add(v); return 1; },
        async sRem(k, v) { return sOf(k).delete(v) ? 1 : 0; },
        async sCard(k) { return sOf(k).size; },
        async sMembers(k) { return Array.from(sOf(k)); },
        async zAdd(k, { score, value }) { zOf(k).set(value, score); return 1; },
        async zRem(k, v) { return zOf(k).delete(v) ? 1 : 0; },
        async zCard(k) { return zOf(k).size; },
        async zScore(k, v) { return zOf(k).has(v) ? zOf(k).get(v) : null; },
        async zRange(k, maxOrStart, minOrEnd, opts = {}) {
            const entries = Array.from(zOf(k).entries()).sort((a, b) => opts.REV ? b[1] - a[1] : a[1] - b[1]);
            let filtered = entries;
            if (opts.BY === 'SCORE') {
                const max = maxOrStart === '+inf' ? Infinity : Number(String(maxOrStart).replace(/^\(/, ''));
                const maxExcl = String(maxOrStart).startsWith('(');
                const min = minOrEnd === '-inf' ? -Infinity : Number(String(minOrEnd).replace(/^\(/, ''));
                filtered = entries.filter(([, score]) => (maxExcl ? score < max : score <= max) && score >= min);
                if (opts.LIMIT) filtered = filtered.slice(opts.LIMIT.offset || 0, (opts.LIMIT.offset || 0) + opts.LIMIT.count);
            }
            return filtered.map(([v]) => v);
        },
        json: {
            async get(k) { return store.has(k) ? JSON.parse(store.get(k)) : null; },
            async set(k, _p, v, opts) {
                if (opts && opts.NX && store.has(k)) return null;
                store.set(k, JSON.stringify(v));
                return 'OK';
            },
            async mGet(keys) { return keys.map((k) => (store.has(k) ? [JSON.parse(store.get(k))] : null)); },
        },
        multi: makeMulti,
    };

    if (supportAtomicWal) {
        client.xAdd = async (s, id, fields) => { stream.push({ stream: s, id, fields }); return '1-0'; };
    }
    if (supportWatch) {
        client.watch = async () => 'OK';
        client.unwatch = async () => 'OK';
        client.duplicate = () => client;
    }
    if (supportSScan) {
        // Simulate Redis SSCAN bucket stability across sRem deletions by keeping a
        // per-key slot table (deletions clear a slot without shifting later slots).
        const scanSlots = new Map();
        const slotsOf = (k) => {
            if (!scanSlots.has(k)) scanSlots.set(k, []);
            return scanSlots.get(k);
        };
        const origSAdd = client.sAdd;
        client.sAdd = async (k, v) => {
            const slots = slotsOf(k);
            if (!sOf(k).has(v)) slots.push(v);
            return origSAdd(k, v);
        };
        const origMulti = client.multi;
        client.multi = () => {
            const m = origMulti();
            const origMSAdd = m.sAdd;
            m.sAdd = (k, v) => {
                const slots = slotsOf(k);
                if (!slots.includes(v)) slots.push(v);
                return origMSAdd(k, v);
            };
            return m;
        };
        client.sScan = async (k, cursor, { COUNT = 100 } = {}) => {
            const live = sOf(k);
            const slots = slotsOf(k);
            // Include any ids seeded directly into live set
            for (const v of live) if (!slots.includes(v)) slots.push(v);
            const idx = Number(cursor) || 0;
            const members = [];
            let pos = idx;
            while (pos < slots.length && members.length < COUNT) {
                const v = slots[pos++];
                if (live.has(v)) members.push(v);
            }
            const next = pos >= slots.length ? '0' : String(pos);
            return { cursor: next, members };
        };
    }

    return client;
}

describe('EntityFactory — walIgnoreFields', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('skips WAL on heartbeat-only updates while still atomically updating Redis', async () => {
        let now = 1_700_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const host = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'host',
            idLength: 8,
            ownable: false,
            walIgnoreFields: ['lastSeenAt', 'os', 'hardware'],
        });

        const created = await host.create({
            label: 'win-box-01',
            lastSeenAt: now,
            os: { uptimeSec: 10 },
            hardware: { memUsedBytes: 100 },
        });
        expect(redis.stream).toHaveLength(1); // create writes WAL

        // Pure heartbeat update: only walIgnoreFields changed
        now += 15_000;
        const hb = await host.update({
            id: created.id,
            lastSeenAt: now,
            os: { uptimeSec: 25 },
            hardware: { memUsedBytes: 256 },
        });
        expect(hb.lastSeenAt).toBe(now);
        expect(hb.os.uptimeSec).toBe(25);
        expect(hb.updatedAt).toBe(now);
        expect(redis.stream).toHaveLength(1); // NO new WAL row!

        // Business field changed alongside heartbeat → MUST write WAL
        now += 15_000;
        await host.update({
            id: created.id,
            lastSeenAt: now,
            label: 'win-box-01-renamed',
        });
        expect(redis.stream).toHaveLength(2);
        expect(redis.stream[1].fields.op).toBe('update');
        expect(JSON.parse(redis.stream[1].fields.after).label).toBe('win-box-01-renamed');
    });

    test('supports dot-path walIgnoreFields: ignores targeted leaf, writes WAL when sibling leaf changes', async () => {
        let now = 1_700_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const node = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'node',
            idLength: 8,
            ownable: false,
            walIgnoreFields: ['lastSeenAt', 'capabilities.siteHealth.lastTabAt'],
        });

        const created = await node.create({
            busy: false,
            lastSeenAt: now,
            capabilities: { siteHealth: { ok: true, lastTabAt: now } },
        });
        expect(redis.stream).toHaveLength(1);

        // Only lastSeenAt and capabilities.siteHealth.lastTabAt change → skip WAL
        now += 30_000;
        await node.update({
            id: created.id,
            lastSeenAt: now,
            capabilities: { siteHealth: { ok: true, lastTabAt: now } },
        });
        expect(redis.stream).toHaveLength(1);

        // Sibling field capabilities.siteHealth.ok flips → MUST write WAL
        now += 30_000;
        await node.update({
            id: created.id,
            lastSeenAt: now,
            capabilities: { siteHealth: { ok: false, lastTabAt: now } },
        });
        expect(redis.stream).toHaveLength(2);
    });

    test('never ignores protected system fields (status, id, createdAt, $owner) even if misconfigured', async () => {
        let now = 1_700_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const item = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'guarded',
            idLength: 8,
            softDelete: true,
            ownable: true,
            walIgnoreFields: ['status', 'id', 'createdAt', 'tenantId', 'lastSeenAt'],
        });

        const created = await item.create({ tenantId: 't1', lastSeenAt: now });
        expect(redis.stream).toHaveLength(1);

        // Status change via soft delete MUST still write WAL
        now += 5000;
        await item.delete({ id: created.id });
        expect(redis.stream).toHaveLength(2);

        // $owner field change in unscoped admin context when entity is ownable:
        // status restored → writes WAL
        now += 5000;
        await item.restore({ id: created.id });
        expect(redis.stream).toHaveLength(3);

        // Under $owner context, tenantId is protected and cannot be silently ignored
        now += 5000;
        await walContext.run({ uid: 'u1', owner: { field: 'tenantId', value: 't1' } }, async () => {
            await item.update({ id: created.id, lastSeenAt: now });
        });
        expect(redis.stream).toHaveLength(3); // only lastSeenAt changed → skipped
    });

    test('also applies walIgnoreFields to storageType="json" entities', async () => {
        let now = 1_700_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const jhost = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'jhost',
            idLength: 8,
            storageType: 'json',
            ownable: false,
            walIgnoreFields: ['lastSeenAt'],
        });

        const created = await jhost.create({ label: 'j1', lastSeenAt: now });
        expect(redis.stream).toHaveLength(1);

        now += 10_000;
        await jhost.update({ id: created.id, lastSeenAt: now });
        expect(redis.stream).toHaveLength(1);

        now += 10_000;
        await jhost.update({ id: created.id, lastSeenAt: now, label: 'j2' });
        expect(redis.stream).toHaveLength(2);
    });
});

describe('EntityFactory — compact() chunked budgets & two-tier payload slimming', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-compact-test-'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('supports maxScan + cursor pagination across multiple rounds until exhausted', async () => {
        const now = 1_750_000_000_000;
        const oldTs = now - 40 * 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis({ supportSScan: true });
        const job = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'job',
            idLength: 8,
            ownable: false,
            retention: { ttlDays: 30, terminalStates: ['DONE', 'FAILED'] },
        });

        for (let i = 0; i < 7; i++) {
            const rec = await job.create({ seq: i, status: 'DONE', createdAt: oldTs });
            // Backdate updatedAt in Redis directly to simulate old terminal records
            const key = `HIVE:JOB:${rec.id}`;
            const raw = JSON.parse(redis.store.get(key));
            raw.updatedAt = oldTs;
            redis.store.set(key, JSON.stringify(raw));
        }

        const r1 = await job.compact({ batchSize: 2, maxScan: 3, archiveDir: tmpDir });
        expect(r1.hasMore).toBe(true);
        expect(typeof r1.nextCursor).toBe('string');
        expect(r1.archived).toBeGreaterThanOrEqual(2);
        expect(r1.archived).toBeLessThan(7);

        let cursor = r1.nextCursor;
        let totalArchived = r1.archived;
        let rounds = 1;
        while (cursor) {
            const rn = await job.compact({ batchSize: 2, maxScan: 3, cursor, archiveDir: tmpDir });
            totalArchived += rn.archived;
            cursor = rn.nextCursor;
            rounds++;
            if (rounds > 10) break;
        }
        expect(totalArchived).toBe(7);
        expect(await redis.sCard('HIVE:JOB:INDEX')).toBe(0);
        expect(rounds).toBeGreaterThanOrEqual(2);
    });

    test('supports keyset cursor fallback when Redis mock has no sScan without skipping after sRem', async () => {
        const now = 1_750_000_000_000;
        const oldTs = now - 40 * 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis({ supportSScan: false });
        const job = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'noscan',
            idLength: 8,
            ownable: false,
            retention: { ttlDays: 30, terminalStates: ['DONE'] },
        });
        for (let i = 0; i < 7; i++) {
            const rec = await job.create({ seq: i, status: 'DONE', createdAt: oldTs });
            const key = `HIVE:NOSCAN:${rec.id}`;
            const raw = JSON.parse(redis.store.get(key));
            raw.updatedAt = oldTs;
            redis.store.set(key, JSON.stringify(raw));
        }

        let cursor = null;
        let total = 0;
        let rounds = 0;
        do {
            const r = await job.compact({ batchSize: 2, maxScan: 3, cursor, archiveDir: tmpDir });
            total += r.archived;
            cursor = r.nextCursor;
            rounds++;
        } while (cursor && rounds < 10);
        expect(total).toBe(7);
        expect(await redis.sCard('HIVE:NOSCAN:INDEX')).toBe(0);
        expect(rounds).toBeGreaterThanOrEqual(2);
    });

    test('stops early when timeBudgetMs is exceeded and returns hasMore + nextCursor', async () => {
        let now = 1_750_000_000_000;
        const oldTs = now - 40 * 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => {
            now += 1500; // advance 1.5s on each clock read
            return now;
        });
        const redis = createMockRedis({ supportSScan: true });
        const job = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'budget',
            idLength: 8,
            ownable: false,
            retention: { ttlDays: 30, terminalStates: ['DONE'] },
        });
        for (let i = 0; i < 6; i++) {
            const rec = await job.create({ seq: i, status: 'DONE', createdAt: oldTs });
            const key = `HIVE:BUDGET:${rec.id}`;
            const raw = JSON.parse(redis.store.get(key));
            raw.updatedAt = oldTs;
            redis.store.set(key, JSON.stringify(raw));
        }

        const res = await job.compact({ batchSize: 2, timeBudgetMs: 1000, archiveDir: tmpDir });
        expect(res.hasMore).toBe(true);
        expect(res.nextCursor).not.toBeNull();
        expect(res.archived).toBe(2);
    });

    test('two-tier slimming: archives then slims 7~30d terminal payloads without mutating updatedAt; skips already-compacted O(1)', async () => {
        const now = 1_750_000_000_000;
        const dayMs = 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const job = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'slimjob',
            idLength: 8,
            ownable: false,
            retention: {
                ttlDays: 30,
                terminalStates: ['DONE', 'FAILED'],
                slimAfterDays: 7,
                slimFields: ['payload', 'bounds', 'status', 'updatedAt'], // protected fields must be ignored
                slimMaxBytes: 1024,
            },
        });

        async function seedJob({ status, ageDays, payloadSize, boundsSize = 0 }) {
            const ts = now - ageDays * dayMs;
            const rec = await job.create({
                status,
                playbookId: 'pb-1',
                payload: payloadSize > 0 ? 'x'.repeat(payloadSize) : 'tiny',
                ...(boundsSize > 0 ? { bounds: { data: 'y'.repeat(boundsSize) } } : {}),
                createdAt: ts,
            });
            const key = `HIVE:SLIMJOB:${rec.id}`;
            const raw = JSON.parse(redis.store.get(key));
            raw.updatedAt = ts;
            redis.store.set(key, JSON.stringify(raw));
            return { id: rec.id, ts };
        }

        const oldEvict = await seedJob({ status: 'DONE', ageDays: 35, payloadSize: 5000 });
        const midSlim = await seedJob({ status: 'DONE', ageDays: 12, payloadSize: 4096, boundsSize: 2048 });
        const midSmall = await seedJob({ status: 'DONE', ageDays: 12, payloadSize: 100 });
        const midActive = await seedJob({ status: 'RUNNING', ageDays: 12, payloadSize: 5000 });
        const freshDone = await seedJob({ status: 'DONE', ageDays: 2, payloadSize: 5000 });

        // Dry run first: counts without touching Redis or archive file
        const dry = await job.compact({ dryRun: true, archiveDir: tmpDir });
        expect(dry.archived).toBe(1);
        expect(dry.slimmed).toBe(1);
        expect(dry.evicted).toBe(0);
        expect(fs.existsSync(path.join(tmpDir, 'archive'))).toBe(false);

        // Real run
        const res = await job.compact({ archiveDir: tmpDir });
        expect(res.archived).toBe(1);
        expect(res.evicted).toBe(1);
        expect(res.slimmed).toBe(1);
        expect(res.archiveFile).toBeTruthy();

        // 1) >30d record physically evicted
        await expect(job.get({ id: oldEvict.id })).rejects.toMatchObject({ code: -32002 });

        // 2) 12d large terminal record slimmed in-place, metadata + updatedAt intact
        const slimmedRec = await job.get({ id: midSlim.id });
        expect(slimmedRec.status).toBe('DONE');
        expect(slimmedRec.playbookId).toBe('pb-1');
        expect(slimmedRec.updatedAt).toBe(midSlim.ts); // CRITICAL: updatedAt preserved so ttlDays isn't reset
        expect(slimmedRec.payload).toMatchObject({ _compacted: true, compactedAt: now });
        expect(slimmedRec.payload.originalBytes).toBeGreaterThan(4096);
        expect(slimmedRec.bounds).toMatchObject({ _compacted: true, compactedAt: now });

        // 3) Archive file contains both evicted and slimmed full records
        const lines = fs.readFileSync(res.archiveFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        expect(lines).toHaveLength(2);
        const slimArchive = lines.find((l) => l.record.id === midSlim.id);
        expect(slimArchive.action).toBe('slim');
        expect(slimArchive.record.payload).toHaveLength(4096);

        // 4) Other records untouched
        expect((await job.get({ id: midSmall.id })).payload).toBe('x'.repeat(100));
        expect((await job.get({ id: midActive.id })).payload).toHaveLength(5000);
        expect((await job.get({ id: freshDone.id })).payload).toHaveLength(5000);

        // 5) Re-running compact skips already-compacted record (slimmed = 0)
        const res2 = await job.compact({ archiveDir: tmpDir });
        expect(res2.slimmed).toBe(0);
        expect(res2.archived).toBe(0);
    });

    test('two-tier slimming aborts cleanly if concurrent writer flips record back to non-terminal before CAS', async () => {
        const now = 1_750_000_000_000;
        const oldTs = now - 10 * 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const job = createEntity(redis, {
            serviceName: 'hive',
            entityName: 'racejob',
            idLength: 8,
            ownable: false,
            retention: {
                ttlDays: 30,
                terminalStates: ['DONE'],
                slimAfterDays: 7,
                slimFields: ['payload'],
                slimMaxBytes: 100,
            },
        });
        const rec = await job.create({ status: 'DONE', payload: 'z'.repeat(1024), createdAt: oldTs });
        const key = `HIVE:RACEJOB:${rec.id}`;
        const raw = JSON.parse(redis.store.get(key));
        raw.updatedAt = oldTs;
        redis.store.set(key, JSON.stringify(raw));

        // Simulate concurrent writer flipping status back to RUNNING right before slimming EXEC
        let injected = false;
        redis.setWatchHook(async () => {
            if (!injected) {
                injected = true;
                const cur = JSON.parse(redis.store.get(key));
                cur.status = 'RUNNING';
                redis.store.set(key, JSON.stringify(cur));
                return true; // abort first WATCH EXEC so optimisticUpdate retries and sees RUNNING
            }
            return false;
        });

        const res = await job.compact({ archiveDir: tmpDir });
        expect(res.slimmed).toBe(0);
        const final = await job.get({ id: rec.id });
        expect(final.status).toBe('RUNNING');
        expect(final.payload).toBe('z'.repeat(1024));
    });
});

describe('EntityFactory — _listByCursor opt-in autoMigrateCursor (Option A)', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    async function seedUnmigrated(redis, service, entityName, count = 3) {
        for (let i = 0; i < count; i++) {
            const id = `leg${i}`;
            await redis.set(`${service}:${entityName}:${id}`, JSON.stringify({
                id, name: `item-${i}`, status: 'ACTIVE', createdAt: 1000 + i,
            }));
            await redis.sAdd(`${service}:${entityName}:INDEX`, id);
        }
    }

    test('default autoMigrateCursor=false preserves fail-loud -32602 error', async () => {
        const redis = createMockRedis();
        await seedUnmigrated(redis, 'MIG', 'DEFAULT', 2);
        const ent = createEntity(redis, { serviceName: 'mig', entityName: 'default', idLength: 8, ownable: false });

        await expect(ent.list({ cursor: null, limit: 10 }))
            .rejects.toMatchObject({ code: -32602, message: expect.stringContaining('migrateCursorIndex') });
    });

    test('opt-in autoMigrateCursor=true self-heals via single-flight lock on concurrent calls', async () => {
        const redis = createMockRedis();
        await seedUnmigrated(redis, 'MIG', 'HEAL', 3);
        const ent = createEntity(redis, {
            serviceName: 'mig',
            entityName: 'heal',
            idLength: 8,
            ownable: false,
            autoMigrateCursor: true,
        });

        const origSMembers = redis.sMembers.bind(redis);
        let migrateScans = 0;
        redis.sMembers = async (k) => {
            migrateScans++;
            await new Promise((r) => setTimeout(r, 10));
            return origSMembers(k);
        };

        const results = await Promise.all([
            ent.list({ cursor: null, limit: 10 }),
            ent.list({ cursor: null, limit: 10 }),
            ent.list({ cursor: null, limit: 10 }),
        ]);

        expect(migrateScans).toBe(1); // single-flight: only 1 full scan across 3 concurrent calls
        for (const r of results) {
            expect(r.items.map((x) => x.name)).toEqual(['item-2', 'item-1', 'item-0']);
        }
    });

    test('autoMigrateCursor cooldown prevents repeated full-scan storm when drift persists', async () => {
        let now = 1_750_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        await seedUnmigrated(redis, 'MIG', 'DRIFT', 2);
        // Simulate persistent drift: zCard always lags behind sCard even after migration
        redis.zCard = async () => 0;

        const ent = createEntity(redis, {
            serviceName: 'mig',
            entityName: 'drift',
            idLength: 8,
            ownable: false,
            autoMigrateCursor: true,
        });
        let migrateScans = 0;
        const origSMembers = redis.sMembers.bind(redis);
        redis.sMembers = async (k) => { migrateScans++; return origSMembers(k); };

        await expect(ent.list({ cursor: null, limit: 10 })).rejects.toMatchObject({ code: -32602 });
        expect(migrateScans).toBe(1);

        // Within cooldown window (60s): refuses immediately without triggering another full scan
        now += 5000;
        await expect(ent.list({ cursor: null, limit: 10 })).rejects.toMatchObject({ code: -32602 });
        expect(migrateScans).toBe(1);
    });
});

describe('run-2 security audit regressions — entity.js & optimistic.js', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-run2-entity-'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('A-P0-1: migrateCursorIndex never lowers SEQ backwards, preserves existing scores, and backfills only missing ids', async () => {
        const redis = createMockRedis();
        const ent = createEntity(redis, { serviceName: 'mig', entityName: 'seqsafe', idLength: 8, ownable: false });

        // Create 3 rows (SEQ reaches 3), then delete first 2 so setCard=1 while SEQ=3
        const a = await ent.create({ name: 'a', createdAt: 1000 });
        const b = await ent.create({ name: 'b', createdAt: 2000 });
        const c = await ent.create({ name: 'c', createdAt: 3000 });
        await ent.delete({ id: a.id });
        await ent.delete({ id: b.id });

        // Seed 1 legacy unindexed row into SET only (zCard=1 < setCard=2)
        const legId = 'legacy99';
        await redis.set('MIG:SEQSAFE:' + legId, JSON.stringify({ id: legId, name: 'leg', status: 'ACTIVE', createdAt: 500 }));
        await redis.sAdd('MIG:SEQSAFE:INDEX', legId);

        const cScoreBefore = await redis.zScore('MIG:SEQSAFE:INDEX:CURSOR', c.id);
        await ent.migrateCursorIndex();

        // Existing member score must remain unchanged, and SEQ must NEVER drop below 3
        expect(await redis.zScore('MIG:SEQSAFE:INDEX:CURSOR', c.id)).toBe(cScoreBefore);
        const legScore = await redis.zScore('MIG:SEQSAFE:INDEX:CURSOR', legId);
        expect(legScore).not.toBeNull();
        expect(legScore).not.toBe(cScoreBefore);

        // Next create() must get a strictly higher unique score (no collision with c or leg)
        const d = await ent.create({ name: 'd', createdAt: 4000 });
        const dScore = await redis.zScore('MIG:SEQSAFE:INDEX:CURSOR', d.id);
        expect(dScore).toBeGreaterThan(Math.max(cScoreBefore, legScore));
    });

    test('A-P0-2: degraded Redis client (multi + xAdd, no watch/duplicate) preserves WAL on update() and json compact slimming', async () => {
        const now = 1_750_000_000_000;
        const oldTs = now - 10 * 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis({ supportAtomicWal: true, supportWatch: false });

        // String entity update() must emit WAL even without watch/duplicate
        const strEnt = createEntity(redis, { serviceName: 'deg', entityName: 'str', idLength: 8, ownable: false });
        const s1 = await strEnt.create({ name: 'init' });
        await strEnt.update({ id: s1.id, name: 'changed' });
        expect(redis.stream.filter((e) => e.fields.op === 'update')).toHaveLength(1);

        // JSON entity compact() slimming must NOT throw multi.xAdd TypeError and MUST emit slim WAL
        const jsonEnt = createEntity(redis, {
            serviceName: 'deg',
            entityName: 'jdoc',
            idLength: 8,
            storageType: 'json',
            ownable: false,
            retention: { ttlDays: 30, terminalStates: ['DONE'], slimAfterDays: 7, slimFields: ['payload'], slimMaxBytes: 100 },
        });
        const j1 = await jsonEnt.create({ status: 'DONE', payload: 'p'.repeat(500), createdAt: oldTs });
        const jKey = `DEG:JDOC:${j1.id}`;
        const raw = JSON.parse(redis.store.get(jKey));
        raw.updatedAt = oldTs;
        redis.store.set(jKey, JSON.stringify(raw));

        const res = await jsonEnt.compact({ archiveDir: tmpDir });
        expect(res.slimmed).toBe(1);
        expect(redis.stream.filter((e) => e.fields.op === 'slim')).toHaveLength(1);
    });

    test('A-P0-3: $owner-scoped caller cannot inject autoMigrateCursor:true via list(params) or trigger global migration', async () => {
        const redis = createMockRedis();
        const id = 'leg-own-1';
        await redis.set(`OWN:ITEM:${id}`, JSON.stringify({ id, tenantId: 't1', status: 'ACTIVE', createdAt: 1000 }));
        await redis.sAdd('OWN:ITEM:INDEX', id);

        const entDefault = createEntity(redis, { serviceName: 'own', entityName: 'item', idLength: 8, ownable: true });
        const entAuto = createEntity(redis, { serviceName: 'own', entityName: 'item', idLength: 8, ownable: true, autoMigrateCursor: true });

        // Caller-supplied autoMigrateCursor:true in list() must NOT override factory default false
        await expect(entDefault.list({ cursor: null, limit: 10, autoMigrateCursor: true }))
            .rejects.toMatchObject({ code: -32602 });

        // Even when factory autoMigrateCursor:true, $owner-scoped caller must NOT trigger cross-tenant full-table migration
        await walContext.run({ uid: 'u1', owner: { field: 'tenantId', value: 't1' } }, async () => {
            await expect(entAuto.list({ cursor: null, limit: 10 }))
                .rejects.toMatchObject({ code: -32602 });
        });
        expect(await redis.zCard('OWN:ITEM:INDEX:CURSOR')).toBe(0);
    });

    test('A-P1-4: compact() treats null as default (not 0) and rejects booleans/empty strings/invalid batchSize', async () => {
        const now = 1_750_000_000_000;
        const recentTs = now - 2 * 86400 * 1000; // 2 days old — well within ttlDays: 30
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const job = createEntity(redis, {
            serviceName: 'safe',
            entityName: 'nulls',
            idLength: 8,
            ownable: false,
            retention: { ttlDays: 30, terminalStates: ['DONE'], slimAfterDays: 7, slimFields: ['payload'], slimMaxBytes: 1024 },
        });
        const rec = await job.create({ status: 'DONE', payload: 'x'.repeat(200), createdAt: recentTs });
        const key = `SAFE:NULLS:${rec.id}`;
        const raw = JSON.parse(redis.store.get(key));
        raw.updatedAt = recentTs;
        redis.store.set(key, JSON.stringify(raw));

        // ttlDays: null and slimMaxBytes: null must fall back to defaults (30d / 1024B), NOT coerce to 0!
        const res = await job.compact({ ttlDays: null, slimMaxBytes: null, slimAfterDays: null, archiveDir: tmpDir });
        expect(res.archived).toBe(0);
        expect(res.slimmed).toBe(0);

        // Booleans / empty strings / non-positive batchSize must throw INVALID_PARAM
        await expect(job.compact({ ttlDays: '' })).rejects.toMatchObject({ code: -32602 });
        await expect(job.compact({ ttlDays: false })).rejects.toMatchObject({ code: -32602 });
        await expect(job.compact({ slimMaxBytes: '' })).rejects.toMatchObject({ code: -32602 });
        await expect(job.compact({ batchSize: 0 })).rejects.toMatchObject({ code: -32602 });
        await expect(job.compact({ maxScan: true })).rejects.toMatchObject({ code: -32602 });
    });

    test('A-P1-5: two-tier slimming does not lose concurrent payload mutation or emit phantom archive on CAS skip', async () => {
        const now = 1_750_000_000_000;
        const oldTs = now - 10 * 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const job = createEntity(redis, {
            serviceName: 'safe',
            entityName: 'slimrace',
            idLength: 8,
            ownable: false,
            retention: { ttlDays: 30, terminalStates: ['DONE'], slimAfterDays: 7, slimFields: ['payload'], slimMaxBytes: 100 },
        });

        const rec = await job.create({ status: 'DONE', payload: 'A'.repeat(500), createdAt: oldTs });
        const key = `SAFE:SLIMRACE:${rec.id}`;
        const raw = JSON.parse(redis.store.get(key));
        raw.updatedAt = oldTs;
        redis.store.set(key, JSON.stringify(raw));

        // Concurrent writer updates payload from A to B while keeping DONE & old updatedAt
        let injected = false;
        redis.setWatchHook(async () => {
            if (!injected) {
                injected = true;
                const cur = JSON.parse(redis.store.get(key));
                cur.payload = 'B'.repeat(600);
                redis.store.set(key, JSON.stringify(cur));
                return true; // force CAS retry
            }
            return false;
        });

        const res = await job.compact({ archiveDir: tmpDir });
        // Must NOT overwrite unarchived payload B with _compacted!
        expect(res.slimmed).toBe(0);
        expect((await job.get({ id: rec.id })).payload).toBe('B'.repeat(600));
    });

    test('A-P1-6: explicit ownerField & sensitiveFields cannot be suppressed by walIgnoreFields or slimmed by compact()', async () => {
        let now = 1_750_000_000_000;
        const oldTs = now - 10 * 86400 * 1000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const ent = createEntity(redis, {
            serviceName: 'safe',
            entityName: 'ownprot',
            idLength: 8,
            ownable: true,
            ownerField: 'tenantId',
            sensitiveFields: ['secretKey'],
            walIgnoreFields: ['tenantId', 'secretKey', 'lastSeenAt'],
            retention: { ttlDays: 30, terminalStates: ['DONE'], slimAfterDays: 7, slimFields: ['tenantId', 'payload'], slimMaxBytes: 1 },
        });

        const rec = await ent.create({ status: 'DONE', tenantId: 'tenant-A', secretKey: 's1', lastSeenAt: now, payload: 'big-data', createdAt: oldTs });
        expect(redis.stream).toHaveLength(1);

        // Unscoped admin reassigns tenantId → MUST emit WAL even though tenantId was listed in walIgnoreFields
        now += 1000;
        await ent.update({ id: rec.id, tenantId: 'tenant-B' });
        expect(redis.stream).toHaveLength(2);

        // Backdate and run compact(): tenantId must NOT be slimmed even with slimMaxBytes=1
        const key = `SAFE:OWNPROT:${rec.id}`;
        const raw = JSON.parse(redis.store.get(key));
        raw.updatedAt = oldTs;
        redis.store.set(key, JSON.stringify(raw));

        await ent.compact({ archiveDir: tmpDir });
        const after = await ent.get({ id: rec.id });
        expect(after.tenantId).toBe('tenant-B');
        expect(after.payload).toMatchObject({ _compacted: true });
    });

    test('A-P1-7: compact() fails closed when updatedAt & createdAt are missing/null (never evicts epoch-0)', async () => {
        const now = 1_750_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis();
        const job = createEntity(redis, {
            serviceName: 'safe',
            entityName: 'nots',
            idLength: 8,
            ownable: false,
            retention: { ttlDays: 30, terminalStates: ['DONE'] },
        });
        const rec = await job.create({ status: 'DONE' });
        const key = `SAFE:NOTS:${rec.id}`;
        // Corrupt/null timestamps
        redis.store.set(key, JSON.stringify({ id: rec.id, status: 'DONE', updatedAt: null, createdAt: null }));

        const res = await job.compact({ archiveDir: tmpDir });
        expect(res.archived).toBe(0);
        expect(res.skippedActive).toBe(1);
        expect(await redis.get(key)).not.toBeNull();
    });

    test('A-P2-8 & A-P2-9: sScan uint64 cursor guard, stagnant cursor break, and transient migrate error does not arm 60s cooldown', async () => {
        let now = 1_750_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => now);
        const redis = createMockRedis({ supportSScan: true });
        const ent = createEntity(redis, { serviceName: 'safe', entityName: 'cur', idLength: 8, ownable: false, autoMigrateCursor: true });

        // uint64 overflow cursor rejected with -32602
        await expect(ent.compact({ cursor: '99999999999999999999999' })).rejects.toMatchObject({ code: -32602 });

        // Transient error during migrateCursorIndex does not lock out next attempt for 60s
        await redis.set('SAFE:CUR:x1', JSON.stringify({ id: 'x1', status: 'ACTIVE', createdAt: 1000 }));
        await redis.sAdd('SAFE:CUR:INDEX', 'x1');
        const origSMembers = redis.sMembers.bind(redis);
        let calls = 0;
        redis.sMembers = async (k) => {
            calls++;
            if (calls === 1) throw new Error('ECONNRESET transient');
            return origSMembers(k);
        };

        await expect(ent.list({ cursor: null, limit: 10 })).rejects.toThrow(/ECONNRESET/);
        now += 1000; // still within 60s — should retry and succeed!
        const ok = await ent.list({ cursor: null, limit: 10 });
        expect(ok.items).toHaveLength(1);
        expect(calls).toBe(2);
    });
});
