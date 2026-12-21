/**
 * Hermetic Red->Green Regression & Security Suite:
 * 1. Account-level `slidingSession` & `maxSessionAgeSec` admin-only configuration in `core/user`
 *    and session minting in `user.login.verify`.
 * 2. Read-only, desensitized `user.session.status` batch lookup (uids / names, cap <= 100, O(K), zero token leak).
 * 3. `core/user/index.js` authorization gate verification for `user.session.status` and `user.account.update`.
 */

const crypto = require('crypto');
const os = require('os');
const path = require('path');

process.env.LOG_DIR = path.join(os.tmpdir(), `solo-user-sliding-${process.pid}`);
process.env.WAL_DIR = path.join(os.tmpdir(), `solo-user-sliding-wal-${process.pid}`);

const createUserLogic = require('../logic/user');
const config = require('../config');
const introspection = require('../handlers/introspection');
const { checkReturn } = require('../../../library/contract');

function makeFakeRedisWithTtl() {
    const kv = new Map();
    const ttls = new Map();
    const sets = new Map();
    const sOf = (k) => { if (!sets.has(k)) sets.set(k, new Set()); return sets.get(k); };
    const apply = {
        set: (k, v, opts) => {
            if (opts && opts.NX && kv.has(k)) return null;
            kv.set(k, v);
            ttls.delete(k);
            return 'OK';
        },
        setEx: (k, ttl, v) => {
            kv.set(k, v);
            ttls.set(k, Number(ttl));
            return 'OK';
        },
        del: (k) => {
            ttls.delete(k);
            const had = kv.delete(k) || sets.delete(k);
            return had ? 1 : 0;
        },
        sAdd: (k, m) => { const s = sOf(k); const had = s.has(m); s.add(m); return had ? 0 : 1; },
        sRem: (k, m) => {
            const s = sets.get(k);
            if (!s) return 0;
            let n = 0;
            for (const x of [].concat(m)) if (s.delete(x)) n++;
            return n;
        },
        expire: (k, ttl) => {
            if (!kv.has(k)) return 0;
            ttls.set(k, Number(ttl));
            return 1;
        },
        persist: (k) => { ttls.delete(k); return 1; },
        exists: (k) => (kv.has(k) ? 1 : 0),
        ttl: (k) => {
            if (!kv.has(k)) return -2;
            return ttls.has(k) ? ttls.get(k) : -1;
        },
    };
    return {
        _kv: kv,
        _ttls: ttls,
        _sets: sets,
        isOpen: true,
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async getDel(k) {
            if (!kv.has(k)) return null;
            const v = kv.get(k);
            kv.delete(k);
            ttls.delete(k);
            return v;
        },
        async set(k, v, opts) { return apply.set(k, v, opts); },
        async setEx(k, ttl, v) { return apply.setEx(k, ttl, v); },
        async del(k) { return apply.del(k); },
        async mGet(keys) { return keys.map((k) => (kv.has(k) ? kv.get(k) : null)); },
        async sAdd(k, m) { return apply.sAdd(k, m); },
        async sRem(k, m) { return apply.sRem(k, m); },
        async sMembers(k) { return sets.has(k) ? [...sets.get(k)] : []; },
        async expire(k, ttl) { return apply.expire(k, ttl); },
        async exists(k) { return apply.exists(k); },
        async persist(k) { return apply.persist(k); },
        async ttl(k) { return apply.ttl(k); },
        multi() {
            const ops = [];
            const chain = {
                set(k, v, opts) { ops.push(['set', k, v, opts]); return chain; },
                setEx(k, ttl, v) { ops.push(['setEx', k, ttl, v]); return chain; },
                sAdd(k, m) { ops.push(['sAdd', k, m]); return chain; },
                sRem(k, m) { ops.push(['sRem', k, m]); return chain; },
                del(k) { ops.push(['del', k]); return chain; },
                expire(k, ttl) { ops.push(['expire', k, ttl]); return chain; },
                persist(k) { ops.push(['persist', k]); return chain; },
                exists(k) { ops.push(['exists', k]); return chain; },
                ttl(k) { ops.push(['ttl', k]); return chain; },
                async exec() { return ops.map(([op, ...args]) => apply[op](...args)); },
            };
            return chain;
        },
    };
}

const CRED = { salt: 'a'.repeat(32), hash: 'b'.repeat(64) };

async function loginAs(userLogic, name, deviceId = 'dev1') {
    const req = await userLogic.loginRequest({ name });
    const response = crypto.createHash('sha256').update(req.challenge + CRED.hash).digest('hex');
    return userLogic.loginVerify({ name, challenge: req.challenge, response, deviceId });
}

