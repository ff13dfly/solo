/**
 * Hermetic unit tests for `api/library/lock.js` (distributed lock & claimOnce).
 */

const {
    acquireLock,
    releaseLock,
    extendLock,
    withLock,
    claimOnce,
    normalizeLockKey,
    RELEASE_LOCK_LUA,
    EXTEND_LOCK_LUA,
} = require('../lock');

function makeFakeRedis({ withEval = true } = {}) {
    const store = new Map(); // key -> { value, expiresAt }
    const now = () => Date.now();
    const isAlive = (key) => {
        const entry = store.get(key);
        if (!entry) return false;
        if (entry.expiresAt !== null && entry.expiresAt <= now()) {
            store.delete(key);
            return false;
        }
        return true;
    };

    const client = {
        _store: store,
        expireKey(key) {
            store.delete(key);
        },
        async get(key) {
            if (!isAlive(key)) return null;
            return store.get(key).value;
        },
        async set(key, value, opts = {}) {
            if (opts.NX && isAlive(key)) return null;
            let expiresAt = null;
            if (opts.PX) expiresAt = now() + opts.PX;
            else if (opts.EX) expiresAt = now() + opts.EX * 1000;
            store.set(key, { value: String(value), expiresAt });
            return 'OK';
        },
        async del(key) {
            return store.delete(key) ? 1 : 0;
        },
        async pExpire(key, ttlMs) {
            if (!isAlive(key)) return 0;
            store.get(key).expiresAt = now() + ttlMs;
            return 1;
        },
    };

    if (withEval) {
        client.eval = async (script, { keys = [], arguments: args = [] } = {}) => {
            const k = keys[0];
            if (script === RELEASE_LOCK_LUA) {
                if (!isAlive(k)) return 0;
                if (store.get(k).value === args[0]) {
                    store.delete(k);
                    return 1;
                }
                return 0;
            }
            if (script === EXTEND_LOCK_LUA) {
                if (!isAlive(k)) return 0;
                if (store.get(k).value === args[0]) {
                    store.get(k).expiresAt = now() + Number(args[1]);
                    return 1;
                }
                return 0;
            }
            throw new Error('Unexpected Lua script');
        };
    }

    return client;
}

