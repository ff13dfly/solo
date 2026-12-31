/**
 * Distributed Mutual-Exclusion Lock & Idempotent Claim Primitive (`api/library/lock.js`)
 *
 * Replaces ad-hoc bare `redis.set(key, '1', { NX: true, EX })` + `redis.del(key)`
 * patterns across SOLO services and consumers.
 *
 * Guarantees:
 *   1. Unique per-acquisition cryptographic owner token (`randomBytes(16)`).
 *   2. Atomic Lua compare-and-del release — a slow holder whose TTL expired can NEVER
 *      delete a newer holder's lock.
 *   3. Atomic Lua compare-and-pexpire lease renewal (`extendLock`).
 *   4. Fail-closed on Redis errors (never degrades a lock failure into `acquired: true`).
 *   5. Strict key hygiene (rejects whitespace, wildcards, control chars, oversize keys).
 */

const crypto = require('crypto');

const MIN_TTL_MS = 100;
const MAX_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MIN_ONCE_TTL_SEC = 1;
const MAX_ONCE_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const MAX_KEY_LEN = 256;
const MAX_RETRIES = 100;
const MAX_RETRY_DELAY_MS = 10_000;
const DEFAULT_MAX_WAIT_MS = 30_000;
const HARD_MAX_WAIT_MS = 60_000;
const UNSAFE_KEY_RE = /[\s*?\x00-\x1f\x7f]/;
const SAFE_SERVICE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const RELEASE_LOCK_LUA = [
    'if redis.call("GET", KEYS[1]) == ARGV[1] then',
    '  return redis.call("DEL", KEYS[1])',
    'end',
    'return 0',
].join('\n');

const EXTEND_LOCK_LUA = [
    'if redis.call("GET", KEYS[1]) == ARGV[1] then',
    '  return redis.call("PEXPIRE", KEYS[1], ARGV[2])',
    'end',
    'return 0',
].join('\n');

function assertValidRedis(redis) {
    if (!redis || typeof redis.set !== 'function') {
        const err = new Error('lock: valid Redis client with set() is required');
        err.code = 'INVALID_REDIS';
        throw err;
    }
}

function normalizeLockKey(key, serviceName = '') {
    if (typeof key !== 'string' || !key.trim()) {
        const err = new Error('lock: key must be a non-empty string');
        err.code = 'INVALID_LOCK_KEY';
        throw err;
    }
    const clean = key.trim();
    if (clean.length > MAX_KEY_LEN || UNSAFE_KEY_RE.test(clean)) {
        const err = new Error('lock: key contains invalid characters or exceeds maximum length');
        err.code = 'INVALID_LOCK_KEY';
        throw err;
    }
    if (!serviceName) return clean;
    if (typeof serviceName !== 'string' || !SAFE_SERVICE_RE.test(serviceName.trim())) {
        const err = new Error('lock: serviceName must be a valid identifier');
        err.code = 'INVALID_LOCK_KEY';
        throw err;
    }
    const prefix = `${serviceName.trim().toUpperCase()}:LOCK:`;
    const full = `${prefix}${clean}`;
    if (full.length > MAX_KEY_LEN) {
        const err = new Error('lock: prefixed key exceeds maximum length');
        err.code = 'INVALID_LOCK_KEY';
        throw err;
    }
    return full;
}

function normalizeTtlMs(ttlMs) {
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || !Number.isInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
        const err = new Error(`lock: ttlMs must be an integer between ${MIN_TTL_MS} and ${MAX_TTL_MS}`);
        err.code = 'INVALID_LOCK_TTL';
        throw err;
    }
    return ttlMs;
}

function normalizeOnceTtlSec(ttlSec) {
    if (typeof ttlSec !== 'number' || !Number.isFinite(ttlSec) || !Number.isInteger(ttlSec) || ttlSec < MIN_ONCE_TTL_SEC || ttlSec > MAX_ONCE_TTL_SEC) {
        const err = new Error(`claimOnce: ttlSec must be an integer between ${MIN_ONCE_TTL_SEC} and ${MAX_ONCE_TTL_SEC}`);
        err.code = 'INVALID_LOCK_TTL';
        throw err;
    }
    return ttlSec;
}

function sleep(ms, { unref = false } = {}) {
    return new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (unref && t && typeof t.unref === 'function') t.unref();
    });
}

/**
 * Release a lock ONLY if its stored value still equals `token`.
 * @returns {Promise<boolean>} true if this caller's lock was deleted, false if expired/re-acquired by another holder.
 */
