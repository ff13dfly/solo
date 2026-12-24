const crypto = require('crypto');
const bs58 = require('bs58').default || require('bs58');
const { generateId, validateId } = require('../../../library/generator');
const jsonrpc = require('../handlers/jsonrpc');
const { STATUS } = require('../../../library/constants');
const { resolvePaging } = require('../../../library/pagination');
const { optimisticUpdate } = require('../../../library/optimistic');
const clock = require('../../../library/clock');
const createSessions = require('./sessions');
const { isProtectedUserAccount } = require('./role');

/**
 * User Business Logic
 * @why Implements core account lifecycle, identity verification, and permission management.
 */
module.exports = (redisClient, config) => {
    const CHUNK = 200;
    const SESSION_TTL = 86400 * 7; // 7 days
    const MIN_MAX_SESSION_AGE_SEC = 3600; // 1 hour minimum hard cap
    const MAX_MAX_SESSION_AGE_SEC = 365 * 86400 * 10; // 10 years upper bound
    const MAX_SESSION_STATUS_BATCH = 100;
    const MAX_SESSION_STATUS_RAW_INPUT = 200;
    const MAX_TOKENS_PER_UID = 500;
    const MAX_TOTAL_SESSION_TOKENS = 5000;

    function computeRenewThresholdSec(ttlSec) {
        return ttlSec <= 60 ? Math.max(1, Math.floor(ttlSec / 2)) : Math.max(60, Math.floor((ttlSec * 3) / 7));
    }

    // Session minting + revocation — shared with bot.js (logic/sessions.js). Human logins
    // MUST go through persistSession(): a bare setEx leaves the session out of the
    // USER:SESSIONS index, and anything that revokes by uid then silently misses it.
    const { sessionKey, userSessionsKey, persistSession, killSessions, logoutSession } = createSessions(redisClient, config);

    function isAdminAccount(u) {
        return isProtectedUserAccount(u);
    }

    // Login handles are case/space-insensitive. ONE normaliser for register / loginRequest /
    // loginVerify — verify used to key on the raw name, so request('Ops') stored the challenge
    // under `ops` while verify('Ops') looked under `Ops` and failed every time.
    const normalizeName = (name) => name?.toLowerCase().trim();

    // One key per outstanding challenge, not one slot per name. The per-name slot meant two
    // concurrent logins of the same account overwrote each other (one always failed with
    // "Invalid or expired challenge"), and anyone could keep a victim locked out by spamming
    // user.login.request for their name. Same shape as administrator/logic/identity.js, which
    // keys by the challenge itself (docs/feedback/done/user-login-challenge-one-slot-per-name.md).
    const CHALLENGE_TTL_SEC = 120;
    const CHALLENGE_RE = /^[0-9a-f]{32}$/;   // what loginRequest mints: randomBytes(16) hex
    const challengeKey = (name, challenge) => `${config.redis.challengePrefix}${name}:${challenge}`;

    // Non-blocking id enumeration — SSCAN instead of SMEMBERS. SMEMBERS returns the whole
    // set in one reply and blocks Redis for it; SSCAN walks it in bounded, cursor-resumable
    // batches. Same total ids returned, just never holds Redis hostage for one giant set.
    async function scanAllUserIds() {
        const ids = [];
        // node-redis v4 yields one member per iteration; v5 yields a whole SCAN batch
        // (array) per iteration — normalize both (see core/nexus/logic/events.js).
        for await (const batch of redisClient.sScanIterator(config.redis.userIdSet, { COUNT: CHUNK })) {
            if (Array.isArray(batch)) ids.push(...batch); else ids.push(batch);
        }
        return ids;
    }

    // Batched hydration — one MGET per CHUNK ids instead of a GET-per-id loop (was true
    // N+1: every list()/stats() call paid one Redis round trip per user in the system).
    async function hydrateUsers(ids) {
        const users = [];
        for (let i = 0; i < ids.length; i += CHUNK) {
            const chunk = ids.slice(i, i + CHUNK);
            const raws = await redisClient.mGet(chunk.map((uid) => `${config.redis.userPrefix}${uid}`));
            raws.forEach((raw, j) => {
                if (!raw) return;
                users.push({ id: chunk[j], data: JSON.parse(raw) });
            });
        }
        return users;
    }

    const RESERVED_USERNAMES = new Set(['admin', 'administrator', 'root', 'system', 'operator', 'guest', 'anonymous']);
    const RESERVED_USERNAME_PREFIXES = ['system.', 'integrator.', 'bot.'];
    const BOT_UID_RE = /^system\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
    const RESERVED_PASSPORT_KEY_RE = /^(OTP|LOCK|OTPREQ|IDS)(:|$)/i;
    const isIntegratorBotClass = (raw) => typeof raw === 'string' && raw.trim().toLowerCase() === 'integrator';

    return {
    // --- USER REGISTRATION ---
    /**
     * register
     * @why Creates a new user identity and initializes default permissions.
     * @process
     *   1. Check for username collision.
     *   2. Generate unique Base58 UID.
     *   3. Store the client-computed salt + hash (the server never sees the password).
     *   4. Atomic save to Redis (User data + Name index + Global set).
     *
     * salt/hash are REQUIRED. They used to fall back to server-generated randomness,
     * which produced an account with a credential nobody holds — and since there is no
     * password-reset method, that account could never log in, while register still
     * returned { success: true, uid }. Creating a permanently unusable resource is not
     * a valid outcome, so this now fails loudly instead
     * (docs/feedback/done/operator-onboarding-three-silent-traps.md §一).
     */
    async register(params) {
        const { email, phone, salt, hash } = params;
        const rawName = params.name;
        if (typeof rawName === 'string' && /[\r\n\x00-\x1f\x7f:]/.test(rawName)) {
            throw jsonrpc.INVALID_PARAMS('Username contains forbidden control characters or colons');
        }
        const name = normalizeName(rawName);
        if (!name) throw jsonrpc.MISSING_PARAM('name');
        if (name.length > 128) throw jsonrpc.INVALID_PARAMS('Username must not exceed 128 characters');
        if (RESERVED_USERNAMES.has(name) || RESERVED_USERNAME_PREFIXES.some((p) => name.startsWith(p))) {
            throw jsonrpc.INVALID_PARAMS(`Username "${name}" is reserved`);
        }
        if (!salt || !hash) {
            throw jsonrpc.INVALID_PARAMS(
                'register requires client-computed salt + hash — the server cannot recover them later ' +
                'and there is no password-reset path, so an account created without them can never log in. ' +
                'See router GUIDE §2b for the derivation.'
            );
        }

        try {
            const uid = generateId(config.idLengths?.user || 16);
            const now = new Date().toISOString();

            const finalSalt = salt;
            const finalHash = hash;

            const userData = {
                id: uid,
                name,
                email: email || '',
                phone: phone || '',
                salt: finalSalt,
                hash: finalHash,
                lang: config.defaultLanguage || 'zh',
                way: 1,
                permit: { allow_all: false, services: {} },
                devices: {},
                createdAt: now,
                updatedAt: now,
                status: STATUS.ACTIVE,
                categories: {},
                meta: {}
            };

            // Atomic username claim: SET NX prevents TOCTOU race on concurrent registration.
            // If two requests arrive simultaneously, only the first SET NX succeeds.
            const nameKey = `${config.redis.userNamePrefix}${name}`;
            const claimed = await redisClient.set(nameKey, uid, { NX: true });
            if (!claimed) throw jsonrpc.ALREADY_EXISTS('User');

            // Name claimed — now write user data and index
            await redisClient.set(`${config.redis.userPrefix}${uid}`, JSON.stringify(userData));
            await redisClient.sAdd(config.redis.userIdSet, uid);

            return { success: true, uid };
        } catch (err) {
            if (err.code) throw err;
            console.error(err);
            throw jsonrpc.INTERNAL_ERROR('Storage error');
        }
    },

    // --- AUTHENTICATION (CHALLENGE-RESPONSE) ---

    /**
     * loginRequest
     * @why Step 1 of identity verification: issues a cryptographic challenge.
     * @process
     *   1. Resolve UID from username.
     *   2. Fetch user salt and hashing iterations.
     *   3. Generate 16-byte random challenge and store in Redis with TTL.
     */
    async loginRequest(params) {
        const name = normalizeName(params.name || params.username);
        if (!name) throw jsonrpc.MISSING_PARAM('name');

        try {
            const uid = await redisClient.get(`${config.redis.userNamePrefix}${name}`);
            if (!uid) throw jsonrpc.USER_NOT_FOUND();

            const userDataStr = await redisClient.get(`${config.redis.userPrefix}${uid}`);
            if (!userDataStr) throw jsonrpc.INTERNAL_ERROR('Data consistency error');
            const userData = JSON.parse(userDataStr);

            // Check if user is soft-deleted
            if (userData.status === STATUS.DELETED) {
                throw jsonrpc.ACCOUNT_DELETED();
            }

            // Check if user has permission to login
            const permit = userData.permit || { allow_all: false, services: {} };
            let normalizedPermit = permit;
            normalizedPermit = { allow_all: permit === (config.roles?.admin || 'admin'), services: {} };

            const hasPermissions = normalizedPermit.allow_all ||
                (normalizedPermit.services && Object.keys(normalizedPermit.services).length > 0);

            if (!hasPermissions) {
                // throw { code: -32604, message: 'Forbidden: User does not have permission to login' };
                // Relaxed for now or logic might break if no services are assigned yet but user exists
            }

            // Generate Challenge
            const challenge = crypto.randomBytes(16).toString('hex');
            // Short TTL. The value is the uid it was issued for: verify checks it, so a
            // challenge can't be redeemed against a different account that took over the
            // name (destroy + re-register) inside the TTL.
            await redisClient.setEx(challengeKey(name, challenge), CHALLENGE_TTL_SEC, uid);

            return {
                challenge,
                salt: userData.salt,
                iterations: config.defaultIterations || 200000
            };
        } catch (err) {
            if (err.code) throw err;
            throw jsonrpc.INTERNAL_ERROR('Internal error');
        }
    },

    /**
     * loginVerify
     * @why Step 2 of identity verification: validates the challenge response and issues a session token.
     * @process
     *   1. Consume the challenge (atomic GETDEL — one attempt per challenge).
     *   2. Compare provided response against expected hash (SHA256(challenge + user_hash)).
     *   3. Update device activity and prune stale sessions.
     *   4. Generate 32-byte session token and store in Redis.
     * @side_effects
     *   - Updates `user.devices` metadata.
     *   - Updates `user.last` activity timestamp.
     * @attention A challenge is burned on the first verify, pass or fail: a wrong response
     *   means request a new one. Concurrent logins of the same account are fine — each
     *   request mints its own challenge key.
     */
    async loginVerify(params) {
        const { challenge, deviceId } = params;
        const response = params.response || params.signature;
        const name = normalizeName(params.name || params.username);
        if (!name || !challenge || !response) throw jsonrpc.INVALID_PARAMS('Missing params');

        try {
            // 1. Consume Challenge. GETDEL, not GET-then-DEL: two verifies racing on the same
            //    challenge must not both pass the check. Malformed input never touches Redis.
            if (!CHALLENGE_RE.test(challenge)) throw jsonrpc.INVALID_CHALLENGE();
            const issuedFor = await redisClient.getDel(challengeKey(name, challenge));
            if (!issuedFor) throw jsonrpc.INVALID_CHALLENGE();

            // 2. Get User
            const uid = await redisClient.get(`${config.redis.userNamePrefix}${name}`);
            if (!uid) throw jsonrpc.USER_NOT_FOUND();
            if (uid !== issuedFor) throw jsonrpc.INVALID_CHALLENGE();   // name changed hands inside the TTL

            const str = await redisClient.get(`${config.redis.userPrefix}${uid}`);
            if (!str) throw jsonrpc.USER_NOT_FOUND();
            const user = JSON.parse(str);

            // Deleted between request and verify: loginRequest refused DELETED accounts, but
            // the challenge it handed out before the delete outlived it for up to the TTL.
            if (user.status === STATUS.DELETED) throw jsonrpc.ACCOUNT_DELETED();

            // Bot accounts have no password and cannot log in via Z-Handshake
            if (user.type === 'bot') throw jsonrpc.AUTH_FAILED();

            // 3. Verify Signature
            const expected = crypto.createHash('sha256').update(challenge + user.hash).digest('hex');

            if (response !== expected) {
                throw jsonrpc.AUTH_FAILED();
            }

            // 4. Success - Handle Session & Device Info
            const token = crypto.randomBytes(32).toString('hex');
            const nowTime = clock.now();
            const now = new Date(nowTime).toISOString();

            // Update User Device Info
            const deviceKey = deviceId || 'unknown_device';
            user.devices = user.devices || {};
            user.devices[deviceKey] = {
                last: now,
                token_prefix: token.substring(0, 8)
            };

            // PRUNE: Remove inactive devices older than 7 days
            const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

            Object.keys(user.devices).forEach(did => {
                const deviceLast = new Date(user.devices[did].last).getTime();
                if ((nowTime - deviceLast) > SEVEN_DAYS_MS) {
                    delete user.devices[did];
                }
            });

            user.last = now; // Global last login

            const updated = await optimisticUpdate(redisClient, `${config.redis.userPrefix}${uid}`, (latest) => {
                if (latest.status === STATUS.DELETED) throw jsonrpc.ACCOUNT_DELETED();
                latest.devices = { ...(latest.devices || {}), ...user.devices };
                latest.last = now;
                return latest;
            });
            if (!updated) throw jsonrpc.USER_NOT_FOUND();

            const hasValidMaxAge = Number.isInteger(updated.maxSessionAgeSec)
                && updated.maxSessionAgeSec >= MIN_MAX_SESSION_AGE_SEC;
            const initialTtl = hasValidMaxAge ? Math.min(SESSION_TTL, updated.maxSessionAgeSec) : SESSION_TTL;

            // Store Session
            const sessionData = {
                uid: updated.id || user.id,
                name: updated.name || user.name,
                deviceId: deviceKey,
                loginAt: now,
                createdAt: nowTime,
                permit: updated.permit, // CRITICAL: Pass permissions to Router
                role: updated.role || (updated.permit?.allow_all ? (config.roles?.admin || 'admin') : 'user'),
                ...(updated.categories?.POWER ? { power: updated.categories.POWER } : {}),
                ttl: initialTtl,     // tells Router's sliding-expiry window to match this policy
                // Principal kind, mirroring bot ('bot') and passport ('external'). The Router
                // keys its account-lifecycle gate off this: an internal session whose user:{uid}
                // record has vanished is a hard-deleted account, not an externally-anchored one.
                type: 'internal',
                ...(updated.slidingSession === true ? {
                    slidingSession: true,
                    renewThresholdSec: computeRenewThresholdSec(initialTtl),
                } : {}),
                ...(hasValidMaxAge ? { maxSessionAgeSec: updated.maxSessionAgeSec } : {}),
            };
            // Indexed under the uid so user.token.revoke / account deletion can actually reach
            // it. This used to be a bare setEx — see logic/sessions.js for why that mattered.
            await persistSession(user.id, token, initialTtl, sessionData);

            // Ensure permit is returned (normalize legacy format)
            let permit = user.permit;
            if (typeof permit === 'string') {
                permit = {
                    allow_all: permit === (config.roles?.admin || 'admin'),
                    services: {}
                };
            }
            // Surface the TIER axis (categories.POWER) at auth. Portals gate on this right
            // after login; exposing it here means a caller can read its OWN tier without the
            // now permit-gated user.profile call (reading OTHERS' profiles still needs a grant).
            return { success: true, token, uid: user.id, permit, categories: user.categories || {} };
        } catch (err) {
            if (err.code) throw err;
            console.error(err);
            throw jsonrpc.AUTH_FAILED();
        }
    },

    // --- ACCOUNT MANAGEMENT ---

    /**
     * getProfile
     * @why Fetches the complete user profile.
     * @attention Validates the UID format before querying Redis to prevent malformed key access.
     */
    async getProfile({ uid }) {
        if (!uid) throw jsonrpc.INVALID_PARAMS('Missing uid');
        if (!validateId(uid, config.idLengths?.user || 16)) throw jsonrpc.INVALID_PARAMS('Invalid ID format');
        const data = await redisClient.get(`${config.redis.userPrefix}${uid}`);
        if (!data) throw jsonrpc.USER_NOT_FOUND();

        const user = JSON.parse(data);

        // SECURITY: Filter out sensitive cryptographic material
        const { salt, hash, ...safeProfile } = user;
        safeProfile.id = uid; // Ensure ID is present for legacy records

        return safeProfile;
    },

    /**
     * restore
     * @why Reverses a soft delete, returning the user to 'ACTIVE' status.
     * @process
     *   1. Validate target ID.
     *   2. Update status and remove `deletedAt` timestamp.
     *   3. Persist updated user object.
     */
    async restore({ id, uid }) {
        const targetId = id || uid;
        if (!targetId || (targetId.length !== 16 && targetId.length !== 8)) throw jsonrpc.INVALID_PARAMS('Invalid ID');

        const key = `${config.redis.userPrefix}${targetId}`;
        const data = await redisClient.get(key);
        if (!data) throw jsonrpc.USER_NOT_FOUND();

        const user = JSON.parse(data);
        if (user.status === STATUS.ACTIVE) return { success: true };

        user.status = STATUS.ACTIVE;
        delete user.deletedAt;

        await redisClient.set(key, JSON.stringify(user));
        return { success: true, id: targetId };
    },

    /**
     * checkDeletable
     * @why Pre-flight check to see if a user can be permanently destroyed.
     */
    async checkDeletable({ id, uid }) {
        return { canDestroy: true };
    },

    /**
     * destroy
     * @why Permanently removes a user from the system (Hard Delete).
     * @process
     *   1. Remove from Global ID Set.
     *   2. Delete Username index.
     *   3. Delete User data object.
     * @attention This action is irreversible.
     */
    async destroy({ id, uid }) {
        const targetId = id || uid;
        if (!targetId || (targetId.length !== 16 && targetId.length !== 8)) throw jsonrpc.INVALID_PARAMS('Invalid ID');

        const key = `${config.redis.userPrefix}${targetId}`;
        const data = await redisClient.get(key);
        if (!data) throw jsonrpc.USER_NOT_FOUND();

        const user = JSON.parse(data);

        // Remove from indexes
        await redisClient.sRem(config.redis.userIdSet, targetId);
        if (typeof redisClient.sAdd === 'function') {
            await redisClient.sAdd('user:destroyed:ids', targetId);
        }
        if (user.name) {
            await redisClient.del(`${config.redis.userNamePrefix}${user.name}`);
        }
        // Retire active signing key to HISTORY so destroyed accounts cannot keep an active signing key
        const signKeyPrefix = config.redis?.signKeyPrefix || 'USER:SIGNKEY:';
        const rawSignKey = await redisClient.get(`${signKeyPrefix}${targetId}`);
        if (rawSignKey) {
            try {
                const doc = JSON.parse(rawSignKey);
                if (doc && doc.publicKey && typeof redisClient.sAdd === 'function') {
                    await redisClient.sAdd(`${signKeyPrefix}HISTORY:${targetId}`, doc.publicKey);
                }
            } catch (_) { /* ignore malformed key doc */ }
            await redisClient.del(`${signKeyPrefix}${targetId}`);
        }
        await redisClient.del(key);
        // Deletion implies revocation. Without this the account record is gone while its
        // live sessions keep working off the permit frozen into them at login time.
        const revoked = await killSessions(targetId);

        return { success: true, id: targetId, revoked };
    },

    /**
     * list
     * @why Provides a paginated list of users with optional keyword searching.
     * @process
     *   1. Fuzzy search (if keyword present): SCAN the name-key pattern (non-blocking,
     *      cursor-based — was the blocking KEYS command) + one batched MGET to resolve
     *      matches to uids (was a GET-per-match loop). Standard list: SSCAN the id set
     *      (was blocking SMEMBERS).
     *   2. Hydrate user objects from Redis via batched MGET (was a GET-per-user loop —
     *      every call used to cost one Redis round trip per registered user).
     *   3. Filter by deletion status.
     *   4. Sort by creation date (Newest first).
     *   5. Paginate and return results with metadata.
     * @attention No secondary index on name substrings exists (same limitation
     *      library/search.js documents for field-value search), so a keyword search still
     *      has to look at every name key — SCAN just makes doing so non-blocking, it
     *      doesn't make it O(page). A real fix needs RediSearch; deferred (see CHANGELOG).
     */
    // Accepts every paging dialect via library/pagination.js — this method's own was a third
    // variant (page + limit, with the limit echoed back as `pageSize`), and none of page /
    // limit / keyword were declared in introspection, so no caller could discover them.
    // The RETURN shape is unchanged (portal/system's useUsers reads result.pageSize).
    async list(params = {}) {
        const { keyword = '', includeDeleted = false } = params;
        const { limit, offset } = resolvePaging(params, { defaultLimit: 12 });
        const kw = (keyword || '').trim();
        let ids;

        if (kw) {
            const pattern = `${config.redis.userNamePrefix}*${kw}*`;
            const matchedKeys = [];
            // node-redis v4 yields one key per iteration; v5 yields a whole SCAN batch
            // (array) per iteration — normalize both (see core/nexus/logic/events.js).
            for await (const batch of redisClient.scanIterator({ MATCH: pattern, COUNT: CHUNK })) {
                if (Array.isArray(batch)) matchedKeys.push(...batch); else matchedKeys.push(batch);
            }
            ids = matchedKeys.length ? (await redisClient.mGet(matchedKeys)).filter(Boolean) : [];
        } else {
            ids = await scanAllUserIds();
        }

        const users = [];
        for (const { id: uid, data: user } of await hydrateUsers(ids)) {
            if (includeDeleted || user.status !== STATUS.DELETED) {
                // SECURITY: Filter out sensitive cryptographic material
                const { salt, hash, ...safeUser } = user;
                safeUser.id = uid; // Ensure ID is present for legacy records
                users.push(safeUser);
            }
        }

        // Sorting (Newest first) - Using createdAt field
        users.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

        const total = users.length;
        const slicedUsers = users.slice(offset, offset + limit);

        return {
            users: slicedUsers,
            total,
            page: Math.floor(offset / limit) + 1,   // derived back for the legacy return contract
            pageSize: limit
        };
    },

    /**
     * count
     * @why Returns the total number of registered users.
     */
    async count() {
        try {
            return await redisClient.sCard(config.redis.userIdSet);
        } catch (e) {
            return 0;
        }
    },

    /**
     * stats
     * @why Returns both active and total user counts.
     */
    async stats() {
        try {
            const ids = await scanAllUserIds();
            let active = 0;
            for (const { data: user } of await hydrateUsers(ids)) {
                if (user.status !== STATUS.DELETED) active++;
            }
            return { active, total: ids.length };
        } catch (e) {
            return { active: 0, total: 0 };
        }
    },

    // --- PERMISSION MANAGEMENT ---

    /**
     * updatePermit
     * @why Updates a user's access control list (ACL).
     * @attention Enforces a strict permit structure (allow_all boolean + services object).
     */
    async updatePermit(params) {
        const { uid, permit } = params;
        if (!uid || !permit) throw jsonrpc.INVALID_PARAMS('Missing params');
        if (!validateId(uid, config.idLengths?.user || 16)) throw jsonrpc.INVALID_PARAMS('Invalid ID format');

        // Basic validation of permit structure
        if (typeof permit.allow_all !== 'boolean' || typeof permit.services !== 'object') {
            throw jsonrpc.INVALID_PARAMS('Invalid permit structure');
        }

        try {
            const userDataStr = await redisClient.get(`${config.redis.userPrefix}${uid}`);
            if (!userDataStr) throw jsonrpc.USER_NOT_FOUND();

            const userData = JSON.parse(userDataStr);
            userData.permit = permit;

            await redisClient.set(`${config.redis.userPrefix}${uid}`, JSON.stringify(userData));

            return { success: true, uid };
        } catch (err) {
            if (err.code) throw err;
            console.error(err);
            throw jsonrpc.INTERNAL_ERROR('Storage error');
        }
    },

    /**
     * getPermit
     * @why Fetches a user's current permissions.
     * @process
     *   1. Load user data.
     *   2. Normalize legacy permission formats (string -> object).
     */
    async getPermit(params) {
        const { uid } = params;
        if (!uid) throw jsonrpc.INVALID_PARAMS('Missing uid');

        // Bot accounts use a 'system.*' uid (not 16-char Base58) and live at
        // user:bot:{uid}. The orchestrator's H6 footprint pre-check reads the
        // running service bot's OWN permit through here, so resolve both stores —
        // otherwise event/cron-triggered workflows can never pass H6.
        const isBot = typeof uid === 'string' && uid.startsWith('system.');
        if (!isBot && !validateId(uid, config.idLengths?.user || 16)) throw jsonrpc.INVALID_PARAMS('Invalid ID format');

        try {
            const key = isBot
                ? `${config.redis.bot.prefix}${uid}`
                : `${config.redis.userPrefix}${uid}`;
            const dataStr = await redisClient.get(key);
            if (!dataStr) throw jsonrpc.USER_NOT_FOUND();

            const data = JSON.parse(dataStr);
            // Return normalized permit
            let permit = data.permit || { allow_all: false, services: {} };
            if (typeof permit === 'string') {
                permit = { allow_all: permit === (config.roles?.admin || 'admin'), services: {} };
            }
            return { uid, permit };
        } catch (err) {
            if (err.code) throw err;
            throw jsonrpc.INTERNAL_ERROR('Internal error');
        }
    },

    /**
     * batchPermits
     * @why Atomically update permissions for multiple users.
     */
    async batchPermits(params) {
        const { permits } = params; // Array of { uid, permit }
        if (!Array.isArray(permits)) throw jsonrpc.INVALID_PARAMS('permits must be an array');

        const results = [];
        for (const item of permits) {
            try {
                await this.updatePermit(item);
                results.push({ uid: item.uid, success: true });
            } catch (err) {
                results.push({ uid: item.uid, success: false, error: err.message });
            }
        }
        return { results };
    },

    // --- PROFILE UPDATES & LIFECYCLE ---

    /**
     * update
     * @why Generic profile update (language, categories, etc).
     */
    async update(params, callerCtx = {}) {
        const { uid, categories, ...others } = params;
        if (!uid) throw jsonrpc.MISSING_PARAM('uid');
        if (!validateId(uid, config.idLengths?.user || 16)) throw jsonrpc.INVALID_PARAMS('Invalid ID format');

        const isDelegatedNonAdmin = callerCtx && callerCtx.isAdmin === false;
        if (isDelegatedNonAdmin && categories && (categories.POWER === 'admin' || categories.POWER === 'operator')) {
            throw jsonrpc.FORBIDDEN('Non-admin caller cannot grant POWER=admin or POWER=operator');
        }

        const touchesSlidingPolicy = others.slidingSession !== undefined || others.maxSessionAgeSec !== undefined;
        if (touchesSlidingPolicy) {
            if (!callerCtx || callerCtx.isAdmin !== true) {
                throw jsonrpc.FORBIDDEN('Only admin can modify slidingSession or maxSessionAgeSec');
            }
            if (others.slidingSession !== undefined && typeof others.slidingSession !== 'boolean') {
                throw jsonrpc.INVALID_PARAMS('slidingSession must be a boolean');
            }
            if (others.maxSessionAgeSec !== undefined && others.maxSessionAgeSec !== null) {
                if (
                    typeof others.maxSessionAgeSec !== 'number'
                    || !Number.isInteger(others.maxSessionAgeSec)
                    || others.maxSessionAgeSec < MIN_MAX_SESSION_AGE_SEC
                    || others.maxSessionAgeSec > MAX_MAX_SESSION_AGE_SEC
                ) {
                    throw jsonrpc.INVALID_PARAMS(
                        `maxSessionAgeSec must be null or an integer between ${MIN_MAX_SESSION_AGE_SEC} and ${MAX_MAX_SESSION_AGE_SEC}`
                    );
                }
            }
        }

        try {
            // 原子 read-modify-write(WATCH/MULTI 乐观 CAS):并发 meta/categories patch
            // 真正互不覆盖 —— 之前是普通读改写,并发下会丢更新.
            const result = await optimisticUpdate(redisClient, `${config.redis.userPrefix}${uid}`, (userData) => {
                if (isDelegatedNonAdmin && isAdminAccount(userData) && callerCtx.user !== uid) {
                    throw jsonrpc.FORBIDDEN('Non-admin caller cannot modify an admin account');
                }
                if (touchesSlidingPolicy && userData.status === STATUS.DELETED) {
                    throw jsonrpc.ACCOUNT_DELETED();
                }
                if (touchesSlidingPolicy && userData.type === 'bot') {
                    throw jsonrpc.FORBIDDEN('slidingSession is not supported on bot accounts');
                }
                if (categories) {
                    userData.categories = { ...(userData.categories || {}), ...categories };
                }
                if (others.lang) userData.lang = others.lang;
                // Contact fields — the default outbound delivery address (notification
                // worker resolves targetId → user.profile email/phone, falling back to
                // the inbox when absent). Empty string clears the field.
                if (others.email !== undefined) userData.email = others.email;
                if (others.phone !== undefined) userData.phone = others.phone;
                if (others.meta && typeof others.meta === 'object') {
                    userData.meta = { ...(userData.meta || {}), ...others.meta };
                }
                if (others.slidingSession !== undefined) {
                    userData.slidingSession = others.slidingSession;
                }
                if (others.maxSessionAgeSec !== undefined) {
                    if (others.maxSessionAgeSec === null) {
                        delete userData.maxSessionAgeSec;
                    } else {
                        userData.maxSessionAgeSec = others.maxSessionAgeSec;
                    }
                }
                userData.updatedAt = new Date().toISOString();
                return userData;
            });
            if (result === null) throw jsonrpc.USER_NOT_FOUND();
            return {
                success: true,
                uid,
                categories: result.categories,
                meta: result.meta,
                slidingSession: Boolean(result.slidingSession),
                maxSessionAgeSec: Number.isInteger(result.maxSessionAgeSec) ? result.maxSessionAgeSec : null,
            };
        } catch (err) {
            if (err.code) throw err;
            console.error(err);
            throw jsonrpc.INTERNAL_ERROR('Storage error');
        }
    },

    /**
     * passwordReset
     * @why Atomically updates a user's client-computed salt + hash, clears device
     *      fingerprints, and revokes all live sessions (`killSessions(uid)`).
     */
    async passwordReset(params = {}, callerCtx = {}) {
        const { uid, salt, hash } = params;
        if (!uid) throw jsonrpc.MISSING_PARAM('uid');
        if (!salt || !hash) {
            throw jsonrpc.INVALID_PARAMS('password.reset requires client-computed salt + hash');
        }
        if (typeof uid === 'string' && uid.startsWith('system.')) {
            throw jsonrpc.FORBIDDEN('Cannot reset password on a bot account');
        }
        if (!validateId(uid, config.idLengths?.user || 16)) {
            throw jsonrpc.INVALID_PARAMS('Invalid ID format');
        }

        const isDelegatedNonAdmin = callerCtx && callerCtx.isAdmin === false;

        try {
            const result = await optimisticUpdate(redisClient, `${config.redis.userPrefix}${uid}`, (userData) => {
                if (userData.status === STATUS.DELETED) {
                    throw jsonrpc.ACCOUNT_DELETED();
                }
                if (userData.type === 'bot') {
                    throw jsonrpc.FORBIDDEN('Cannot reset password on a bot account');
                }
                if (isDelegatedNonAdmin && callerCtx.user !== uid && isAdminAccount(userData)) {
                    throw jsonrpc.FORBIDDEN('Non-admin caller cannot reset an admin account password');
                }
                userData.salt = salt;
                userData.hash = hash;
                userData.devices = {};
                userData.updatedAt = new Date().toISOString();
                return userData;
            });
            if (result === null) throw jsonrpc.USER_NOT_FOUND();
            const revoked = await killSessions(uid);
            return { success: true, uid, revoked };
        } catch (err) {
            if (err.code) throw err;
            throw jsonrpc.INTERNAL_ERROR('Storage error');
        }
    },

    /**
     * sessionLogout
     * @why Self-service session teardown (`all: false` kills current bearer token;
     *      `all: true` kills all sessions of the caller via `killSessions(uid)`).
     */
    async sessionLogout(params = {}, callerCtx = {}) {
        const uid = callerCtx && callerCtx.user;
        if (!uid || uid === 'anonymous') throw jsonrpc.UNAUTHORIZED();
        const all = Boolean(params && params.all);
        if (all) {
            const revoked = await killSessions(uid);
            return { success: true, uid, revoked };
        }
        const token = (callerCtx && callerCtx.token) || (params && params.token) || null;
        if (!token) {
            return { success: true, uid, revoked: 0 };
        }
        const revoked = await logoutSession(uid, token);
        return { success: true, uid, revoked };
    },

    /**
     * sessionStatus
     * @why Read-only, desensitized session health query for internal monitoring / host
     *      diagnostics (`hive.host.list`, `bence-probe`). Reads only the `USER:SESSIONS:{uid}`
     *      index and pipelined Redis `TTL` — O(K) with zero global SCAN and zero token disclosure.
     */
    async sessionStatus(params = {}, callerCtx = {}) {
        const rawUids = params && params.uids;
        const rawNames = params && params.names;
        if (rawUids !== undefined && !Array.isArray(rawUids)) {
            throw jsonrpc.INVALID_PARAMS('uids must be an array');
        }
        if (rawNames !== undefined && !Array.isArray(rawNames)) {
            throw jsonrpc.INVALID_PARAMS('names must be an array');
        }
        const uidInput = rawUids || [];
        const nameInput = rawNames || [];
        if (uidInput.length === 0 && nameInput.length === 0) {
            throw jsonrpc.INVALID_PARAMS('uids or names must be a non-empty array');
        }
        if (uidInput.length + nameInput.length > MAX_SESSION_STATUS_RAW_INPUT) {
            throw jsonrpc.INVALID_PARAMS(`Input list length must not exceed ${MAX_SESSION_STATUS_RAW_INPUT}`);
        }

        const expectedUidLen = config.idLengths?.user || 16;
        const cleanUids = [];
        for (const item of uidInput) {
            if (typeof item !== 'string' || !item.trim() || /[\s*?\x00-\x1f\x7f]/.test(item)) {
                throw jsonrpc.INVALID_PARAMS('Each uid must be a valid non-empty ID string');
            }
            const uid = item.trim();
            if (!validateId(uid, expectedUidLen)) {
                throw jsonrpc.INVALID_PARAMS('Invalid uid format');
            }
            cleanUids.push(uid);
        }

        const cleanNames = [];
        for (const item of nameInput) {
            if (typeof item !== 'string' || !item.trim() || /[*?\x00-\x1f\x7f]/.test(item) || item.length > 128) {
                throw jsonrpc.INVALID_PARAMS('Each name must be a valid non-empty username string');
            }
            cleanNames.push(normalizeName(item));
        }

        const isDelegatedNonAdmin = callerCtx && callerCtx.isAdmin === false;

        try {
            // Resolve names -> uids in a single MGET
            const resolvedByName = new Map();
            const uniqueNames = [...new Set(cleanNames)];
            if (uniqueNames.length > 0) {
                const nameKeys = uniqueNames.map((n) => `${config.redis.userNamePrefix}${n}`);
                const mappedUids = await redisClient.mGet(nameKeys);
                uniqueNames.forEach((n, idx) => {
                    resolvedByName.set(n, mappedUids[idx] || null);
                });
            }

            // Preserve request order while deduplicating targets (dedup by resolved uid or missing name)
            const targets = [];
            const seenUids = new Set();
            const seenMissingNames = new Set();

            for (const uid of cleanUids) {
                if (seenUids.has(uid)) continue;
                seenUids.add(uid);
                targets.push({ uid, requestedName: null });
            }
            for (const name of cleanNames) {
                const mappedUid = resolvedByName.get(name) || null;
                if (mappedUid) {
                    if (seenUids.has(mappedUid)) continue;
                    seenUids.add(mappedUid);
                    targets.push({ uid: mappedUid, requestedName: name });
                } else {
                    if (seenMissingNames.has(name)) continue;
                    seenMissingNames.add(name);
                    targets.push({ uid: null, requestedName: name });
                }
            }

            if (targets.length > MAX_SESSION_STATUS_BATCH) {
                throw jsonrpc.INVALID_PARAMS(`Total targets must not exceed ${MAX_SESSION_STATUS_BATCH}`);
            }

            // Batch hydrate user records via MGET
            const existingUids = targets.map((t) => t.uid).filter(Boolean);
            const userDocs = new Map();
            if (existingUids.length > 0) {
                const rawUsers = await redisClient.mGet(existingUids.map((u) => `${config.redis.userPrefix}${u}`));
                existingUids.forEach((u, idx) => {
                    if (!rawUsers[idx]) return;
                    try {
                        userDocs.set(u, JSON.parse(rawUsers[idx]));
                    } catch (_) { /* ignore malformed */ }
                });
            }

            // Cross-path authz parity: delegated non-admin callers cannot probe protected admin/operator accounts
            if (isDelegatedNonAdmin) {
                for (const [u, doc] of userDocs.entries()) {
                    if (isProtectedUserAccount(doc) && callerCtx.user !== u) {
                        throw jsonrpc.FORBIDDEN('Non-admin caller cannot inspect protected account session status');
                    }
                }
            }

            // Only ACTIVE accounts (matching Router Scheme F) can have live accepted sessions.
            // Scan each uid's USER:SESSIONS set with bounded per-uid and global caps to prevent pipeline DoS.
            const activeTargetUids = existingUids.filter((u) => {
                const doc = userDocs.get(u);
                return doc && (!doc.status || doc.status === STATUS.ACTIVE);
            });

            const allTokenEntries = [];
            const truncatedUids = new Set();

            for (const u of activeTargetUids) {
                const idxKey = userSessionsKey(u);
                let uidCount = 0;
                const remainingGlobal = MAX_TOTAL_SESSION_TOKENS - allTokenEntries.length;
                if (remainingGlobal <= 0) {
                    truncatedUids.add(u);
                    continue;
                }
                const uidLimit = Math.min(MAX_TOKENS_PER_UID, remainingGlobal);

                if (typeof redisClient.sScanIterator === 'function') {
                    for await (const batch of redisClient.sScanIterator(idxKey, { COUNT: CHUNK })) {
                        const members = Array.isArray(batch) ? batch : [batch];
                        for (const tok of members) {
                            if (uidCount >= uidLimit) {
                                truncatedUids.add(u);
                                break;
                            }
                            allTokenEntries.push({ uid: u, tok });
                            uidCount++;
                        }
                        if (truncatedUids.has(u)) break;
                    }
                } else {
                    const members = await redisClient.sMembers(idxKey);
                    const list = Array.isArray(members) ? members : [];
                    if (list.length > uidLimit) {
                        truncatedUids.add(u);
                    }
                    const slice = list.slice(0, uidLimit);
                    for (const tok of slice) {
                        allTokenEntries.push({ uid: u, tok });
                    }
                }
            }

            // Chunked pipelined TTL reads (<= CHUNK per batch) + O(1)-space min/max aggregation
            const statsByUid = new Map();
            for (let i = 0; i < allTokenEntries.length; i += CHUNK) {
                const batch = allTokenEntries.slice(i, i + CHUNK);
                const multi = redisClient.multi();
                for (const entry of batch) {
                    multi.ttl(sessionKey(entry.tok));
                }
                const ttlResults = await multi.exec();
                if (!Array.isArray(ttlResults)) {
                    throw jsonrpc.INTERNAL_ERROR('Storage error');
                }
                batch.forEach((entry, idx) => {
                    const rem = Number(ttlResults[idx]);
                    // Count both expiring live keys (rem > 0) and persistent live keys (rem === -1)
                    if (!Number.isFinite(rem) || (rem <= 0 && rem !== -1)) return;
                    let st = statsByUid.get(entry.uid);
                    if (!st) {
                        st = { activeCount: 0, maxTtlSec: null, minTtlSec: null };
                        statsByUid.set(entry.uid, st);
                    }
                    st.activeCount++;
                    if (rem > 0) {
                        st.maxTtlSec = st.maxTtlSec === null ? rem : Math.max(st.maxTtlSec, rem);
                        st.minTtlSec = st.minTtlSec === null ? rem : Math.min(st.minTtlSec, rem);
                    }
                });
            }

            const items = targets.map(({ uid, requestedName }) => {
                const doc = uid ? userDocs.get(uid) : null;
                if (!doc) {
                    return {
                        uid: uid || null,
                        name: requestedName || null,
                        exists: false,
                        status: null,
                        slidingSession: false,
                        maxSessionAgeSec: null,
                        activeCount: 0,
                        maxTtlSec: null,
                        minTtlSec: null,
                    };
                }
                const st = statsByUid.get(uid);
                return {
                    uid,
                    name: doc.name || requestedName || null,
                    exists: true,
                    status: doc.status || STATUS.ACTIVE,
                    slidingSession: doc.slidingSession === true,
                    maxSessionAgeSec: Number.isInteger(doc.maxSessionAgeSec) ? doc.maxSessionAgeSec : null,
                    activeCount: st ? st.activeCount : 0,
                    maxTtlSec: st ? st.maxTtlSec : null,
                    minTtlSec: st ? st.minTtlSec : null,
                    ...(truncatedUids.has(uid) ? { truncated: true } : {}),
                };
            });

            return { items };
        } catch (err) {
            if (err && err.code) throw err;
            console.error(err);
            throw jsonrpc.INTERNAL_ERROR('Storage error');
        }
    },

    /**
     * resolvePrincipals
     * @why Batch read-only, desensitized lookup of principal display name, kind, botClass,
     *      and lifecycle status across internal users (`user:`), bots (`user:bot:`), and
     *      external passports (`USER:PASSPORT:`). Eliminates cross-service raw Redis reads
     *      of `user:{uid}` while never exposing credentials, permits, contact info, or devices.
     */
    async resolvePrincipals(params = {}, callerCtx = {}) {
        if (callerCtx && callerCtx.isAdmin === false && callerCtx.principalType === 'integrator') {
            throw jsonrpc.FORBIDDEN('External integrator bot cannot resolve principal directory');
        }
        const rawUids = params?.uids;
        if (!Array.isArray(rawUids) || rawUids.length === 0) {
            throw jsonrpc.INVALID_PARAMS('uids must be a non-empty array');
        }
        if (rawUids.length > MAX_SESSION_STATUS_RAW_INPUT) {
            throw jsonrpc.INVALID_PARAMS(`uids length must not exceed ${MAX_SESSION_STATUS_RAW_INPUT}`);
        }

        const uniqueUids = [];
        const seen = new Set();
        for (const raw of rawUids) {
            if (typeof raw !== 'string') {
                throw jsonrpc.INVALID_PARAMS('Each uid must be a non-empty string');
            }
            const uid = raw.trim();
            if (!uid || uid.length > 128 || /[\s*?\x00-\x1f\x7f]/.test(uid)) {
                throw jsonrpc.INVALID_PARAMS('Each uid must be a valid non-empty string without whitespace, wildcards, or control chars');
            }
            if (!seen.has(uid)) {
                seen.add(uid);
                uniqueUids.push(uid);
            }
        }
        if (uniqueUids.length > MAX_SESSION_STATUS_BATCH) {
            throw jsonrpc.INVALID_PARAMS(`Deduplicated uids count must not exceed ${MAX_SESSION_STATUS_BATCH}`);
        }

        const mGetKeys = async (keys) => {
            if (!keys.length) return [];
            if (typeof redisClient.mGet === 'function') {
                return redisClient.mGet(keys);
            }
            return Promise.all(keys.map((k) => redisClient.get(k)));
        };

        const parseJsonSafe = (raw) => {
            if (!raw || typeof raw !== 'string') return null;
            try {
                const parsed = JSON.parse(raw);
                return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
            } catch (_) {
                return null;
            }
        };

        const userPrefix = config.redis?.userPrefix || 'user:';
        const botPrefix = config.redis?.bot?.prefix || 'user:bot:';
        const passportPrefix = config.redis?.passport?.prefix || 'USER:PASSPORT:';
        const expectedUidLen = config.idLengths?.user || 16;

        try {
            // Strictly partition by validated keyspace syntax so malformed IDs (e.g. `bot:system.*`,
            // `OTP:*`, `LOCK:*`, `ids`) can never cross Redis namespaces or probe OTP records.
            const systemUids = uniqueUids.filter((u) => BOT_UID_RE.test(u));
            const humanUidCandidates = uniqueUids.filter((u) => !u.startsWith('system.') && validateId(u, expectedUidLen));
            const passportOnlyCandidates = uniqueUids.filter(
                (u) => !u.startsWith('system.') && !validateId(u, expectedUidLen) && !RESERVED_PASSPORT_KEY_RE.test(u)
            );

            const resolved = new Map();

            // 1. system.* bot principals: check user:bot:{uid} first, fallback to legacy user:{uid}
            if (systemUids.length > 0) {
                const botRaws = await mGetKeys(systemUids.map((u) => `${botPrefix}${u}`));
                const legacyBotFallbacks = [];
                systemUids.forEach((uid, idx) => {
                    const doc = parseJsonSafe(botRaws[idx]);
                    if (doc && doc.id === uid) {
                        const status = typeof doc.status === 'string' && doc.status ? doc.status : STATUS.ACTIVE;
                        resolved.set(uid, {
                            id: uid,
                            exists: true,
                            name: (typeof doc.name === 'string' && doc.name.trim()) ? doc.name.trim() : uid,
                            kind: 'bot',
                            botClass: isIntegratorBotClass(doc.botClass) ? 'integrator' : 'internal',
                            status,
                            disabled: status !== STATUS.ACTIVE,
                        });
                    } else {
                        legacyBotFallbacks.push(uid);
                    }
                });
                if (legacyBotFallbacks.length > 0) {
                    const legacyRaws = await mGetKeys(legacyBotFallbacks.map((u) => `${userPrefix}${u}`));
                    legacyBotFallbacks.forEach((uid, idx) => {
                        const doc = parseJsonSafe(legacyRaws[idx]);
                        if (!doc || doc.id !== uid) return;
                        const status = typeof doc.status === 'string' && doc.status ? doc.status : STATUS.ACTIVE;
                        resolved.set(uid, {
                            id: uid,
                            exists: true,
                            name: (typeof doc.name === 'string' && doc.name.trim()) ? doc.name.trim() : uid,
                            kind: 'bot',
                            botClass: isIntegratorBotClass(doc.botClass) ? 'integrator' : 'internal',
                            status,
                            disabled: status !== STATUS.ACTIVE,
                        });
                    });
                }
            }

            // 2. Valid Base58 internal user UIDs: check user:{uid}
            const passportFallbackFromHuman = [];
            if (humanUidCandidates.length > 0) {
                const userRaws = await mGetKeys(humanUidCandidates.map((u) => `${userPrefix}${u}`));
                humanUidCandidates.forEach((uid, idx) => {
                    const doc = parseJsonSafe(userRaws[idx]);
                    if (doc) {
                        const status = typeof doc.status === 'string' && doc.status ? doc.status : STATUS.ACTIVE;
                        const isBot = doc.type === 'bot';
                        resolved.set(uid, {
                            id: uid,
                            exists: true,
                            name: (typeof doc.name === 'string' && doc.name.trim()) ? doc.name.trim() : uid,
                            kind: isBot ? 'bot' : 'human',
                            botClass: isBot ? (isIntegratorBotClass(doc.botClass) ? 'integrator' : 'internal') : null,
                            status,
                            disabled: status !== STATUS.ACTIVE,
                        });
                    } else if (!RESERVED_PASSPORT_KEY_RE.test(uid)) {
                        passportFallbackFromHuman.push(uid);
                    }
                });
            }

            // 3. Passport anchors: check USER:PASSPORT:{uid} and verify real passport document shape
            const passportCandidates = [...passportOnlyCandidates, ...passportFallbackFromHuman];
            if (passportCandidates.length > 0) {
                const passportRaws = await mGetKeys(passportCandidates.map((u) => `${passportPrefix}${u}`));
                passportCandidates.forEach((uid, idx) => {
                    const doc = parseJsonSafe(passportRaws[idx]);
                    if (!doc || doc.id !== uid || (typeof doc.role !== 'string' && typeof doc.bot !== 'string')) return;
                    const status = typeof doc.status === 'string' && doc.status ? doc.status : STATUS.ACTIVE;
                    resolved.set(uid, {
                        id: uid,
                        exists: true,
                        name: (typeof doc.name === 'string' && doc.name.trim()) ? doc.name.trim() : uid,
                        kind: 'passport',
                        botClass: null,
                        status,
                        disabled: status !== STATUS.ACTIVE,
                    });
                });
            }

            const items = uniqueUids.map((uid) => resolved.get(uid) || {
                id: uid,
                exists: false,
                name: null,
                kind: null,
                botClass: null,
                status: null,
                disabled: false,
            });
            return { items };
        } catch (err) {
            if (err && err.code) throw err;
            console.error(err);
            throw jsonrpc.INTERNAL_ERROR('Storage error');
        }
    },

    /**
     * remove
     * @why Implements "Soft Delete" by flagging status and marking deletion time.
     * @attention Keeps user data in Redis but excludes from default lists.
     */
    async remove(params) {
        const id = params.id || params.uid;
        if (!id) throw jsonrpc.MISSING_PARAM('id');
        if (!validateId(id, config.idLengths?.user || 16)) throw jsonrpc.INVALID_PARAMS('Invalid ID format');

        try {
            const userDataStr = await redisClient.get(`${config.redis.userPrefix}${id}`);
            if (!userDataStr) throw jsonrpc.USER_NOT_FOUND();

            const userData = JSON.parse(userDataStr);
            // Re-run the kill even when already DELETED: makes the call idempotent in effect
            // rather than just in status, so a retry after a partial failure still converges.
            if (userData.status === STATUS.DELETED) {
                return { success: true, message: 'Already deleted', revoked: await killSessions(id) };
            }

            userData.status = STATUS.DELETED;
            userData.deletedAt = new Date().toISOString();

            await redisClient.set(`${config.redis.userPrefix}${id}`, JSON.stringify(userData));
            // Retire active signing key to HISTORY on soft-delete
            const signKeyPrefix = config.redis?.signKeyPrefix || 'USER:SIGNKEY:';
            const rawSignKey = await redisClient.get(`${signKeyPrefix}${id}`);
            if (rawSignKey) {
                try {
                    const doc = JSON.parse(rawSignKey);
                    if (doc && doc.publicKey && typeof redisClient.sAdd === 'function') {
                        await redisClient.sAdd(`${signKeyPrefix}HISTORY:${id}`, doc.publicKey);
                    }
                } catch (_) { /* ignore */ }
                await redisClient.del(`${signKeyPrefix}${id}`);
            }
            // Deletion implies revocation — loginRequest() already refuses NEW logins for a
            // DELETED account, but sessions handed out BEFORE the delete outlived it.
            const revoked = await killSessions(id);
            return { success: true, id, revoked };
        } catch (err) {
            if (err.code) throw err;
            throw jsonrpc.INTERNAL_ERROR('Internal error');
        }
    }
    };
};
