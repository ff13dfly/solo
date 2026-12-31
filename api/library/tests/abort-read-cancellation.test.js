/**
 * Opt-in read cancellation (library/abort.js) — wired into the read-only list paths of
 * library/entity.js, apps/fulfillment (instance.list) and apps/storage (asset.list keyword scan).
 *
 * Pins:
 *   1. a real, aborted AbortSignal stops the loop at the next chunk boundary with
 *      { code: -32007, aborted: true } and issues no further Redis reads;
 *   2. no signal / a forged plain object ({ aborted: true } from JSON params) never aborts;
 *   3. write/maintenance paths do not observe the signal (run-to-completion preserved).
 */
jest.mock('worker_threads', () => {
    const { EventEmitter } = require('events');
    class FakeWorker extends EventEmitter { postMessage() {} }
    return { Worker: FakeWorker };
});

const { throwIfAborted, isAborted, ABORTED_CODE } = require('../abort');
const createEntity = require('../entity');
const { STATUS } = require('../constants');
const { createInstanceIndexManager } = require('../../apps/fulfillment/logic/instance-index');
const createAssetLogic = require('../../apps/storage/logic/asset');
const { makeFakeRedis } = require('../../apps/storage/tests/utils/fake-redis');

const ABORTED = { code: ABORTED_CODE, aborted: true };

describe('library/abort.js', () => {
    test('throws only for a real, aborted AbortSignal', () => {
        const ac = new AbortController();
        expect(() => throwIfAborted(ac.signal)).not.toThrow();
        ac.abort();
        expect(() => throwIfAborted(ac.signal)).toThrow();
        try { throwIfAborted(ac.signal); } catch (e) { expect(e).toMatchObject(ABORTED); }
        expect(ABORTED_CODE).toBe(-32007);
    });

    test('ignores undefined / null / forged plain objects (JSON params cannot forge a signal)', () => {
        for (const v of [undefined, null, {}, { aborted: true }, JSON.parse('{"aborted":true}'), 'aborted', 1]) {
            expect(() => throwIfAborted(v)).not.toThrow();
            expect(isAborted(v)).toBe(false);
        }
    });
});

// ── entity ──────────────────────────────────────────────────────────────────────────────

function makeEntityRedis(n, onMGet) {
    const store = new Map();
    const index = new Set();
    const zset = new Map();
    for (let i = 0; i < n; i++) {
        const id = `row_${String(i).padStart(5, '0')}`;
        store.set(`TESTSVC:BIG:${id}`, JSON.stringify({ id, status: STATUS.ACTIVE, createdAt: 1_700_000_000_000 + i }));
        index.add(id);
        zset.set(id, i + 1);
    }
    const mGetCalls = [];
    return {
        mGetCalls,
        async sMembers() { return [...index]; },
        async sCard() { return index.size; },
        async zCard() { return zset.size; },
        async zRange(_key, _upper, _lower, opts = {}) {
            const ordered = [...zset.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
            return ordered.slice(0, opts.LIMIT?.count || ordered.length);
        },
        async zScore(_key, id) { return zset.get(id) ?? null; },
        async mGet(keys) {
            mGetCalls.push(keys.length);
            const out = keys.map((k) => (store.has(k) ? store.get(k) : null));
            if (onMGet) onMGet(mGetCalls.length);
            return out;
        },
    };
}

describe('entity read paths honor an opt-in AbortSignal', () => {
    test('list() (legacy offset path → multiGet) stops after the first chunk once aborted', async () => {
        const ac = new AbortController();
        const redis = makeEntityRedis(1200, (n) => { if (n === 1) ac.abort(); });
        const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });
        await expect(entity.list({ limit: 10, signal: ac.signal })).rejects.toMatchObject(ABORTED);
        expect(redis.mGetCalls).toEqual([500]);
    });

    test('list({ batchSize }) stops between batches once aborted', async () => {
        const ac = new AbortController();
        const redis = makeEntityRedis(1200, (n) => { if (n === 1) ac.abort(); });
        const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });
        await expect(entity.list({ batchSize: 500, signal: ac.signal })).rejects.toMatchObject(ABORTED);
        expect(redis.mGetCalls).toEqual([500]);
    });

    test('listAll() (cursor path → readManyData) stops between chunks once aborted', async () => {
        const ac = new AbortController();
        const redis = makeEntityRedis(1200, (n) => { if (n === 1) ac.abort(); });
        const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });
        await expect(entity.listAll({ pageSize: 1000, signal: ac.signal })).rejects.toMatchObject(ABORTED);
        expect(redis.mGetCalls).toEqual([500]);
    });

    test('an already-aborted signal does no Redis reads at all', async () => {
        const ac = new AbortController();
        ac.abort();
        const redis = makeEntityRedis(10);
        const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });
        await expect(entity.list({ signal: ac.signal })).rejects.toMatchObject(ABORTED);
        await expect(entity.multiGet({ ids: ['row_00001'], signal: ac.signal })).rejects.toMatchObject(ABORTED);
        expect(redis.mGetCalls).toEqual([]);
    });

    test('no signal and forged { aborted: true } both read to completion (backward compatible)', async () => {
        for (const signal of [undefined, { aborted: true }]) {
            const redis = makeEntityRedis(1200);
            const entity = createEntity(redis, { serviceName: 'testsvc', entityName: 'big' });
            const res = await entity.list({ limit: 10, signal });
            expect(res.total).toBe(1200);
            expect(redis.mGetCalls).toEqual([500, 500, 200]);
        }
    });
});