async function releaseLock(redis, key, token) {
    assertValidRedis(redis);
    const fullKey = normalizeLockKey(key);
    if (typeof token !== 'string' || !token) return false;

    if (typeof redis.eval === 'function') {
        const res = await redis.eval(RELEASE_LOCK_LUA, {
            keys: [fullKey],
            arguments: [token],
        });
        return Number(res) === 1;
    }

    // Fallback for minimal Map-backed fake Redis in unit tests lacking `.eval`
    if (typeof redis.get === 'function' && typeof redis.del === 'function') {
        const current = await redis.get(fullKey);
        if (current !== token) return false;
        const deleted = await redis.del(fullKey);
        return Number(deleted) > 0;
    }
    return false;
}

/**
 * Extend a lock's TTL ONLY if its stored value still equals `token`.
 * @returns {Promise<boolean>} true if TTL was refreshed, false if lock was lost.
 */
async function extendLock(redis, key, token, ttlMs) {
    assertValidRedis(redis);
    const fullKey = normalizeLockKey(key);
    const safeTtlMs = normalizeTtlMs(ttlMs);
    if (typeof token !== 'string' || !token) return false;

    if (typeof redis.eval === 'function') {
        const res = await redis.eval(EXTEND_LOCK_LUA, {
            keys: [fullKey],
            arguments: [token, String(safeTtlMs)],
        });
        return Number(res) === 1;
    }

    if (typeof redis.get === 'function' && typeof redis.pExpire === 'function') {
        const current = await redis.get(fullKey);
        if (current !== token) return false;
        const ok = await redis.pExpire(fullKey, safeTtlMs);
        return Boolean(ok);
    }
    if (typeof redis.get === 'function' && typeof redis.expire === 'function') {
        const current = await redis.get(fullKey);
        if (current !== token) return false;
        const ok = await redis.expire(fullKey, Math.max(1, Math.ceil(safeTtlMs / 1000)));
        return Boolean(ok);
    }
    return false;
}

/**
 * Attempt to acquire an exclusive distributed lock (fail-closed on Redis errors).
 *
 * @param {object} redis
 * @param {string} key
 * @param {number} ttlMs
 * @param {object} [opts]
 * @param {string} [opts.serviceName] - Optional prefix (`${SERVICE}:LOCK:${key}`)
 * @param {number} [opts.retries=0]   - Retry attempts when lock is busy (0..100)
 * @param {number} [opts.retryDelayMs=50]
 * @param {number} [opts.maxRetryDelayMs=1000]
 */
async function acquireLock(redis, key, ttlMs, opts = {}) {
    assertValidRedis(redis);
    const fullKey = normalizeLockKey(key, opts.serviceName || '');
    const safeTtlMs = normalizeTtlMs(ttlMs);
    const retries = Math.min(MAX_RETRIES, Math.max(0, Math.trunc(Number(opts.retries) || 0)));
    const baseDelay = Math.min(MAX_RETRY_DELAY_MS, Math.max(5, Math.trunc(Number(opts.retryDelayMs) || 50)));
    const maxDelay = Math.min(MAX_RETRY_DELAY_MS, Math.max(baseDelay, Math.trunc(Number(opts.maxRetryDelayMs) || 1000)));
    const rawMaxWait = typeof opts.maxWaitMs === 'number' && Number.isFinite(opts.maxWaitMs) && opts.maxWaitMs > 0
        ? Math.trunc(opts.maxWaitMs)
        : DEFAULT_MAX_WAIT_MS;
    const maxWaitMs = Math.min(HARD_MAX_WAIT_MS, Math.max(baseDelay, rawMaxWait));
    const startedAt = Date.now();

    const token = crypto.randomBytes(16).toString('hex');

    for (let attempt = 0; attempt <= retries; attempt++) {
        const res = await redis.set(fullKey, token, { NX: true, PX: safeTtlMs });
        if (res === 'OK' || res === true) {
            return {
                acquired: true,
                key: fullKey,
                token,
                ttlMs: safeTtlMs,
                release: () => releaseLock(redis, fullKey, token),
                extend: (nextTtlMs = safeTtlMs) => extendLock(redis, fullKey, token, nextTtlMs),
            };
        }
        if (attempt < retries) {
            const elapsed = Date.now() - startedAt;
            const remaining = maxWaitMs - elapsed;
            if (remaining <= 0) break;
            const backoff = Math.min(maxDelay, baseDelay * (2 ** Math.min(attempt, 10)));
            const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(backoff * 0.25)));
            await sleep(Math.min(remaining, backoff + jitter), { unref: opts.unref === true });
        }
    }

    return {
        acquired: false,
        key: fullKey,
        token: null,
        ttlMs: safeTtlMs,
        release: async () => false,
        extend: async () => false,
    };
}

