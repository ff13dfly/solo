const authHandlers = require('../handlers/auth');

// --- Mock Infrastructure ---
class MockRedisClient {
    constructor() {
        this.data = new Map();
        this.ttls = new Map();
        this.isOpen = true;
        this.expireCalls = [];
        this.ttlCalls = [];
    }
    async get(key) { return this.data.get(key) || null; }
    async set(key, val) { this.data.set(key, val); }
    async expire(key, ttl) { this.expireCalls.push({ key, ttl }); this.ttls.set(key, ttl); return 1; }
    async ttl(key) {
        this.ttlCalls.push(key);
        if (!this.data.has(key)) return -2;
        return this.ttls.has(key) ? this.ttls.get(key) : -1;
    }
}

describe('Auth Handler', () => {

    // ─────────────────────────────────────────────────────────────────────────
    describe('extractToken', () => {
        test('extracts from Authorization Bearer header', () => {
            const req = { headers: { 'authorization': 'Bearer token123' } };
            expect(authHandlers.extractToken(req)).toBe('token123');
        });

        test('extracts from x-admin-token header', () => {
            const req = { headers: { 'x-admin-token': 'adminSecret' } };
            expect(authHandlers.extractToken(req)).toBe('adminSecret');
        });

        test('returns null if no token found', () => {
            const req = { headers: {} };
            expect(authHandlers.extractToken(req)).toBeNull();
        });
    });

    // ─────────────────────────────────────────────────────────────────────────
    describe('isAdmin', () => {
        test('returns true when allow_all is true', () => {
            expect(authHandlers.isAdmin({ permit: { allow_all: true } })).toBe(true);
        });

        test('returns false when allow_all is false', () => {
            expect(authHandlers.isAdmin({ permit: { allow_all: false } })).toBe(false);
        });

        test('returns false when permit is missing', () => {
            expect(authHandlers.isAdmin({})).toBe(false);
        });

        test('returns false when sessionUser is null', () => {
            expect(authHandlers.isAdmin(null)).toBe(false);
        });
    });

    describe('isLoopbackRequest', () => {
        test('true for IPv4 / IPv6 / IPv4-mapped loopback ip or socket remoteAddress', () => {
            expect(authHandlers.isLoopbackRequest({ ip: '127.0.0.1' })).toBe(true);
            expect(authHandlers.isLoopbackRequest({ ip: '::1' })).toBe(true);
            expect(authHandlers.isLoopbackRequest({ ip: '::ffff:127.0.0.1' })).toBe(true);
            expect(authHandlers.isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' } })).toBe(true);
        });

        test('false for remote ip, even with Host/hostname spoofed to localhost', () => {
            expect(authHandlers.isLoopbackRequest({ ip: '10.0.0.5', hostname: 'localhost' })).toBe(false);
            expect(authHandlers.isLoopbackRequest({ ip: '203.0.113.7', hostname: 'localhost' })).toBe(false);
            expect(authHandlers.isLoopbackRequest({ hostname: 'localhost' })).toBe(false);
        });

        test('false for a nullish request', () => {
            expect(authHandlers.isLoopbackRequest(undefined)).toBe(false);
            expect(authHandlers.isLoopbackRequest({})).toBe(false);
        });
    });

    // ─────────────────────────────────────────────────────────────────────────
    describe('checkPermission', () => {
        const permit = {
            allow_all: false,
            services: {
                'crm': ['crm.create', 'crm.read'],
                'finance': ['*']
            }
        };

        test('allow_all bypasses all checks', () => {
            expect(authHandlers.checkPermission({ allow_all: true }, 'any', 'any.method')).toBe(true);
        });

        test('null permit is denied', () => {
            expect(authHandlers.checkPermission(null, 'crm', 'crm.read')).toBe(false);
        });

        test('undefined permit is denied', () => {
            expect(authHandlers.checkPermission(undefined, 'crm', 'crm.read')).toBe(false);
        });

        test('empty services object is denied', () => {
            expect(authHandlers.checkPermission({ allow_all: false, services: {} }, 'crm', 'crm.read')).toBe(false);
        });

        test('service not in permit is denied', () => {
            expect(authHandlers.checkPermission(permit, 'hr', 'hr.read')).toBe(false);
        });

        test('wildcard grants access to any method on that service', () => {
            expect(authHandlers.checkPermission(permit, 'finance', 'finance.transfer')).toBe(true);
        });

        test('exact method match is allowed', () => {
            expect(authHandlers.checkPermission(permit, 'crm', 'crm.read')).toBe(true);
        });

        test('unlisted method on known service is denied', () => {
            expect(authHandlers.checkPermission(permit, 'crm', 'crm.delete')).toBe(false);
        });

        test('second method in list is allowed', () => {
            expect(authHandlers.checkPermission(permit, 'crm', 'crm.create')).toBe(true);
        });

        test('cross-service access with multi-service permit is denied', () => {
            const multiPermit = { services: { erp: ['*'], commodity: ['*'] } };
            expect(authHandlers.checkPermission(multiPermit, 'authority', 'user.create')).toBe(false);
        });

        test('empty method list on service is denied', () => {
            expect(authHandlers.checkPermission({ services: { erp: [] } }, 'erp', 'erp.stock.query')).toBe(false);
        });

        test('missing services field is denied', () => {
            expect(authHandlers.checkPermission({ allow_all: false }, 'crm', 'crm.read')).toBe(false);
        });
    });

    // ─────────────────────────────────────────────────────────────────────────
    describe('resolveSessionUser', () => {
        let mockRedis;

        beforeEach(() => {
            mockRedis = new MockRedisClient();
            if (typeof authHandlers._resetRenewalCacheForTest === 'function') {
                authHandlers._resetRenewalCacheForTest();
            }
        });

        test('returns guest when no token provided', async () => {
            const user = await authHandlers.resolveSessionUser(null, mockRedis);
            expect(user.username).toBe('guest');
            expect(user.permit.allow_all).toBe(false);
        });

        test('returns guest when redis is null', async () => {
            const user = await authHandlers.resolveSessionUser('sometoken', null);
            expect(user.username).toBe('guest');
        });

        test('returns guest when redis is closed', async () => {
            mockRedis.isOpen = false;
            const user = await authHandlers.resolveSessionUser('sometoken', mockRedis);
            expect(user.username).toBe('guest');
        });

        test('returns guest when token not found in redis', async () => {
            const user = await authHandlers.resolveSessionUser('missing-token', mockRedis);
            expect(user.username).toBe('guest');
        });

        test('returns guest and does not throw on corrupted session JSON', async () => {
            await mockRedis.set('session:badtoken', '{{broken json}}');
            const user = await authHandlers.resolveSessionUser('badtoken', mockRedis);
            expect(user.username).toBe('guest');
        });

        test('returns session user when session found in redis (no uid)', async () => {
            const session = { username: 'alice', permit: { allow_all: false, services: { erp: ['*'] } } };
            await mockRedis.set('session:validToken', JSON.stringify(session));
            const user = await authHandlers.resolveSessionUser('validToken', mockRedis);
            expect(user.username).toBe('alice');
            expect(user.permit.services.erp).toContain('*');
        });

        // ── constraints 反序列化（Redis JSON → sessionUser.permit.constraints）─
        test('[constraints] survives JSON round-trip via session path', async () => {
            const constraints = { maxAmount: 5000, region: 'cn', allowedWarehouses: ['WH01', 'WH02'] };
            const session = { username: 'dave', permit: { allow_all: false, services: { erp: ['*'] }, constraints } };
            await mockRedis.set('session:consTok', JSON.stringify(session));
            const user = await authHandlers.resolveSessionUser('consTok', mockRedis);
            expect(user.permit.constraints).toEqual(constraints);
        });

        test('[constraints] absent in session defaults to missing (not injected)', async () => {
            const session = { username: 'eve', permit: { allow_all: false, services: {} } };
            await mockRedis.set('session:noConsTok', JSON.stringify(session));
            const user = await authHandlers.resolveSessionUser('noConsTok', mockRedis);
            // constraints 不存在时不应被注入为 {}，保持原样
            expect(user.permit.constraints).toBeUndefined();
        });

        // ── Scheme F hot-refresh for BOTS (user:bot:{uid}) ──────────────────
        // Humans live at user:{uid} and were always hot-refreshed; bots kept their
        // issuance-time permit snapshot until token TTL. Now the bot key is
        // consulted too — permit edits and suspension bite live sessions.

        test('[Scheme F bot] bot session hot-refreshes its permit from user:bot:{uid}', async () => {
            const stale = { uid: 'system.worker', username: 'system.worker', permit: { allow_all: false, services: { collection: ['*'] } } };
            await mockRedis.set('session:botToken', JSON.stringify(stale));
            await mockRedis.set('user:bot:system.worker', JSON.stringify({
                id: 'system.worker', type: 'bot', status: 'ACTIVE',
                permit: { allow_all: false, services: { notification: ['notification.send'] } },
            }));

            const user = await authHandlers.resolveSessionUser('botToken', mockRedis);
            // live session sees the CURRENT permit, not the issuance snapshot
            expect(user.permit.services.notification).toContain('notification.send');
            expect(user.permit.services.collection).toBeUndefined();
        });

        test('[Scheme F bot] suspended bot resolves to guest even with a live session token', async () => {
            const session = { uid: 'system.paused', username: 'system.paused', permit: { allow_all: false, services: { collection: ['*'] } } };
            await mockRedis.set('session:pausedToken', JSON.stringify(session));
            await mockRedis.set('user:bot:system.paused', JSON.stringify({
                id: 'system.paused', type: 'bot', status: 'SUSPENDED',
                permit: { allow_all: false, services: { collection: ['*'] } },
            }));

            const user = await authHandlers.resolveSessionUser('pausedToken', mockRedis);
            expect(user.username).toBe('guest');
            expect(user.permit.allow_all).toBe(false);
        });

        test('[Scheme F bot] bot with no bot record keeps its session permit (no false rejection)', async () => {
            const session = { uid: 'system.legacy', username: 'system.legacy', permit: { allow_all: false, services: { planner: ['*'] } } };
            await mockRedis.set('session:legacyToken', JSON.stringify(session));

            const user = await authHandlers.resolveSessionUser('legacyToken', mockRedis);
            expect(user.permit.services.planner).toContain('*');
        });

        // ── Scheme F: Dynamic Permission Loading ───────────────────────────
        test('[Scheme F] loads fresh permit from user record when uid present', async () => {
            const oldPermit = { allow_all: false, services: { erp: ['erp.stock.query'] } };
            const newPermit = { allow_all: false, services: { erp: ['*'] } };
            await mockRedis.set('session:tok', JSON.stringify({ uid: '42', username: 'bob', permit: oldPermit }));
            await mockRedis.set('user:42', JSON.stringify({ permit: newPermit }));
            const user = await authHandlers.resolveSessionUser('tok', mockRedis);
            expect(user.permit.services.erp).toContain('*');
        });

        test('[Scheme F] constraints in user record override session constraints', async () => {
            const sessionConstraints = { maxAmount: 1000 };
            const userConstraints = { maxAmount: 9999, region: 'global' };
            await mockRedis.set('session:schFConsTok', JSON.stringify({
                uid: 'cf1', username: 'frank',
                permit: { allow_all: false, services: {}, constraints: sessionConstraints }
            }));
            await mockRedis.set('user:cf1', JSON.stringify({
                permit: { allow_all: false, services: {}, constraints: userConstraints }
            }));
            const user = await authHandlers.resolveSessionUser('schFConsTok', mockRedis);
            // Scheme F 整体替换 permit，user record 的 constraints 优先
            expect(user.permit.constraints).toEqual(userConstraints);
        });

        // ── Account lifecycle gates (docs/feedback/done/account-deletion-does-not-
        //    revoke-live-sessions.md) ──────────────────────────────────────────
        // This block used to assert the opposite: an internal session whose user record
        // was gone "fell back" to the permit frozen in at login. That fallback WAS the
        // hole — deleting an account left every already-issued token authorized until
        // TTL, and admin/operator tokens renew their own TTL on every request.

        test('[lifecycle] hard-deleted internal account resolves to guest (record gone)', async () => {
            const sessionPermit = { allow_all: false, services: { erp: ['erp.stock.query'] } };
            await mockRedis.set('session:tok2', JSON.stringify({
                uid: '99', username: 'bob', type: 'internal', permit: sessionPermit,
            }));
            // user:99 deliberately absent — this is what destroy() leaves behind
            const user = await authHandlers.resolveSessionUser('tok2', mockRedis);
            expect(user.username).toBe('guest');
            expect(user.permit.allow_all).toBe(false);
            expect(user.permit.services).toEqual({});
        });

        test('[lifecycle] soft-deleted account resolves to guest even with a live token', async () => {
            await mockRedis.set('session:delTok', JSON.stringify({
                uid: 'd1', username: 'deleted-dave', permit: { allow_all: true, services: {} },
            }));
            await mockRedis.set('user:d1', JSON.stringify({
                status: 'DELETED', deletedAt: '2026-09-22T00:00:00.000Z',
                permit: { allow_all: true, services: {} },
            }));
            const user = await authHandlers.resolveSessionUser('delTok', mockRedis);
            expect(user.username).toBe('guest');
            expect(user.permit.allow_all).toBe(false);
        });

        test('[lifecycle] any non-ACTIVE status rejects, not just DELETED', async () => {
            await mockRedis.set('session:dormTok', JSON.stringify({ uid: 'd2', username: 'dora' }));
            await mockRedis.set('user:d2', JSON.stringify({ status: 'DORMANT', permit: { allow_all: true, services: {} } }));
            const user = await authHandlers.resolveSessionUser('dormTok', mockRedis);
            expect(user.username).toBe('guest');
        });

        test('[lifecycle] record WITHOUT a status field still works (pre-STATUS accounts)', async () => {
            // Truthiness guard, same as the bot branch. A strict !== 'ACTIVE' would lock
            // out every account created before the status field existed.
            await mockRedis.set('session:legacyUsr', JSON.stringify({ uid: 'L1', username: 'legacy' }));
            await mockRedis.set('user:L1', JSON.stringify({ permit: { allow_all: false, services: { erp: ['*'] } } }));
            const user = await authHandlers.resolveSessionUser('legacyUsr', mockRedis);
            expect(user.username).toBe('legacy');
            expect(user.permit.services.erp).toContain('*');
        });

        test('[lifecycle] ACTIVE account is unaffected', async () => {
            await mockRedis.set('session:okTok', JSON.stringify({ uid: 'a1', username: 'alice' }));
            await mockRedis.set('user:a1', JSON.stringify({ status: 'ACTIVE', permit: { allow_all: false, services: { erp: ['*'] } } }));
            const user = await authHandlers.resolveSessionUser('okTok', mockRedis);
            expect(user.username).toBe('alice');
            expect(user.permit.services.erp).toContain('*');
        });

        test('[lifecycle] external passport keeps its permit — it has no user:{uid} record', async () => {
            // Passport anchors live under USER:PASSPORT:, so "no user record" is their
            // NORMAL state and must not be read as "deleted".
            const permit = { allow_all: false, services: { storage: ['*'] }, constraints: { $owner: { value: 'anchor-1' } } };
            await mockRedis.set('session:extTok', JSON.stringify({
                uid: 'anchor-1', name: 'device-1', type: 'external', kind: 'external', role: 'user', permit,
            }));
            const user = await authHandlers.resolveSessionUser('extTok', mockRedis);
            expect(user.permit.services.storage).toContain('*');
            expect(user.permit.constraints.$owner.value).toBe('anchor-1');
        });

        test('[Scheme F] falls back to session permit when user record JSON is corrupted', async () => {
            const sessionPermit = { allow_all: false, services: { erp: ['erp.stock.query'] } };
            await mockRedis.set('session:tok3', JSON.stringify({ uid: '77', username: 'carol', permit: sessionPermit }));
            await mockRedis.set('user:77', '{{broken}}');
            const user = await authHandlers.resolveSessionUser('tok3', mockRedis);
            expect(user.username).toBe('carol');
            expect(user.permit.services.erp).toContain('erp.stock.query');
        });

        test('[refresh-fail] privileged session fails CLOSED when the permit refresh throws', async () => {
            // Continuing on a refresh error means "authorize at the last known privilege
            // level" — for admin/operator that turns a Redis blip into a full bypass.
            await mockRedis.set('session:admBroken', JSON.stringify({
                uid: '88', username: 'root', role: 'admin', permit: { allow_all: true, services: {} },
            }));
            await mockRedis.set('user:88', '{{broken}}');
            const user = await authHandlers.resolveSessionUser('admBroken', mockRedis);
            expect(user.username).toBe('guest');
            expect(user.permit.allow_all).toBe(false);
        });

        test('[refresh-fail] operator tier from categories.POWER also fails closed', async () => {
            await mockRedis.set('session:opBroken', JSON.stringify({
                uid: '89', username: 'op', power: 'operator', permit: { allow_all: false, services: { erp: ['*'] } },
            }));
            await mockRedis.set('user:89', '{{broken}}');
            const user = await authHandlers.resolveSessionUser('opBroken', mockRedis);
            expect(user.username).toBe('guest');
        });

        // ── Session TTL (Sliding Expiration) ───────────────────────────────
        test('admin role triggers session TTL renewal', async () => {
            await mockRedis.set('session:adminTok', JSON.stringify({ username: 'admin', role: 'admin' }));
            await authHandlers.resolveSessionUser('adminTok', mockRedis);
            expect(mockRedis.expireCalls.length).toBeGreaterThan(0);
        });

        test('operator role triggers session TTL renewal', async () => {
            await mockRedis.set('session:opTok', JSON.stringify({ username: 'op', role: 'operator' }));
            await authHandlers.resolveSessionUser('opTok', mockRedis);
            expect(mockRedis.expireCalls.length).toBeGreaterThan(0);
        });

        test('regular user role does NOT trigger TTL renewal', async () => {
            const session = { username: 'user1', role: 'user', permit: { allow_all: false, services: {} } };
            await mockRedis.set('session:userTok', JSON.stringify(session));
            await authHandlers.resolveSessionUser('userTok', mockRedis);
            expect(mockRedis.expireCalls.length).toBe(0);
        });

        // ── Permit Normalization ───────────────────────────────────────────
        test('normalizes string permit "admin" to allow_all object', async () => {
            await mockRedis.set('session:strAdm', JSON.stringify({ username: 'a', permit: 'admin' }));
            const user = await authHandlers.resolveSessionUser('strAdm', mockRedis);
            expect(user.permit.allow_all).toBe(true);
        });

        test('normalizes missing permit + admin role to allow_all true', async () => {
            await mockRedis.set('session:noPermAdm', JSON.stringify({ username: 'a', role: 'admin' }));
            const user = await authHandlers.resolveSessionUser('noPermAdm', mockRedis);
            expect(user.permit.allow_all).toBe(true);
        });

        test('normalizes missing permit + user role to allow_all false', async () => {
            await mockRedis.set('session:noPermUsr', JSON.stringify({ username: 'u', role: 'user' }));
            const user = await authHandlers.resolveSessionUser('noPermUsr', mockRedis);
            expect(user.permit.allow_all).toBe(false);
        });

        test('[P1-1b] hard-deleted bot session (type: "bot") with missing user:bot:{uid} resolves to guest', async () => {
            const session = {
                uid: 'system.deletedbot',
                username: 'system.deletedbot',
                type: 'bot',
                permit: { allow_all: false, services: { planner: ['*'] } }
            };
            await mockRedis.set('session:delBotTok', JSON.stringify(session));
            const user = await authHandlers.resolveSessionUser('delBotTok', mockRedis);
            expect(user.username).toBe('guest');
            expect(user.permit.allow_all).toBe(false);
        });

        test('[P0-4] locked admin session (lockedAt present) does NOT trigger sliding TTL renewal', async () => {
            await mockRedis.set('session:lockedAdm', JSON.stringify({
                username: 'admin', role: 'admin', lockedAt: Date.now(), ttl: 60
            }));
            await authHandlers.resolveSessionUser('lockedAdm', mockRedis);
            expect(mockRedis.expireCalls.length).toBe(0);
        });

        test('[P1-10] checkPermission rejects Object.prototype keys like toString / constructor', () => {
            const permit = { allow_all: false, services: { crm: ['crm.get'] } };
            expect(authHandlers.checkPermission(permit, 'toString', 'call')).toBe(false);
            expect(authHandlers.checkPermission(permit, 'constructor', 'name')).toBe(false);
            expect(authHandlers.checkPermission(permit, '__proto__', 'x')).toBe(false);
        });

        // ── Account-level Throttled Sliding Session Renewal ─────────────────
        test('[slidingSession] normal user with slidingSession=true renews ONLY when remaining TTL < threshold', async () => {
            const SEVEN_DAYS = 86400 * 7;
            const uid = 'slid01';
            const token = 'sliding-tok-1';
            await mockRedis.set(`user:${uid}`, JSON.stringify({
                id: uid, status: 'ACTIVE', slidingSession: true,
                permit: { allow_all: false, services: { hive: ['hive.node.heartbeat'] } },
            }));
            await mockRedis.set(`session:${token}`, JSON.stringify({
                uid, name: 'plugin_47', role: 'user', type: 'internal',
                ttl: SEVEN_DAYS, createdAt: Date.now(), slidingSession: true,
                permit: { allow_all: false, services: { hive: ['hive.node.heartbeat'] } },
            }));

            // Case 1: Remaining TTL (6 days) >= threshold (3 days) -> checks TTL once, does NOT call expire
            mockRedis.ttls.set(`session:${token}`, 86400 * 6);
            await authHandlers.resolveSessionUser(token, mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.ttlCalls.length).toBe(1);
            expect(mockRedis.expireCalls.length).toBe(0);

            // Case 2: Second heartbeat within cooldown window -> throttled, 0 extra TTL/expire calls
            await authHandlers.resolveSessionUser(token, mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.ttlCalls.length).toBe(1);
            expect(mockRedis.expireCalls.length).toBe(0);

            // Case 3: After cooldown, remaining TTL (2 days) < threshold (3 days) -> renews back to 7 days
            authHandlers._resetRenewalCacheForTest();
            mockRedis.ttls.set(`session:${token}`, 86400 * 2);
            await authHandlers.resolveSessionUser(token, mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.ttlCalls.length).toBe(2);
            expect(mockRedis.expireCalls).toEqual([{ key: `session:${token}`, ttl: SEVEN_DAYS }]);
        });

        test('[slidingSession] Scheme F hot-sync: admin disabling slidingSession immediately stops renewal on live session', async () => {
            const SEVEN_DAYS = 86400 * 7;
            const uid = 'slid02';
            const token = 'sliding-tok-2';
            // User record now has slidingSession: false, even though old session snapshot had true
            await mockRedis.set(`user:${uid}`, JSON.stringify({
                id: uid, status: 'ACTIVE', slidingSession: false,
                permit: { allow_all: false, services: { hive: ['hive.node.heartbeat'] } },
            }));
            await mockRedis.set(`session:${token}`, JSON.stringify({
                uid, name: 'plugin_48', role: 'user', type: 'internal',
                ttl: SEVEN_DAYS, createdAt: Date.now(), slidingSession: true,
            }));
            mockRedis.ttls.set(`session:${token}`, 86400 * 1);

            await authHandlers.resolveSessionUser(token, mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(0);
        });

        test('[slidingSession] Scheme F hot-sync: enabling slidingSession takes effect on existing live session without re-login', async () => {
            const SEVEN_DAYS = 86400 * 7;
            const uid = 'slid03';
            const token = 'sliding-tok-3';
            await mockRedis.set(`user:${uid}`, JSON.stringify({
                id: uid, status: 'ACTIVE', slidingSession: true,
                permit: { allow_all: false, services: { hive: ['hive.node.heartbeat'] } },
            }));
            // Old session minted before slidingSession was enabled
            await mockRedis.set(`session:${token}`, JSON.stringify({
                uid, name: 'plugin_49', role: 'user', type: 'internal',
                ttl: SEVEN_DAYS, loginAt: new Date().toISOString(),
            }));
            mockRedis.ttls.set(`session:${token}`, 86400 * 1);

            await authHandlers.resolveSessionUser(token, mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls).toEqual([{ key: `session:${token}`, ttl: SEVEN_DAYS }]);
        });

        test('[slidingSession] respects lockedAt, non-ACTIVE status, bot/external exclusion, and maxSessionAgeSec cap', async () => {
            const SEVEN_DAYS = 86400 * 7;

            // 1. lockedAt blocks renewal
            await mockRedis.set('user:slidLock', JSON.stringify({ id: 'slidLock', status: 'ACTIVE', slidingSession: true, permit: { allow_all: false, services: {} } }));
            await mockRedis.set('session:lockTok', JSON.stringify({ uid: 'slidLock', role: 'user', type: 'internal', ttl: SEVEN_DAYS, lockedAt: Date.now(), createdAt: Date.now() }));
            mockRedis.ttls.set('session:lockTok', 86400);
            await authHandlers.resolveSessionUser('lockTok', mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(0);

            // 2. maxSessionAgeSec clamps final renewal and stops once age exceeded
            const now = Date.now();
            await mockRedis.set('user:slidAge', JSON.stringify({ id: 'slidAge', status: 'ACTIVE', slidingSession: true, maxSessionAgeSec: 86400 * 10, permit: { allow_all: false, services: {} } }));
            await mockRedis.set('session:ageClampTok', JSON.stringify({
                uid: 'slidAge', role: 'user', type: 'internal', ttl: SEVEN_DAYS,
                createdAt: now - (86400 * 8 * 1000), // 8 days old -> 2 days remaining before 10d max age
            }));
            mockRedis.ttls.set('session:ageClampTok', 3600); // 1h remaining < 3d threshold
            await authHandlers.resolveSessionUser('ageClampTok', mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(1);
            expect(mockRedis.expireCalls[0].ttl).toBeLessThanOrEqual(86400 * 2);
            expect(mockRedis.expireCalls[0].ttl).toBeGreaterThan(86400 * 2 - 10);

            // 3. Past maxSessionAgeSec -> zero renewal
            mockRedis.expireCalls = [];
            authHandlers._resetRenewalCacheForTest();
            await mockRedis.set('session:ageExpiredTok', JSON.stringify({
                uid: 'slidAge', role: 'user', type: 'internal', ttl: SEVEN_DAYS,
                createdAt: now - (86400 * 11 * 1000), // 11 days old > 10d max age
            }));
            mockRedis.ttls.set('session:ageExpiredTok', 3600);
            await authHandlers.resolveSessionUser('ageExpiredTok', mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(0);

            // 4. Bot and external sessions NEVER slide even if flag smuggled into session JSON
            await mockRedis.set('user:bot:system.worker', JSON.stringify({ id: 'system.worker', type: 'bot', status: 'ACTIVE', slidingSession: true, permit: { allow_all: false, services: {} } }));
            await mockRedis.set('session:botSlideTok', JSON.stringify({ uid: 'system.worker', type: 'bot', role: 'user', ttl: 86400, slidingSession: true }));
            mockRedis.ttls.set('session:botSlideTok', 100);
            await authHandlers.resolveSessionUser('botSlideTok', mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(0);

            await mockRedis.set('session:extSlideTok', JSON.stringify({ uid: 'ext-1', type: 'external', role: 'user', ttl: SEVEN_DAYS, slidingSession: true }));
            mockRedis.ttls.set('session:extSlideTok', 100);
            await authHandlers.resolveSessionUser('extSlideTok', mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(0);
        });

        // ── run-2 Audit Regression Cases (Domain A P1-1..P1-4, P2-1..P2-2) ─
        test('[A-P1-1] concurrent admin.self.lock (lockedAt written mid-flight) must NOT be extended back to 7d', async () => {
            const SEVEN_DAYS = 86400 * 7;
            const uid = 'admRace1';
            const token = 'adm-race-tok';
            await mockRedis.set(`user:${uid}`, JSON.stringify({
                id: uid, status: 'ACTIVE', permit: { allow_all: true, services: {} },
                categories: { POWER: 'admin' },
            }));
            await mockRedis.set(`session:${token}`, JSON.stringify({
                uid, username: 'admin', role: 'admin', type: 'internal',
                ttl: SEVEN_DAYS, createdAt: Date.now(),
            }));
            mockRedis.ttls.set(`session:${token}`, 86400 * 6);

            // Simulate lockAdmin mutating the session key with lockedAt + TTL 60 right as ttl() runs
            const origTtl = mockRedis.ttl.bind(mockRedis);
            mockRedis.ttl = async (k) => {
                await mockRedis.set(k, JSON.stringify({
                    uid, username: 'admin', role: 'admin', type: 'internal',
                    ttl: 60, lockedAt: new Date().toISOString(),
                }));
                mockRedis.ttls.set(k, 60);
                return origTtl(k);
            };

            await authHandlers.resolveSessionUser(token, mockRedis);
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(0);
            expect(mockRedis.ttls.get(`session:${token}`)).toBe(60);
        });

        test('[A-P1-2] short slidingSession ttl clamps checkCooldownMs below renewThresholdSec so traffic cannot starve renewal', async () => {
            const uid = 'slidShort';
            const token = 'short-slide-tok';
            await mockRedis.set(`user:${uid}`, JSON.stringify({
                id: uid, status: 'ACTIVE', slidingSession: true,
                permit: { allow_all: false, services: {} },
            }));
            // ttl = 600s -> defaultThreshold = 257s < default 600s cooldown!
            await mockRedis.set(`session:${token}`, JSON.stringify({
                uid, role: 'user', type: 'internal', ttl: 600, createdAt: Date.now(),
            }));

            const realNow = Date.now;
            let fakeNow = 1_700_000_000_000;
            Date.now = () => fakeNow;
            try {
                // First heartbeat at rem = 260s (> 257s threshold): no renew, caches check
                mockRedis.ttls.set(`session:${token}`, 260);
                await authHandlers.resolveSessionUser(token, mockRedis);
                await new Promise((r) => setImmediate(r));
                expect(mockRedis.expireCalls.length).toBe(0);

                // 100s later (< 600s default cooldown, but > clamped cooldown ~85s), rem = 160s (< 257s): MUST renew!
                fakeNow += 100 * 1000;
                mockRedis.ttls.set(`session:${token}`, 160);
                await authHandlers.resolveSessionUser(token, mockRedis);
                await new Promise((r) => setImmediate(r));
                await new Promise((r) => setImmediate(r));
                expect(mockRedis.expireCalls).toEqual([{ key: `session:${token}`, ttl: 600 }]);
            } finally {
                Date.now = realNow;
            }
        });

        test('[A-P1-3] synchronous throw from redisClient.ttl() or expire() never rejects resolveSessionUser', async () => {
            await mockRedis.set('user:syncErr', JSON.stringify({
                id: 'syncErr', status: 'ACTIVE', slidingSession: true,
                permit: { allow_all: false, services: { hive: ['*'] } },
            }));
            await mockRedis.set('session:syncErrTok', JSON.stringify({
                uid: 'syncErr', role: 'user', type: 'internal', ttl: 86400 * 7, createdAt: Date.now(),
            }));
            mockRedis.ttl = () => { throw new Error('ClientClosedError'); };
            const user = await authHandlers.resolveSessionUser('syncErrTok', mockRedis);
            expect(user.uid).toBe('syncErr');

            // Unthrottled short admin session with synchronous expire throw
            await mockRedis.set('session:syncAdmTok', JSON.stringify({ username: 'admin', role: 'admin', ttl: 1800 }));
            mockRedis.expire = () => { throw new Error('ClientClosedError'); };
            const adm = await authHandlers.resolveSessionUser('syncAdmTok', mockRedis);
            expect(adm.username).toBe('admin');
        });

        test('[A-P1-4] maxSessionAgeSec is hard-enforced at auth time (rejects expired age as guest) and clamps future clock skew', async () => {
            const now = Date.now();
            // 1. Live session exceeds tightened maxSessionAgeSec (1h) even with 6d Redis TTL left -> rejected as guest
            await mockRedis.set('user:ageHard', JSON.stringify({
                id: 'ageHard', status: 'ACTIVE', slidingSession: true, maxSessionAgeSec: 3600,
                permit: { allow_all: false, services: { hive: ['*'] } },
            }));
            await mockRedis.set('session:ageHardTok', JSON.stringify({
                uid: 'ageHard', role: 'user', type: 'internal', ttl: 86400 * 7,
                createdAt: now - (3601 * 1000),
            }));
            mockRedis.ttls.set('session:ageHardTok', 86400 * 6);
            const rejected = await authHandlers.resolveSessionUser('ageHardTok', mockRedis);
            expect(rejected.username).toBe('guest');
            expect(rejected.permit.allow_all).toBe(false);

            // 2. Future createdAt skew (+2h) must NOT inflate renewal TTL past maxSessionAgeSec (3600s)
            await mockRedis.set('session:skewTok', JSON.stringify({
                uid: 'ageHard', role: 'user', type: 'internal', ttl: 86400 * 7,
                createdAt: now + (7200 * 1000),
            }));
            mockRedis.ttls.set('session:skewTok', 1000);
            await authHandlers.resolveSessionUser('skewTok', mockRedis);
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls).toEqual([{ key: 'session:skewTok', ttl: 3600 }]);
        });

        test('[A-P2-1] bot/external principal never renews even with role=admin or legacy user record', async () => {
            await mockRedis.set('session:botAdmTok', JSON.stringify({
                uid: 'system.weird', type: 'bot', role: 'admin', ttl: 1800,
                permit: { allow_all: false, services: {} },
            }));
            await mockRedis.set('user:bot:system.weird', JSON.stringify({
                id: 'system.weird', type: 'bot', status: 'ACTIVE', permit: { allow_all: false, services: {} },
            }));
            await authHandlers.resolveSessionUser('botAdmTok', mockRedis);
            await new Promise((r) => setImmediate(r));
            expect(mockRedis.expireCalls.length).toBe(0);
        });
    });

    // ─────────────────────────────────────────────────────────────────────────
    describe('resolveTargetService', () => {
        const SERVICES = {
            'crm': { methods: [{ name: 'crm.create', params: [] }] },
            'user': { methods: [{ name: 'user.login', params: [] }] }
        };

        test('finds service by method name', () => {
            const result = authHandlers.resolveTargetService('crm.create', SERVICES);
            expect(result).not.toBeNull();
            expect(result.serviceName).toBe('crm');
        });

        test('returns null if method not registered in any service', () => {
            const result = authHandlers.resolveTargetService('unknown.method', SERVICES);
            expect(result).toBeNull();
        });
    });

});