// ── fulfillment ─────────────────────────────────────────────────────────────────────────

describe('fulfillment instance-index read path honors the signal; reindex helpers do not need one', () => {
    function makeIndexRedis(n, onMGet) {
        const kv = new Map();
        for (let i = 0; i < n; i++) kv.set(`FULFILLMENT:INSTANCE:FL-${i}`, JSON.stringify({ id: `FL-${i}` }));
        const calls = [];
        return {
            calls,
            async mGet(keys) {
                calls.push(keys.length);
                const out = keys.map((k) => kv.get(k) ?? null);
                if (onMGet) onMGet(calls.length);
                return out;
            },
        };
    }
    const config = { redis: { instancePrefix: 'FULFILLMENT:INSTANCE:', instanceIndex: 'FULFILLMENT:INSTANCE:INDEX' } };
    const ids = Array.from({ length: 1200 }, (_, i) => `FL-${i}`);

    test('readInstancesChunked(ids, { signal }) stops after the first chunk once aborted', async () => {
        const ac = new AbortController();
        const redis = makeIndexRedis(1200, (n) => { if (n === 1) ac.abort(); });
        const mgr = createInstanceIndexManager({ redis, config, loadProfile: async () => null, logger: console });
        await expect(mgr.readInstancesChunked(ids, { signal: ac.signal })).rejects.toMatchObject(ABORTED);
        expect(redis.calls).toEqual([500]);
    });

    test('readInstancesChunked(ids) without a signal (reindex call shape) always completes', async () => {
        const redis = makeIndexRedis(1200);
        const mgr = createInstanceIndexManager({ redis, config, loadProfile: async () => null, logger: console });
        const rows = await mgr.readInstancesChunked(ids);
        expect(rows).toHaveLength(1200);
        expect(redis.calls).toEqual([500, 500, 200]);
    });
});

// ── storage ─────────────────────────────────────────────────────────────────────────────

describe('storage.asset.list keyword scan honors ctx.signal', () => {
    const testConfig = {
        serviceName: 'storage-test',
        idLengths: { asset: 8 },
        redis: {
            assetPrefix: 'STORAGE:ASSET:',
            sha256Prefix: 'STORAGE:SHA256:',
            assetIdSortedSet: 'STORAGE:ASSETS:SORTED',
            assetByOwnerPrefix: 'STORAGE:ASSETS:BY_OWNER:',
            assetPublicSortedSet: 'STORAGE:ASSETS:PUBLIC',
            assetInternalSortedSet: 'STORAGE:ASSETS:INTERNAL',
            assetVisibilityIndexReadyKey: 'STORAGE:ASSETS:VISIBILITY_INDEX_READY',
            sha256RefcountPrefix: 'STORAGE:SHA256:REFCOUNT:',
        },
        storage: { thumbnails: { mode: 'off' }, defaultVisibility: 'internal' },
        thumbnails: { sizes: {} },
    };
    const store = { async put() {}, async get() { return null; }, async exists() { return false; }, async deleteMany() {}, resolveUrl: (k) => `http://oss.local/${k}` };

    async function seed(n) {
        const redis = makeFakeRedis();
        for (let i = 0; i < n; i++) {
            const id = `asset${String(i).padStart(4, '0')}`;
            await redis.set(`STORAGE:ASSET:${id}`, JSON.stringify({ id, originalName: `f${i}.txt`, sha256: `${String(i).padStart(8, '0')}${'a'.repeat(56)}`, visibility: 'public', createdAt: new Date(1_700_000_000_000 + i).toISOString() }));
            await redis.zAdd('STORAGE:ASSETS:SORTED', { score: 1_700_000_000_000 + i, value: id });
        }
        const realMGet = redis.mGet.bind(redis);
        redis.mGetCalls = 0;
        return { redis, wrap(onMGet) { redis.mGet = async (keys) => { redis.mGetCalls += 1; const r = await realMGet(keys); onMGet(redis.mGetCalls); return r; }; } };
    }

    test('stops after the first 200-row chunk once aborted', async () => {
        const { redis, wrap } = await seed(450);
        const ac = new AbortController();
        wrap((n) => { if (n === 1) ac.abort(); });
        const asset = createAssetLogic(redis, testConfig, store);
        await expect(asset.list({ keyword: 'no-such-name' }, { user: 'uid-root', permit: 'admin', signal: ac.signal }))
            .rejects.toMatchObject(ABORTED);
        expect(redis.mGetCalls).toBe(1);
    });

    test('without a signal the scan walks every chunk', async () => {
        const { redis, wrap } = await seed(450);
        wrap(() => {});
        const asset = createAssetLogic(redis, testConfig, store);
        const res = await asset.list({ keyword: 'f449' }, { user: 'uid-root', permit: 'admin' });
        expect(res.total).toBe(1);
        expect(redis.mGetCalls).toBe(3);
    });
});