/**
 * Execute `fn` under an exclusive distributed Redis lock with guaranteed owner-checked release.
 *
 * @param {object} redis
 * @param {string} key
 * @param {number} ttlMs
 * @param {Function} fn - Called with `{ key, token, ttlMs, extend }`
 * @param {object} [opts]
 * @param {'throw'|'skip'} [opts.onBusy='throw']
 * @param {string} [opts.serviceName]
 * @param {number} [opts.retries=0]
 * @param {number} [opts.retryDelayMs=50]
 * @param {number} [opts.maxRetryDelayMs=1000]
 * @param {boolean} [opts.autoExtend=false] - Renew the lease every ttlMs/3 while `fn` runs, so a
 *        long maintenance job (index rebuild, backfill) never outlives its lock and lets a second
 *        runner in. The timer is unref'd and always cleared before release.
 */
async function withLock(redis, key, ttlMs, fn, opts = {}) {
    if (typeof fn !== 'function') {
        const err = new Error('lock: fn must be a function');
        err.code = 'INVALID_LOCK_FN';
        throw err;
    }
    const onBusy = opts.onBusy === 'skip' ? 'skip' : 'throw';
    const lease = await acquireLock(redis, key, ttlMs, opts);

    if (!lease.acquired) {
        if (onBusy === 'skip') {
            return { acquired: false, result: undefined };
        }
        const err = new Error(`lock: resource busy (${lease.key})`);
        err.code = 'LOCK_BUSY';
        err.lockKey = lease.key;
        throw err;
    }

    let heartbeat = null;
    if (opts.autoExtend === true) {
        // Renew well before expiry; floor of 25ms keeps tiny test TTLs (< 300ms) renewing in time.
        const everyMs = Math.max(25, Math.floor(lease.ttlMs / 3));
        heartbeat = setInterval(() => {
            lease.extend(lease.ttlMs).catch(() => false);
        }, everyMs);
        if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();
    }

    try {
        const result = await fn({
            key: lease.key,
            token: lease.token,
            ttlMs: lease.ttlMs,
            extend: lease.extend,
        });
        return onBusy === 'skip' ? { acquired: true, result } : result;
    } finally {
        if (heartbeat) clearInterval(heartbeat);
        await lease.release().catch(() => false);
    }
}

/**
 * Short-lived idempotent consumption gate (`SET key '1' NX EX ttlSec`).
 * Returns `true` for the first caller within `ttlSec`, `false` for duplicates.
 * Fail-closed: Redis errors propagate instead of returning `true`.
 *
 * @param {object} redis
 * @param {string} key
 * @param {number} ttlSec
 * @param {object} [opts]
 * @param {string} [opts.serviceName] - Optional prefix (`${SERVICE}:ONCE:${key}`)
 * @returns {Promise<boolean>}
 */
async function claimOnce(redis, key, ttlSec, opts = {}) {
    assertValidRedis(redis);
    const safeTtlSec = normalizeOnceTtlSec(ttlSec);
    if (typeof key !== 'string' || !key.trim()) {
        const err = new Error('claimOnce: key must be a non-empty string');
        err.code = 'INVALID_LOCK_KEY';
        throw err;
    }
    const clean = key.trim();
    if (clean.length > MAX_KEY_LEN || UNSAFE_KEY_RE.test(clean)) {
        const err = new Error('claimOnce: key contains invalid characters or exceeds maximum length');
        err.code = 'INVALID_LOCK_KEY';
        throw err;
    }
    let fullKey = clean;
    if (opts.serviceName) {
        if (typeof opts.serviceName !== 'string' || !SAFE_SERVICE_RE.test(opts.serviceName.trim())) {
            const err = new Error('claimOnce: serviceName must be a valid identifier');
            err.code = 'INVALID_LOCK_KEY';
            throw err;
        }
        const prefix = `${opts.serviceName.trim().toUpperCase()}:ONCE:`;
        fullKey = `${prefix}${clean}`;
        if (fullKey.length > MAX_KEY_LEN) {
            const err = new Error('claimOnce: prefixed key exceeds maximum length');
            err.code = 'INVALID_LOCK_KEY';
            throw err;
        }
    }
    const res = await redis.set(fullKey, '1', { NX: true, EX: safeTtlSec });
    return res === 'OK' || res === true;
}

module.exports = {
    acquireLock,
    releaseLock,
    extendLock,
    withLock,
    claimOnce,
    normalizeLockKey,
    RELEASE_LOCK_LUA,
    EXTEND_LOCK_LUA,
    MIN_TTL_MS,
    MAX_TTL_MS,
    MIN_ONCE_TTL_SEC,
    MAX_ONCE_TTL_SEC,
};
