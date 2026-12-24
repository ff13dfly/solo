const crypto = require('crypto');
const jsonrpc = require('../handlers/jsonrpc');
const logger = require('../../../library/logger');
const { walContext } = require('../../../library/entity');
const createSessions = require('./sessions');
const { isReservedAnchorSyntax } = require('./anchors');
const { isProtectedUserAccount } = require('./role');

const BOT_UID_PREFIX = 'system.';
const BOT_UID_RE = /^system\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BOT_TOKEN_TTL_SEC = 24 * 60 * 60; // 24 hours
const VALID_BOT_CLASSES = new Set(['internal', 'integrator']);

function isIntegratorClass(raw) {
    return typeof raw === 'string' && raw.trim().toLowerCase() === 'integrator';
}

function normalizeBotClass(raw, { allowEmpty = false } = {}) {
    if (raw === undefined || raw === null || raw === '') {
        if (allowEmpty) return 'internal';
        throw jsonrpc.INVALID_PARAMS('botClass must be "internal" or "integrator"');
    }
    if (typeof raw !== 'string') {
        throw jsonrpc.INVALID_PARAMS('botClass must be "internal" or "integrator"');
    }
    const clean = raw.trim().toLowerCase();
    if (!VALID_BOT_CLASSES.has(clean)) {
        throw jsonrpc.INVALID_PARAMS('botClass must be "internal" or "integrator"');
    }
    return clean;
}

