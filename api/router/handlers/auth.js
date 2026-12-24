const crypto = require('crypto');
const config = require('../config');

// Bounded in-process throttle cache: sha256(token) -> lastCheckedAtMs.
// Avoids storing raw bearer tokens in memory and bounds memory under token churn.
const sessionRenewCheckedAt = new Map();

function hashTokenForThrottle(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// Atomic check-and-extend Lua script: prevents TOCTOU race with admin.self.lock
// (lockedAt) or concurrent deletion/shortening between TTL read and EXPIRE write.
const ATOMIC_RENEW_LUA = [
    'local raw = redis.call("GET", KEYS[1])',
    'if not raw then return 0 end',
    'if string.find(raw, "\\"lockedAt\\"", 1, true) then return 0 end',
    'local rem = redis.call("TTL", KEYS[1])',
    'if rem <= 0 then return 0 end',
    'local thresh = tonumber(ARGV[1])',
    'local target = tonumber(ARGV[2])',
    'if thresh > 0 and rem >= thresh then return 0 end',
    'if target <= rem then return 0 end',
    'return redis.call("EXPIRE", KEYS[1], target)',
].join('\n');

function recordThrottleCheck(tokenHash, nowMs, cooldownMs, maxEntries) {
    // Refresh insertion order for LRU-like eviction (Map stays monotonically ordered by nowMs)
    if (sessionRenewCheckedAt.has(tokenHash)) {
        sessionRenewCheckedAt.delete(tokenHash);
    }
    sessionRenewCheckedAt.set(tokenHash, nowMs);

    if (sessionRenewCheckedAt.size > maxEntries) {
        // First pass: drop expired entries from oldest end; stop at first non-expired (O(1) amortized)
        for (const [k, ts] of sessionRenewCheckedAt) {
            if (nowMs - ts >= cooldownMs) {
                sessionRenewCheckedAt.delete(k);
            } else {
                break;
            }
            if (sessionRenewCheckedAt.size <= maxEntries) break;
        }
        // Second pass: evict oldest entries if still above cap
        while (sessionRenewCheckedAt.size > maxEntries) {
            const oldestKey = sessionRenewCheckedAt.keys().next().value;
            if (oldestKey === undefined) break;
            sessionRenewCheckedAt.delete(oldestKey);
        }
    }
}

function resolveSessionCreatedMs(sessionUser) {
    if (typeof sessionUser.createdAt === 'number' && Number.isFinite(sessionUser.createdAt) && sessionUser.createdAt > 0) {
        return sessionUser.createdAt;
    }
    if (typeof sessionUser.createdAt === 'string') {
        const parsed = Date.parse(sessionUser.createdAt);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    if (typeof sessionUser.loginAt === 'string') {
        const parsed = Date.parse(sessionUser.loginAt);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
}

function computeRemainingMaxAgeSec(sessionUser, nowMs) {
    if (sessionUser.maxSessionAgeSec === undefined || sessionUser.maxSessionAgeSec === null) {
        return null; // No hard max-age configured
    }
    const maxAge = sessionUser.maxSessionAgeSec;
    if (!Number.isInteger(maxAge) || maxAge <= 0) {
        return 0; // Fail closed on corrupted/invalid maxSessionAgeSec
    }
    const createdMs = resolveSessionCreatedMs(sessionUser);
    if (createdMs === null) {
        return 0; // Fail closed when hard cap configured without a valid birth timestamp
    }
    const elapsedSec = Math.max(0, Math.floor((nowMs - createdMs) / 1000));
    return maxAge - elapsedSec;
}

function runSafeSessionExtend(redisClient, sessionKey, renewThresholdSec, effectiveTtl, { requireThreshold }) {
    // Prefer atomic Lua on real Redis to eliminate GET/TTL -> EXPIRE race with admin.self.lock
    if (typeof redisClient.eval === 'function') {
        return Promise.resolve().then(() => redisClient.eval(ATOMIC_RENEW_LUA, {
            keys: [sessionKey],
            arguments: [String(requireThreshold ? renewThresholdSec : 0), String(effectiveTtl)],
        }));
    }

    if (!requireThreshold) {
        return Promise.resolve().then(() => redisClient.expire(sessionKey, effectiveTtl));
    }

    return Promise.resolve()
        .then(() => redisClient.ttl(sessionKey))
        .then((remainingTtl) => {
            const rem = Number(remainingTtl);
            // Ignore -2 (expired/revoked), -1 (unexpected persistent key), and 0.
            if (!Number.isFinite(rem) || rem <= 0) return;
            if (rem >= renewThresholdSec || effectiveTtl <= rem) return;
            // Re-verify live session payload has not been locked mid-flight before extending TTL
            if (typeof redisClient.get === 'function') {
                return Promise.resolve(redisClient.get(sessionKey)).then((latestRaw) => {
                    if (!latestRaw) return;
                    if (typeof latestRaw === 'string' && latestRaw.includes('"lockedAt"')) return;
                    return redisClient.expire(sessionKey, effectiveTtl);
                });
            }
            return redisClient.expire(sessionKey, effectiveTtl);
        });
}

function maybeRenewSession(token, sessionUser, redisClient, { isOptInSliding = false } = {}) {
    const ttl = (Number.isInteger(sessionUser.ttl) && sessionUser.ttl > 0) ? sessionUser.ttl : 1800;
    const nowMs = Date.now();

    let effectiveTtl = ttl;
    const remainingAgeSec = computeRemainingMaxAgeSec(sessionUser, nowMs);
    if (remainingAgeSec !== null) {
        if (remainingAgeSec <= 0) return;
        effectiveTtl = Math.min(ttl, remainingAgeSec);
    }

    const sessionKey = `${config.redis.sessionPrefix}${token}`;
    const canThrottle = (typeof redisClient.eval === 'function' || typeof redisClient.ttl === 'function')
        && (isOptInSliding || ttl >= 3600);

    if (!canThrottle) {
        runSafeSessionExtend(redisClient, sessionKey, 0, effectiveTtl, { requireThreshold: false })
            .catch(err => console.error('[Auth] Session extend failed:', err.message));
        return;
    }

    const defaultThreshold = ttl <= 60 ? Math.max(1, Math.floor(ttl / 2)) : Math.max(60, Math.floor((ttl * 3) / 7));
    const renewThresholdSec = (
        Number.isInteger(sessionUser.renewThresholdSec)
        && sessionUser.renewThresholdSec > 0
        && sessionUser.renewThresholdSec < ttl
    ) ? sessionUser.renewThresholdSec : defaultThreshold;

    const rawCooldown = Number(config.sessionRenewal?.checkCooldownMs);
    const baseCooldownMs = Number.isFinite(rawCooldown) ? Math.max(0, rawCooldown) : (10 * 60 * 1000);
    // Clamp check cooldown strictly below renewThresholdSec so continuous traffic can never starve renewal
    const maxSafeCooldownMs = Math.floor((renewThresholdSec * 1000) / 3);
    const effectiveCooldownMs = Math.min(baseCooldownMs, maxSafeCooldownMs);

    const rawMaxEntries = Number(config.sessionRenewal?.maxCacheEntries);
    const maxEntries = Number.isFinite(rawMaxEntries) ? Math.max(100, Math.floor(rawMaxEntries)) : 10000;

    let tokenHash = null;
    if (effectiveCooldownMs > 0) {
        tokenHash = hashTokenForThrottle(token);
        const lastChecked = sessionRenewCheckedAt.get(tokenHash);
        if (lastChecked !== undefined && (nowMs - lastChecked) < effectiveCooldownMs) {
            return;
        }
        recordThrottleCheck(tokenHash, nowMs, effectiveCooldownMs, maxEntries);
    }

    runSafeSessionExtend(redisClient, sessionKey, renewThresholdSec, effectiveTtl, { requireThreshold: true })
        .catch((err) => {
            if (tokenHash) sessionRenewCheckedAt.delete(tokenHash);
            console.error('[Auth] Session extend failed:', err.message);
        });
}

function _resetRenewalCacheForTest() {
    sessionRenewCheckedAt.clear();
}

const VALID_PRINCIPAL_TYPES = new Set(['human', 'system', 'integrator', 'passport', 'guest']);

function guestSession() {
    return { username: 'guest', permit: { allow_all: false, services: {} }, principalType: 'guest' };
}

function isIntegratorClass(raw) {
    return typeof raw === 'string' && raw.trim().toLowerCase() === 'integrator';
}

function sanitizeUserName(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').trim().slice(0, 128);
}

/**
 * Derive authoritative display name (`userName`) and identity classification
 * (`principalType`) from a resolved sessionUser object.
 *
 * Orthogonal to `permit` ('admin' | 'user'):
 *   - 'human'      : internal human account (including administrator / operator / normal users)
 *   - 'system'     : internal system bot (`system.*` with botClass !== 'integrator')
 *   - 'integrator' : external PoLP integrator bot (`botClass === 'integrator'`)
 *   - 'passport'   : external user authenticated via passport anchor
 *   - 'guest'      : unauthenticated / anonymous caller
 */
function resolvePrincipalMeta(sessionUser) {
    if (!sessionUser || typeof sessionUser !== 'object') {
        return { userName: '', principalType: 'guest' };
    }
    const uid = sanitizeUserName(typeof sessionUser.uid === 'string' ? sessionUser.uid : '');
    const rawName = sanitizeUserName(
        (typeof sessionUser.name === 'string' && sessionUser.name.trim())
            ? sessionUser.name
            : (typeof sessionUser.username === 'string' ? sessionUser.username : '')
    );

    const isGuest = !uid && (!rawName || rawName === 'guest' || rawName === 'anonymous');
    if (isGuest) {
        return { userName: '', principalType: 'guest' };
    }

    const isExternal = sessionUser.type === 'external'
        || sessionUser.kind === 'external'
        || sessionUser.type === 'passport'
        || Boolean(sessionUser.meta?.passport);

    let principalType = null;
    if (typeof sessionUser.principalType === 'string' && VALID_PRINCIPAL_TYPES.has(sessionUser.principalType)) {
        principalType = sessionUser.principalType;
    } else if (isExternal) {
        principalType = 'passport';
    } else if (sessionUser.type === 'bot' || uid.startsWith('system.')) {
        principalType = isIntegratorClass(sessionUser.botClass) ? 'integrator' : 'system';
    } else {
        principalType = 'human';
    }

    const userName = (rawName && rawName !== 'guest' && rawName !== 'anonymous')
        ? rawName
        : uid;

    return {
        userName,
        principalType,
    };
}

// --- SESSION & USER RESOLUTION ---

/**
 * Resolve session user from token.
 * 
 * @param {string} token - Auth token from headers.
 * @param {object} redisClient - Redis client instance.
 * @returns {Promise<object>} Session user with normalized permit.
 * 
 * @why Centralizes session lookup and permission normalization.
 * @attention 
 *   1. SLIDING EXPIRATION: Auto-renews sessions for admin/operator roles to 
 *      maintain active workflows without interruption.
 *   2. PERMIT NORMALIZATION: Ensures permit structure is consistent regardless 
 *      of how it's stored in Redis.
 */
async function resolveSessionUser(token, redisClient) {
    let sessionUser = { username: 'guest', permit: { allow_all: false, services: {} }, principalType: 'guest' };

    if (!token || !redisClient || !redisClient.isOpen) {
        return sessionUser;
    }

    const sessionStr = await redisClient.get(`${config.redis.sessionPrefix}${token}`);
    if (!sessionStr) {
        return sessionUser;
    }

    let session;
    try {
        session = JSON.parse(sessionStr);
    } catch (e) {
        console.error('[Auth] Corrupted session JSON from Redis:', e.message);
        return sessionUser;
    }
    sessionUser = session;

    const adminRole = config.roles?.admin || 'admin';
    const operatorRole = config.roles?.operator || 'operator';
    let liveRecordVerified = false;

    // --- SCHEME F: Dynamic Permission Loading ---
    // Fetch the latest user record to ensure permissions are up-to-date.
    // This fixes the issue where session data becomes stale after a permit update.
    // Bots live under a different key (user:bot:{uid}) — without the second lookup
    // a bot kept its issuance-time permit snapshot until token TTL, i.e. permit
    // changes bit humans instantly but not machines (the higher-risk principal).
    if (sessionUser.uid) {
        // External passports are anchored under USER:PASSPORT:, never user:{uid} — check
        // `isExternal` first so passport anchors never cross into internal keyspaces.
        const isExternal = sessionUser.type === 'external'
            || sessionUser.kind === 'external'
            || sessionUser.type === 'passport'
            || Boolean(sessionUser.meta?.passport);
        if (isExternal) {
            sessionUser.principalType = 'passport';
        } else {
            try {
                const userStr = await redisClient.get(`user:${sessionUser.uid}`);
                if (userStr) {
                    const userData = JSON.parse(userStr);
                    if (userData.status && userData.status !== 'ACTIVE') {
                        console.warn(`[Auth] User ${sessionUser.uid} is ${userData.status} — rejecting live session`);
                        return guestSession();
                    }
                    if (userData.permit) {
                        sessionUser.permit = userData.permit;
                    }
                    if (userData.role) {
                        sessionUser.role = userData.role;   // RBAC assigned role (informational)
                    }
                    // POWER = account tier (admin/operator/normal) — distinct from RBAC role.
                    if (userData.categories?.POWER) {
                        sessionUser.power = userData.categories.POWER;
                    }
                    // Hot-sync opt-in slidingSession policy & principal metadata from live user record.
                    const isBotRecord = userData.type === 'bot' || String(sessionUser.uid).startsWith('system.');
                    const cleanName = sanitizeUserName(userData.name);
                    if (cleanName) {
                        sessionUser.name = cleanName;
                    }
                    if (isBotRecord) {
                        sessionUser.botClass = isIntegratorClass(userData.botClass) ? 'integrator' : 'internal';
                        sessionUser.principalType = sessionUser.botClass === 'integrator' ? 'integrator' : 'system';
                    } else {
                        sessionUser.principalType = 'human';
                    }
                    sessionUser.slidingSession = !isBotRecord && userData.slidingSession === true;
                    if (!isBotRecord && userData.maxSessionAgeSec !== undefined && userData.maxSessionAgeSec !== null) {
                        sessionUser.maxSessionAgeSec = userData.maxSessionAgeSec;
                    } else {
                        delete sessionUser.maxSessionAgeSec;
                    }
                    liveRecordVerified = !isBotRecord;
                } else if (sessionUser.uid.startsWith('system.')) {
                    const botStr = await redisClient.get(`user:bot:${sessionUser.uid}`);
                    if (botStr) {
                        const botData = JSON.parse(botStr);
                        if (botData.status && botData.status !== 'ACTIVE') {
                            console.warn(`[Auth] Bot ${sessionUser.uid} is ${botData.status} — rejecting live session`);
                            return guestSession();
                        }
                        if (botData.permit) {
                            sessionUser.permit = botData.permit;
                        }
                        sessionUser.name = sanitizeUserName(botData.name) || sessionUser.uid;
                        sessionUser.botClass = isIntegratorClass(botData.botClass) ? 'integrator' : 'internal';
                        sessionUser.principalType = sessionUser.botClass === 'integrator' ? 'integrator' : 'system';
                    } else if (sessionUser.type === 'bot') {
                        console.warn(`[Auth] Bot ${sessionUser.uid} has no bot record — rejecting live session`);
                        return guestSession();
                    } else {
                        sessionUser.principalType = isIntegratorClass(sessionUser.botClass) ? 'integrator' : 'system';
                    }
                } else {
                    console.warn(`[Auth] User ${sessionUser.uid} has no account record — rejecting live session`);
                    return guestSession();
                }
            } catch (err) {
                console.error('[Auth] Dynamic permit loading failed:', err.message);
                // Fail closed for ALL privileged tiers, allow_all accounts, and bot principals.
                const claimed = sessionUser.power || sessionUser.role;
                const isBotPrincipal = sessionUser.type === 'bot' || String(sessionUser.uid).startsWith('system.');
                const hasAllowAll = sessionUser.permit?.allow_all === true || sessionUser.permit === adminRole;
                if (claimed === adminRole || claimed === operatorRole || hasAllowAll || isBotPrincipal) {
                    console.warn(`[Auth] Refusing privileged/bot session for ${sessionUser.uid}: permit refresh failed`);
                    return guestSession();
                }
            }
        }
    }

    // Enforce hard maxSessionAgeSec ceiling at auth time (not just on renewal) so
    // short caps (< 7d) or tightened live caps take effect immediately.
    const remainingAgeSec = computeRemainingMaxAgeSec(sessionUser, Date.now());
    if (remainingAgeSec !== null && remainingAgeSec <= 0) {
        console.warn(`[Auth] Session for ${sessionUser.uid || sessionUser.username} exceeded maxSessionAgeSec — rejecting`);
        return guestSession();
    }

    // SLIDING EXPIRATION: Auto-renew admin/operator sessions OR internal accounts
    // explicitly opted into `slidingSession: true` by an admin (live-synced via Scheme F).
    // Do NOT extend locked sessions, bots, external passports, or unverified fallback sessions.
    const tier = sessionUser.power || sessionUser.role;
    const isPrivileged = (tier === adminRole || tier === operatorRole);
    const isInternalPrincipal = sessionUser.type !== 'bot'
        && sessionUser.type !== 'external'
        && sessionUser.kind !== 'external'
        && sessionUser.type !== 'passport'
        && !sessionUser.meta?.passport
        && !(typeof sessionUser.uid === 'string' && sessionUser.uid.startsWith('system.'));
    const isOptInSliding = liveRecordVerified && sessionUser.slidingSession === true;

    if (redisClient.isOpen && !sessionUser.lockedAt && isInternalPrincipal && (isPrivileged || isOptInSliding)) {
        maybeRenewSession(token, sessionUser, redisClient, { isOptInSliding });
    }

    // Normalize permit structure
    if (!sessionUser.permit) {
        sessionUser.permit = { allow_all: (tier === adminRole), services: {} };
    } else if (typeof sessionUser.permit === 'string') {
        sessionUser.permit = { allow_all: (sessionUser.permit === adminRole), services: {} };
    }

    // Ensure principalType is always populated on resolved sessions (covers administrator
    // sessions with no uid and degraded fallback sessions).
    if (!sessionUser.principalType || !VALID_PRINCIPAL_TYPES.has(sessionUser.principalType)) {
        sessionUser.principalType = resolvePrincipalMeta(sessionUser).principalType;
    }

    return sessionUser;
}

/**
 * Extract auth token from request headers.
 * 
 * @param {object} req - Express request object.
 * @returns {string|null} Token string or null.
 * @why Supports both standard Bearer headers and legacy admin headers.
 */
function extractToken(req) {
    return req.headers['authorization']?.replace('Bearer ', '') || req.headers['x-admin-token'] || null;
}

// --- PERMISSION CHECKS ---

/**
 * Determine if the resolved user has administrator privileges.
 */
function isAdmin(sessionUser) {
    return sessionUser?.permit?.allow_all === true;
}

/**
 * True if the request originates from the same host (loopback).
 *
 * @why Internal service→Router calls ride localhost (urlFor → http://localhost:PORT).
 *      Used to authorize internal-coordination methods — federated category
 *      reserve/delete (BACKLOG/toFix §一.2) — for services that have no admin
 *      permit and no provisioned bot token at boot (user/planner have no relay;
 *      ensureDefaultCategories runs before any token is injected). The Router sets
 *      no `trust proxy`, so req.ip is the real socket address and X-Forwarded-For
 *      cannot spoof it. NOTE: a multi-HOST deployment (ROUTER_URL → non-localhost)
 *      would need the caller to present a service-bot token instead.
 */
function isLoopbackRequest(req) {
    const ip = req?.ip || req?.socket?.remoteAddress;
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/**
 * Check permission for specific service/method.
 * 
 * @param {object} permit - User permit object.
 * @param {string} service - Target service name.
 * @param {string} method - Method name.
 * @returns {boolean} True if allowed.
 */
function checkPermission(permit, service, method) {
    if (!permit) return false;
    if (permit.allow_all === true) return true;
    if (!permit.services || typeof permit.services !== 'object') return false;
    if (!Object.prototype.hasOwnProperty.call(permit.services, service)) return false;

    const allowedMethods = permit.services[service];
    if (!Array.isArray(allowedMethods)) return false;

    if (allowedMethods.includes('*')) return true;
    if (allowedMethods.includes(method)) return true;

    return false;
}

// --- SERVICE RESOLUTION ---

/**
 * Locate the target service and method schema for a given RPC method name.
 * 
 * @param {string} method - RPC method name.
 * @param {object} SERVICES - Global services registry.
 * @returns {object|null} { service, serviceName, methodSchema }.
 * @why Performs reverse lookup across all discovered services to route the request efficiently.
 */
function resolveTargetService(method, SERVICES) {
    for (const [name, svc] of Object.entries(SERVICES)) {
        const foundMethod = svc.methods && svc.methods.find(m => m.name === method);
        if (foundMethod) {
            return {
                service: svc,
                serviceName: name,
                methodSchema: foundMethod.params
            };
        }
    }
    return null;
}

module.exports = {
    resolveSessionUser,
    resolvePrincipalMeta,
    extractToken,
    isAdmin,
    isLoopbackRequest,
    checkPermission,
    resolveTargetService,
    _resetRenewalCacheForTest
};
