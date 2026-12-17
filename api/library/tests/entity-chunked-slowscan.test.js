/**
 * Hermetic tests for library/entity.js chunked multiGet/readManyData,
 * event-loop yielding between chunks, and rate-limited [entity:slow-scan] warning.
 *
 * Feedback: docs/feedback/2026-12-11-peer-timeout-token-and-entity-slow-scan.md
 */
const createEntity = require('../entity');
const clock = require('../clock');
const { STATUS } = require('../constants');

function makeMockRedis(items) {
    const store = new Map();
    const index = new Set();
    const zset = new Map();
    let seq = 0;

    for (const item of items) {
        const key = `TESTSVC:BIG:${item.id}`;
        store.set(key, JSON.stringify(item));
        index.add(item.id);
        zset.set(item.id, ++seq);
    }

    const mGetBatchSizes = [];

    return {
        mGetBatchSizes,
        async sMembers() { return [...index]; },
        async sCard() { return index.size; },
        async zCard() { return zset.size; },
        async zRange(_key, _upper, _lower, opts = {}) {
            const ordered = [...zset.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
            const count = opts.LIMIT?.count || ordered.length;
            return ordered.slice(0, count);
        },
        async zScore(_key, id) { return zset.get(id) ?? null; },
        async mGet(keys) {
            mGetBatchSizes.push(keys.length);
            return keys.map((k) => (store.has(k) ? store.get(k) : null));
        },
    };
}

describe('library/entity.js — chunked multiGet & slow-scan warning', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('multiGet chunks >500 keys into <=500 batches, yields event loop, and preserves exact ordering & pagination', async () => {
        const total = 1200;
        const rows = Array.from({ length: total }, (_, i) => ({
            id: `row_${String(i).padStart(4, '0')}`,
            status: i % 3 === 0 ? STATUS.ACTIVE : 'ARCHIVED',
            createdAt: 1_700_000_000_000 + i * 1000,
        }));
        const redis = makeMockRedis(rows);
        const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });

        let timerInterleaved = false;
        const interleaveCheck = new Promise((resolve) => {
            setImmediate(() => {
                timerInterleaved = true;
                resolve();
            });
        });

        const res = await entity.list({ status: STATUS.ACTIVE, limit: 10, offset: 5 });
        await interleaveCheck;

        // 1200 keys MUST be split into 3 chunks: [500, 500, 200]
        expect(redis.mGetBatchSizes).toEqual([500, 500, 200]);
        expect(timerInterleaved).toBe(true);
        expect(res.total).toBe(400); // every 3rd row of 1200
        expect(res.items).toHaveLength(10);
        expect(res.truncated).toBe(true);
        // Newest-first ordering preserved across chunks (highest active index is 1197, offset 5 -> 1197 - 5*3 = 1182)
        expect(res.items[0].id).toBe('row_1182');
        expect(res.items[9].id).toBe('row_1155');
    });

    test('legacy list() >= 2000 ids emits rate-limited [entity:slow-scan] warning; cursor mode stays silent', async () => {
        const rows = Array.from({ length: 2050 }, (_, i) => ({
            id: `r_${i}`,
            status: STATUS.ACTIVE,
            createdAt: 1_700_000_000_000 + i,
        }));
        const redis = makeMockRedis(rows);
        const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });

        let fakeNow = 1_700_000_000_000;
        jest.spyOn(clock, 'now').mockImplementation(() => fakeNow);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        // Cursor mode MUST NOT emit slow-scan warning
        const curRes = await entity.list({ cursor: null, limit: 5 });
        expect(curRes.items).toHaveLength(5);
        expect(warnSpy).not.toHaveBeenCalled();

        // First legacy scan >= 2000 emits warning
        await entity.list({ limit: 5 });
        const slowWarns = () => warnSpy.mock.calls.filter((args) => args.some((a) => String(a).includes('[entity:slow-scan]')));
        expect(slowWarns()).toHaveLength(1);

        // Second legacy scan within 60s is rate-limited (no duplicate warning)
        fakeNow += 30_000;
        await entity.list({ limit: 5 });
        expect(slowWarns()).toHaveLength(1);

        // Third legacy scan after 60s emits again
        fakeNow += 31_000;
        await entity.list({ limit: 5 });
        expect(slowWarns()).toHaveLength(2);
    });

    test('run-2 B-P1-2 & B-P2-1: negative/boolean/invalid batchSize falls through to paginated multiGet (no step=1 amplification); clock.now()===0 still rate-limits', async () => {
        const rows = Array.from({ length: 60 }, (_, i) => ({
            id: `b_${i}`,
            status: STATUS.ACTIVE,
            createdAt: 1_700_000_000_000 + i,
        }));
        const redis = makeMockRedis(rows);
        const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });

        // Negative batchSize MUST NOT degrade to step=1 or bypass limit
        const resNeg = await entity.list({ batchSize: -10, limit: 5 });
        expect(resNeg.items).toHaveLength(5);
        expect(redis.mGetBatchSizes).toEqual([60]);

        // Boolean batchSize MUST NOT degrade to step=1 or bypass limit
        redis.mGetBatchSizes.length = 0;
        const resBool = await entity.list({ batchSize: true, limit: 5 });
        expect(resBool.items).toHaveLength(5);
        expect(redis.mGetBatchSizes).toEqual([60]);

        // clock.now() === 0 still enforces 60s rate limit on slow-scan warning
        const bigRows = Array.from({ length: 2005 }, (_, i) => ({
            id: `z_${i}`,
            status: STATUS.ACTIVE,
            createdAt: i,
        }));
        const bigRedis = makeMockRedis(bigRows);
        const bigEntity = createEntity(bigRedis, { serviceName: 'testsvc', entityName: 'big' });
        jest.spyOn(clock, 'now').mockImplementation(() => 0);
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

        await bigEntity.list({ limit: 1 });
        await bigEntity.list({ limit: 1 });
        const slowWarns = warnSpy.mock.calls.filter((args) => args.some((a) => String(a).includes('[entity:slow-scan]')));
        expect(slowWarns).toHaveLength(1);
    });
});