describe('core/user slidingSession & user.session.status', () => {
    let redis;
    let user;

    beforeEach(() => {
        redis = makeFakeRedisWithTtl();
        user = createUserLogic(redis, config);
    });

    test('admin can enable/disable slidingSession and maxSessionAgeSec via user.account.update', async () => {
        const { uid } = await user.register({ name: 'plugin_47', ...CRED });
        const prof0 = await user.getProfile({ uid });
        expect(prof0.slidingSession).toBeFalsy();

        const res = await user.update(
            { uid, slidingSession: true, maxSessionAgeSec: 90 * 86400 },
            { isAdmin: true, user: 'admin1' }
        );
        expect(res.success).toBe(true);
        expect(res.slidingSession).toBe(true);
        expect(res.maxSessionAgeSec).toBe(90 * 86400);

        const prof1 = await user.getProfile({ uid });
        expect(prof1.slidingSession).toBe(true);
        expect(prof1.maxSessionAgeSec).toBe(90 * 86400);

        // Clear maxSessionAgeSec with null and disable slidingSession
        const res2 = await user.update(
            { uid, slidingSession: false, maxSessionAgeSec: null },
            { isAdmin: true, user: 'admin1' }
        );
        expect(res2.slidingSession).toBe(false);
        expect(res2.maxSessionAgeSec).toBeNull();
    });

    test('non-admin or omitted callerCtx cannot modify slidingSession or maxSessionAgeSec (fail-closed)', async () => {
        const { uid } = await user.register({ name: 'plugin_48', ...CRED });

        await expect(
            user.update({ uid, slidingSession: true }, { isAdmin: false, user: 'op1' })
        ).rejects.toMatchObject({ code: -32005 });

        await expect(
            user.update({ uid, slidingSession: true }, {})
        ).rejects.toMatchObject({ code: -32005 });

        await expect(
            user.update({ uid, maxSessionAgeSec: 86400 }, { isAdmin: false, user: 'op1' })
        ).rejects.toMatchObject({ code: -32005 });

        // Self-registration cannot smuggle slidingSession
        const reg = await user.register({ name: 'smuggle_u', slidingSession: true, maxSessionAgeSec: 86400, ...CRED });
        const prof = await user.getProfile({ uid: reg.uid });
        expect(prof.slidingSession).toBeFalsy();
        expect(prof.maxSessionAgeSec).toBeUndefined();
    });

    test('rejects invalid types/ranges for slidingSession and maxSessionAgeSec', async () => {
        const { uid } = await user.register({ name: 'plugin_49', ...CRED });

        await expect(
            user.update({ uid, slidingSession: 'true' }, { isAdmin: true, user: 'admin1' })
        ).rejects.toMatchObject({ code: -32602 });

        await expect(
            user.update({ uid, maxSessionAgeSec: 60 }, { isAdmin: true, user: 'admin1' })
        ).rejects.toMatchObject({ code: -32602 });

        await expect(
            user.update({ uid, maxSessionAgeSec: true }, { isAdmin: true, user: 'admin1' })
        ).rejects.toMatchObject({ code: -32602 });

        await expect(
            user.update({ uid, maxSessionAgeSec: -100 }, { isAdmin: true, user: 'admin1' })
        ).rejects.toMatchObject({ code: -32602 });
    });

    test('loginVerify stamps slidingSession, createdAt, renewThresholdSec, and maxSessionAgeSec on sessionData', async () => {
        const { uid } = await user.register({ name: 'plugin_50', ...CRED });
        await user.update(
            { uid, slidingSession: true, maxSessionAgeSec: 30 * 86400 },
            { isAdmin: true, user: 'admin1' }
        );

        const login = await loginAs(user, 'plugin_50', 'slot1');
        const rawSession = await redis.get(`${config.redis.sessionPrefix}${login.token}`);
        const sess = JSON.parse(rawSession);

        expect(sess.uid).toBe(uid);
        expect(sess.slidingSession).toBe(true);
        expect(typeof sess.createdAt).toBe('number');
        expect(sess.ttl).toBe(86400 * 7);
        expect(sess.renewThresholdSec).toBe(Math.floor((86400 * 7 * 3) / 7));
        expect(sess.maxSessionAgeSec).toBe(30 * 86400);
        // Must NOT elevate role or permit
        expect(sess.role).toBe('user');
        expect(sess.permit).toEqual({ allow_all: false, services: {} });
    });

    test('user.session.status returns desensitized active session counts and TTL bounds by uids/names', async () => {
        const { uid: uid1 } = await user.register({ name: 'plugin_47', ...CRED });
        const { uid: uid2 } = await user.register({ name: 'plugin_44', ...CRED });
        await user.update({ uid: uid1, slidingSession: true }, { isAdmin: true, user: 'admin1' });
        await user.update({ uid: uid2, slidingSession: true }, { isAdmin: true, user: 'admin1' });

        const l1 = await loginAs(user, 'plugin_47', 'slotA');
        const l2 = await loginAs(user, 'plugin_47', 'slotB');
        // Simulate different remaining TTLs + one expired ghost in index
        redis._ttls.set(`${config.redis.sessionPrefix}${l1.token}`, 594579);
        redis._ttls.set(`${config.redis.sessionPrefix}${l2.token}`, 120000);
        await redis.sAdd(`${config.redis.userSessionsPrefix}${uid1}`, 'dead-expired-token');

        const res = await user.sessionStatus({ names: ['PLUGIN_47', 'plugin_44', 'nonexistent_user'] });
        const methodDecl = introspection.find((m) => m.name === 'user.session.status');
        expect(methodDecl).toBeDefined();
        expect(checkReturn(methodDecl, res)).toEqual([]);

        expect(res.items).toHaveLength(3);
        expect(res.items[0]).toEqual({
            uid: uid1,
            name: 'plugin_47',
            exists: true,
            status: 'ACTIVE',
            slidingSession: true,
            maxSessionAgeSec: null,
            activeCount: 2,
            maxTtlSec: 594579,
            minTtlSec: 120000,
        });
        expect(res.items[1]).toEqual({
            uid: uid2,
            name: 'plugin_44',
            exists: true,
            status: 'ACTIVE',
            slidingSession: true,
            maxSessionAgeSec: null,
            activeCount: 0,
            maxTtlSec: null,
            minTtlSec: null,
        });
        expect(res.items[2]).toEqual({
            uid: null,
            name: 'nonexistent_user',
            exists: false,
            status: null,
            slidingSession: false,
            maxSessionAgeSec: null,
            activeCount: 0,
            maxTtlSec: null,
            minTtlSec: null,
        });

        // Desensitization: zero tokens or hashes leaked anywhere in payload
        const serialized = JSON.stringify(res);
        expect(serialized).not.toContain(l1.token);
        expect(serialized).not.toContain(l2.token);
        expect(serialized).not.toContain(l1.token.slice(0, 8));
        expect(serialized).not.toContain(CRED.hash);
        expect(serialized).not.toContain(CRED.salt);

        // Query by uids + deduplication
        const byUid = await user.sessionStatus({ uids: [uid1, uid1], names: ['plugin_47'] });
        expect(byUid.items).toHaveLength(1);
        expect(byUid.items[0].uid).toBe(uid1);
    });

    test('user.session.status enforces batch limit <= 100 and validates inputs strictly', async () => {
        await expect(user.sessionStatus({})).rejects.toMatchObject({ code: -32602 });
        await expect(user.sessionStatus({ uids: [], names: [] })).rejects.toMatchObject({ code: -32602 });
        await expect(user.sessionStatus({ uids: 'not-array' })).rejects.toMatchObject({ code: -32602 });
        await expect(user.sessionStatus({ names: ['*'] })).rejects.toMatchObject({ code: -32602 });
        await expect(user.sessionStatus({ uids: ['system.hive'] })).rejects.toMatchObject({ code: -32602 });

        const tooMany = Array.from({ length: 101 }, (_, i) => `plugin_${i}`);
        await expect(user.sessionStatus({ names: tooMany })).rejects.toMatchObject({ code: -32602 });
    });

    // ── run-2 Audit Regression Cases (Domain B P1-1..P1-3, P2-1..P2-4) ─────
    test('[B-P1-1] loginVerify clamps initial minted TTL & renewThresholdSec when maxSessionAgeSec < 7d', async () => {
        const { uid } = await user.register({ name: 'short_cap', ...CRED });
        await user.update(
            { uid, slidingSession: true, maxSessionAgeSec: 3600 },
            { isAdmin: true, user: 'admin1' }
        );
        const login = await loginAs(user, 'short_cap', 'slot1');
        const sessKey = `${config.redis.sessionPrefix}${login.token}`;
        const sess = JSON.parse(await redis.get(sessKey));

        expect(redis._ttls.get(sessKey)).toBe(3600);
        expect(sess.ttl).toBe(3600);
        expect(sess.renewThresholdSec).toBeLessThan(3600);
        expect(sess.renewThresholdSec).toBeGreaterThan(0);
    });

    test('[B-P1-2] sessionStatus bounds per-uid token scan, chunks TTL pipelines, and avoids Math.max spread stack overflow', async () => {
        const { uid } = await user.register({ name: 'flood_u', ...CRED });
        const idxKey = `${config.redis.userSessionsPrefix}${uid}`;
        for (let i = 0; i < 600; i++) {
            const tok = `tok_${i}`;
            await redis.setEx(`${config.redis.sessionPrefix}${tok}`, 1000 + i, JSON.stringify({ uid }));
            await redis.sAdd(idxKey, tok);
        }

        const multiSizes = [];
        const origMulti = redis.multi.bind(redis);
        redis.multi = () => {
            const chain = origMulti();
            let count = 0;
            const origTtl = chain.ttl.bind(chain);
            chain.ttl = (k) => { count++; return origTtl(k); };
            const origExec = chain.exec.bind(chain);
            chain.exec = async () => { multiSizes.push(count); return origExec(); };
            return chain;
        };

        const res = await user.sessionStatus({ uids: [uid] });
        expect(res.items).toHaveLength(1);
        expect(res.items[0].activeCount).toBeLessThanOrEqual(500);
        expect(res.items[0].truncated).toBe(true);
        // Every pipeline batch is bounded to <= 200 commands
        expect(multiSizes.length).toBeGreaterThanOrEqual(2);
        for (const sz of multiSizes) {
            expect(sz).toBeLessThanOrEqual(200);
        }
    });

    test('[B-P1-3] soft-deleted account reports status=DELETED and activeCount=0 even if residual session key exists', async () => {
        const { uid } = await user.register({ name: 'del_u', ...CRED });
        const login = await loginAs(user, 'del_u', 'slot1');
        await user.remove({ id: uid });
        // Simulate residual session left behind after partial failure
        await redis.setEx(`${config.redis.sessionPrefix}${login.token}`, 50000, JSON.stringify({ uid }));
        await redis.sAdd(`${config.redis.userSessionsPrefix}${uid}`, login.token);

        const res = await user.sessionStatus({ names: ['del_u'] });
        expect(res.items[0]).toMatchObject({
            uid,
            name: 'del_u',
            exists: true,
            status: 'DELETED',
            activeCount: 0,
            maxTtlSec: null,
            minTtlSec: null,
        });
    });

    test('[B-P2-1] delegated non-admin caller cannot inspect protected admin/operator accounts via user.session.status', async () => {
        const { uid: adminUid } = await user.register({ name: 'boss_adm', ...CRED });
        await user.updatePermit({ uid: adminUid, permit: { allow_all: true, services: {} } });
        const { uid: opUid } = await user.register({ name: 'ops_mgr', ...CRED });
        await user.update({ uid: opUid, categories: { POWER: 'operator' } }, { isAdmin: true, user: 'root' });
        const { uid: normalUid } = await user.register({ name: 'plugin_99', ...CRED });

        await expect(
            user.sessionStatus({ names: ['boss_adm'] }, { isAdmin: false, user: 'system.hive' })
        ).rejects.toMatchObject({ code: -32005 });

        await expect(
            user.sessionStatus({ uids: [opUid] }, { isAdmin: false, user: 'system.hive' })
        ).rejects.toMatchObject({ code: -32005 });

        // Normal account allowed for delegated service bot
        const okRes = await user.sessionStatus({ uids: [normalUid] }, { isAdmin: false, user: 'system.hive' });
        expect(okRes.items[0].uid).toBe(normalUid);

        // Admin can inspect protected accounts
        const admRes = await user.sessionStatus({ uids: [adminUid, opUid] }, { isAdmin: true, user: 'root' });
        expect(admRes.items).toHaveLength(2);
    });

    test('[B-P2-2 & B-P2-4] counts persistent TTL=-1 sessions, blocks slidingSession update on DELETED accounts, and masks raw Redis errors', async () => {
        const { uid } = await user.register({ name: 'persist_u', ...CRED });
        await redis.set(`${config.redis.sessionPrefix}persTok`, JSON.stringify({ uid }));
        await redis.sAdd(`${config.redis.userSessionsPrefix}${uid}`, 'persTok');

        const res = await user.sessionStatus({ uids: [uid] });
        expect(res.items[0].activeCount).toBe(1);
        expect(res.items[0].maxTtlSec).toBeNull();
        expect(res.items[0].minTtlSec).toBeNull();

        // Deleted account rejects slidingSession policy updates (ACCOUNT_DELETED = -32001)
        await user.remove({ id: uid });
        await expect(
            user.update({ uid, slidingSession: true }, { isAdmin: true, user: 'root' })
        ).rejects.toMatchObject({ code: -32001 });

        // Redis failure is caught and masked as generic Storage error
        redis.mGet = async () => { throw new Error('ECONNRESET internal redis 10.0.0.5:6379'); };
        let caught = null;
        try {
            await user.sessionStatus({ uids: [uid] });
        } catch (err) {
            caught = err;
        }
        expect(caught).toMatchObject({ code: -32603, message: 'Storage error' });
    });
});