module.exports = (redisClient, config) => {
    const KEY = config.redis.bot;

    function botKey(uid) { return `${KEY.prefix}${uid}`; }

    async function getBot(uid) {
        const raw = await redisClient.get(botKey(uid));
        if (!raw) throw jsonrpc.USER_NOT_FOUND();
        return JSON.parse(raw);
    }

    // §7.3 Authority enforcement: bot permits must enumerate methods explicitly.
    // allow_all bypasses the minimum-privilege constraint that §7.6 risk 2 mitigation
    // depends on. Reject any attempt to set it.
    function assertPermitSafe(permit) {
        if (permit && permit.allow_all !== undefined && permit.allow_all !== false) {
            throw jsonrpc.INVALID_PARAMS('Bot permit must not set allow_all; enumerate services.method explicitly');
        }
    }

    function issueSession(uid, permit, botClass = 'internal') {
        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = Date.now() + BOT_TOKEN_TTL_SEC * 1000;
        const normalizedClass = isIntegratorClass(botClass) ? 'integrator' : 'internal';
        const sessionData = {
            uid,
            name: uid,
            type: 'bot',
            botClass: normalizedClass,
            principalType: normalizedClass === 'integrator' ? 'integrator' : 'system',
            permit,
            role: 'user',
            loginAt: new Date().toISOString(),
        };
        return { token, expiresAt, sessionData };
    }

    // Session persistence + revocation live in logic/sessions.js — ONE copy, shared with
    // the human login path. They used to be private to this module, which is exactly how
    // the human path ended up minting sessions nobody could revoke.
    const sessions = createSessions(redisClient, config);
    const killSessions = sessions.killSessions;
    const persistSession = (uid, token, sessionData) =>
        sessions.persistSession(uid, token, BOT_TOKEN_TTL_SEC, sessionData);

    return {
        // ── CRUD ────────────────────────────────────────────────────────────

        async create({ uid, permit, desc, botClass }) {
            if (!uid) throw jsonrpc.MISSING_PARAM('uid');
            if (typeof uid !== 'string' || !uid.startsWith(BOT_UID_PREFIX) || !BOT_UID_RE.test(uid)) {
                throw jsonrpc.INVALID_PARAMS(`Bot uid must match ${BOT_UID_RE}`);
            }
            assertPermitSafe(permit);
            const normalizedClass = normalizeBotClass(botClass, { allowEmpty: true });

            const exists = await redisClient.get(botKey(uid));
            if (exists) throw jsonrpc.INVALID_PARAMS(`Bot "${uid}" already exists`);

            const bot = {
                id: uid,
                name: uid,
                type: 'bot',
                botClass: normalizedClass,
                hash: null,
                permit: permit || { allow_all: false, services: {} },
                desc: desc || '',
                createdAt: new Date().toISOString(),
                status: 'ACTIVE',
            };

            const multi = redisClient.multi();
            multi.set(botKey(uid), JSON.stringify(bot));
            multi.sAdd(KEY.idsSet, uid);
            await multi.exec();

            return { id: uid };
        },

        async list() {
            const uids = await redisClient.sMembers(KEY.idsSet);
            if (!uids.length) return { items: [] };
            const items = await Promise.all(
                uids.map(async uid => {
                    const raw = await redisClient.get(botKey(uid));
                    return raw ? JSON.parse(raw) : null;
                })
            );
            return { items: items.filter(Boolean).sort((a, b) => a.id.localeCompare(b.id)) };
        },

        async get({ uid }) {
            if (!uid) throw jsonrpc.MISSING_PARAM('uid');
            return getBot(uid);
        },

        async update({ uid, permit, desc, botClass }) {
            if (!uid) throw jsonrpc.MISSING_PARAM('uid');
            assertPermitSafe(permit);
            const bot = await getBot(uid);
            const prevClass = isIntegratorClass(bot.botClass) ? 'integrator' : 'internal';
            if (permit !== undefined) bot.permit = permit;
            if (desc !== undefined) bot.desc = desc;
            let downgradedToIntegrator = false;
            if (botClass !== undefined) {
                const nextClass = normalizeBotClass(botClass, { allowEmpty: false });
                if (prevClass !== 'integrator' && nextClass === 'integrator') {
                    downgradedToIntegrator = true;
                }
                bot.botClass = nextClass;
            }
            bot.updatedAt = new Date().toISOString();
            await redisClient.set(botKey(uid), JSON.stringify(bot));
            if (downgradedToIntegrator) {
                // Immediately invalidate stale internal-system session snapshots on downgrade
                await killSessions(uid);
            }
            return { id: uid };
        },

        async remove({ uid }) {
            if (!uid) throw jsonrpc.MISSING_PARAM('uid');
            await getBot(uid); // throws if not found
            const multi = redisClient.multi();
            multi.del(botKey(uid));
            multi.sRem(KEY.idsSet, uid);
            await multi.exec();
            const revoked = await killSessions(uid);
            return { id: uid, revoked };
        },

        // ── TOKEN OPERATIONS ─────────────────────────────────────────────────

        /**
         * Admin issues an initial token for a bot account (Bootstrap step).
         * Called from portal/system Bot Accounts page.
         */
        async issueToken({ uid }) {
            if (!uid) throw jsonrpc.MISSING_PARAM('uid');
            const bot = await getBot(uid);
            if (bot.status !== 'ACTIVE') throw jsonrpc.INVALID_PARAMS(`Bot "${uid}" is not active`);

            const { token, expiresAt, sessionData } = issueSession(uid, bot.permit, bot.botClass);
            await persistSession(uid, token, sessionData);

            // §7.6 risk-1 mitigation: every bot token issuance is recorded so
            // anomalous frequency can be detected and individual events traced.
            // Token jti = first 12 hex chars (enough to disambiguate, not full secret).
            const issuer = walContext.getStore()?.uid || null;
            const tokenJti = token.slice(0, 12);
            try {
                logger.insert(`BOT:ISSUE_TOKEN:${uid}`, {
                    op: 'bot.issue.token',
                    bot: uid,
                    issuer,
                    tokenJti,
                    expiresAt,
                    stamp: Date.now(),
                });
            } catch (e) {
                console.error(`[bot.audit] Failed to log token issuance for ${uid}: ${e.message}`);
            }

            return { token, expiresAt };
        },

        /**
         * Bot service refreshes its own token (called by library/relay.js via Router).
         * Caller identity is enforced by Router: req.user.user === the bot's uid.
         *
         * @why Implementing caller.uid === token.sub check: Router already validates
         *      the session and injects x-router-token with the caller's uid.
         *      So req.user.user IS the token's sub — the check is structurally enforced.
         */
        async tokenRefresh(params, callerUid) {
            if (!callerUid) throw jsonrpc.UNAUTHORIZED();
            const bot = await getBot(callerUid).catch(() => null);
            if (!bot || bot.type !== 'bot') {
                throw jsonrpc.INVALID_PARAMS('token.refresh is only available to bot accounts');
            }
            if (bot.status !== 'ACTIVE') {
                throw jsonrpc.INVALID_PARAMS(`Bot "${callerUid}" is not active`);
            }

            const { token, expiresAt, sessionData } = issueSession(callerUid, bot.permit, bot.botClass);
            await persistSession(callerUid, token, sessionData);
            return { token, expiresAt };
        },

        /**
         * Admin (or delegated service bot for non-admin/non-operator accounts):
         * revoke ALL live session tokens of a uid (leak response / deactivate a seat or bot).
         * security.md option (b): reads the USER:SESSIONS:{uid} reverse index, DELs each
         * session:{token}, then clears the index. Any later request with those tokens
         * resolves to guest at the Router (session key gone) → rejected immediately.
         */
        async revoke({ uid } = {}, callerCtx = {}) {
            if (uid === undefined || uid === null || uid === '') throw jsonrpc.MISSING_PARAM('uid');
            if (typeof uid !== 'string' || !uid.trim() || /[\s*?\x00-\x1f]/.test(uid)) {
                throw jsonrpc.INVALID_PARAMS('uid must be a non-empty string without whitespace or wildcards');
            }
            const cleanUid = uid.trim();
            const isDelegatedNonAdmin = callerCtx && callerCtx.isAdmin === false;
            if (isDelegatedNonAdmin) {
                if (cleanUid.startsWith('system.') || isReservedAnchorSyntax(cleanUid)) {
                    throw jsonrpc.FORBIDDEN('Non-admin caller cannot revoke tokens of a system or reserved principal');
                }
                const userPrefix = config.redis?.userPrefix || 'user:';
                const passportPrefix = config.redis?.passport?.prefix || 'USER:PASSPORT:';
                const [rawUser, rawPassport] = await Promise.all([
                    redisClient.get(`${userPrefix}${cleanUid}`),
                    redisClient.get(`${passportPrefix}${cleanUid}`),
                ]);
                if (!rawUser && !rawPassport) {
                    throw jsonrpc.FORBIDDEN('Non-admin caller cannot revoke tokens of an unverified or administrative account');
                }
                if (rawUser) {
                    let userData = null;
                    try { userData = JSON.parse(rawUser); } catch (_) { userData = null; }
                    if (!userData || typeof userData !== 'object') {
                        throw jsonrpc.FORBIDDEN('Cannot verify target account privileges for non-admin token revocation');
                    }
                    if (isProtectedUserAccount(userData) && callerCtx.user !== cleanUid) {
                        throw jsonrpc.FORBIDDEN('Non-admin caller cannot revoke tokens of an admin or operator account');
                    }
                }
            }
            const revoked = await killSessions(cleanUid);

            const issuer = walContext.getStore()?.uid || callerCtx?.user || null;
            try {
                logger.insert(`BOT:REVOKE_TOKEN:${cleanUid}`, {
                    op: 'token.revoke', target: cleanUid, issuer, revoked, stamp: Date.now(),
                });
            } catch (e) {
                console.error(`[bot.audit] Failed to log token revoke for ${cleanUid}: ${e.message}`);
            }
            return { uid: cleanUid, revoked };
        },

        // ── REVERSIBLE SUSPENSION ────────────────────────────────────────────
        // The gap this closes: stopping a bot used to mean delete (destructive) or
        // revoke (defeated by self-refresh — a still-ACTIVE bot just re-issues).
        // suspend = status gate + kill live sessions: refresh/issue are blocked by
        // the existing ACTIVE read-gates, and the Router's Scheme F lookup rejects
        // any session of a non-ACTIVE bot immediately. Fully reversible via resume.

        async suspend({ uid }) {
            if (!uid) throw jsonrpc.MISSING_PARAM('uid');
            const bot = await getBot(uid);
            if (bot.status === 'SUSPENDED') return { id: uid, status: 'SUSPENDED', revoked: 0 };

            bot.status = 'SUSPENDED';
            bot.updatedAt = new Date().toISOString();
            await redisClient.set(botKey(uid), JSON.stringify(bot));
            const revoked = await killSessions(uid);

            const issuer = walContext.getStore()?.uid || null;
            try {
                logger.insert(`BOT:SUSPEND:${uid}`, {
                    op: 'bot.suspend', target: uid, issuer, revoked, stamp: Date.now(),
                });
            } catch (e) {
                console.error(`[bot.audit] Failed to log suspend for ${uid}: ${e.message}`);
            }
            return { id: uid, status: 'SUSPENDED', revoked };
        },

        async resume({ uid }) {
            if (!uid) throw jsonrpc.MISSING_PARAM('uid');
            const bot = await getBot(uid);
            if (bot.status === 'ACTIVE') return { id: uid, status: 'ACTIVE' };

            bot.status = 'ACTIVE';
            bot.updatedAt = new Date().toISOString();
            await redisClient.set(botKey(uid), JSON.stringify(bot));

            const issuer = walContext.getStore()?.uid || null;
            try {
                logger.insert(`BOT:SUSPEND:${uid}`, {
                    op: 'bot.resume', target: uid, issuer, stamp: Date.now(),
                });
            } catch (e) {
                console.error(`[bot.audit] Failed to log resume for ${uid}: ${e.message}`);
            }
            // Sessions were revoked at suspend time — admin re-issues a token
            // (user.bot.issue.token + {svc}.token.set) to bring the bot back online.
            return { id: uid, status: 'ACTIVE' };
        },
    };
};