describe('library/lock.js', () => {
    test('normalizeLockKey validates input and prefixes optional serviceName', () => {
        expect(normalizeLockKey('slot:abc')).toBe('slot:abc');
        expect(normalizeLockKey('slot:abc', 'content')).toBe('CONTENT:LOCK:slot:abc');
        expect(normalizeLockKey('CONTENT:LOCK:slot:abc', 'content')).toBe('CONTENT:LOCK:CONTENT:LOCK:slot:abc');

        expect(() => normalizeLockKey('')).toThrow(/non-empty/);
        expect(() => normalizeLockKey('bad key')).toThrow(/invalid characters/);
        expect(() => normalizeLockKey('bad*key')).toThrow(/invalid characters/);
        expect(() => normalizeLockKey('bad\nkey')).toThrow(/invalid characters/);
        expect(() => normalizeLockKey('a'.repeat(300))).toThrow(/maximum length/);
    });

    test('acquireLock / releaseLock uses unique tokens and prevents stale holder from deleting new holder lock', async () => {
        const redis = makeFakeRedis({ withEval: true });

        const lockA = await acquireLock(redis, 'job:1', 5000, { serviceName: 'content' });
        expect(lockA.acquired).toBe(true);
        expect(lockA.key).toBe('CONTENT:LOCK:job:1');
        expect(lockA.token).toMatch(/^[0-9a-f]{32}$/);

        // Concurrent caller fails while lockA holds it
        const busy = await acquireLock(redis, 'job:1', 5000, { serviceName: 'content' });
        expect(busy.acquired).toBe(false);

        // Simulate lockA TTL expiring and lockB acquiring the same key
        redis.expireKey(lockA.key);
        const lockB = await acquireLock(redis, 'job:1', 5000, { serviceName: 'content' });
        expect(lockB.acquired).toBe(true);
        expect(lockB.token).not.toBe(lockA.token);

        // Slow holder A attempts to release -> MUST NOT delete lockB!
        expect(await lockA.release()).toBe(false);
        expect(await redis.get(lockB.key)).toBe(lockB.token);

        // Holder B releases its own lock cleanly
        expect(await lockB.release()).toBe(true);
        expect(await redis.get(lockB.key)).toBeNull();
    });

    test('extendLock succeeds only for current token owner (both Lua and fallback paths)', async () => {
        for (const withEval of [true, false]) {
            const redis = makeFakeRedis({ withEval });
            const lease = await acquireLock(redis, 'extend:1', 1000);
            expect(lease.acquired).toBe(true);
            expect(await lease.extend(5000)).toBe(true);
            expect(await extendLock(redis, lease.key, 'wrong-token', 5000)).toBe(false);
            expect(await releaseLock(redis, lease.key, 'wrong-token')).toBe(false);
            expect(await lease.release()).toBe(true);
        }
    });

    test('withLock executes fn, releases on normal return and exception, supports onBusy skip/throw and retries', async () => {
        const redis = makeFakeRedis();

        const res = await withLock(redis, 'res:1', 2000, async (ctx) => {
            expect(ctx.token).toMatch(/^[0-9a-f]{32}$/);
            // Nested competing call with onBusy='throw' fails with LOCK_BUSY
            await expect(withLock(redis, 'res:1', 2000, async () => 'nope'))
                .rejects.toMatchObject({ code: 'LOCK_BUSY' });
            // Nested competing call with onBusy='skip' returns { acquired: false }
            const skipped = await withLock(redis, 'res:1', 2000, async () => 'nope', { onBusy: 'skip' });
            expect(skipped).toEqual({ acquired: false, result: undefined });
            return 42;
        });
        expect(res).toBe(42);
        expect(await redis.get('res:1')).toBeNull();

        // Releases lock even when fn throws
        await expect(withLock(redis, 'res:2', 2000, async () => {
            throw new Error('boom');
        })).rejects.toThrow('boom');
        expect(await redis.get('res:2')).toBeNull();

        // Retries succeed once holder releases
        const holder = await acquireLock(redis, 'res:3', 2000);
        setTimeout(() => { holder.release(); }, 25);
        const retried = await withLock(redis, 'res:3', 2000, async () => 'ok', {
            retries: 5,
            retryDelayMs: 15,
            onBusy: 'skip',
        });
        expect(retried).toEqual({ acquired: true, result: 'ok' });
    });

    test('withLock autoExtend keeps the lease alive past ttlMs while fn runs, then stops and releases', async () => {
        const redis = makeFakeRedis();
        let heldAtEnd = null;
        const res = await withLock(redis, 'long:1', 150, async () => {
            await new Promise((r) => setTimeout(r, 400)); // > 2.5 × ttl
            heldAtEnd = await redis.get('long:1');        // would be null without renewal
            return 'done';
        }, { autoExtend: true });
        expect(res).toBe('done');
        expect(heldAtEnd).toMatch(/^[0-9a-f]{32}$/);
        expect(await redis.get('long:1')).toBeNull();     // released, heartbeat cleared

        // Without autoExtend the same job outlives its lease (documents why reindex needs it).
        let heldWithout = 'unset';
        await withLock(redis, 'long:2', 150, async () => {
            await new Promise((r) => setTimeout(r, 400));
            heldWithout = await redis.get('long:2');
        });
        expect(heldWithout).toBeNull();
    });

    test('fail-closed: Redis errors propagate instead of silently granting lock', async () => {
        const brokenRedis = {
            set: async () => { throw new Error('ECONNREFUSED'); },
        };
        await expect(acquireLock(brokenRedis, 'k1', 2000)).rejects.toThrow('ECONNREFUSED');
        await expect(withLock(brokenRedis, 'k1', 2000, async () => 'never')).rejects.toThrow('ECONNREFUSED');
        await expect(claimOnce(brokenRedis, 'evt:1', 60)).rejects.toThrow('ECONNREFUSED');
    });

    test('claimOnce deduplicates within TTL and validates key & ttlSec', async () => {
        const redis = makeFakeRedis();
        expect(await claimOnce(redis, 'evt:123', 60, { serviceName: 'content' })).toBe(true);
        expect(await claimOnce(redis, 'evt:123', 60, { serviceName: 'content' })).toBe(false);
        expect(await redis.get('CONTENT:ONCE:evt:123')).toBe('1');

        await expect(claimOnce(redis, 'evt:123', 0)).rejects.toMatchObject({ code: 'INVALID_LOCK_TTL' });
        await expect(claimOnce(redis, 'evt:123', 1.5)).rejects.toMatchObject({ code: 'INVALID_LOCK_TTL' });
        await expect(claimOnce(redis, 'evt bad', 60)).rejects.toMatchObject({ code: 'INVALID_LOCK_KEY' });
    });
});
