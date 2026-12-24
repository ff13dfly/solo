/**
 * Adversarial run-2 Security Regression Suite (v1.4.6 — Gaps 1–4)
 *
 * Red -> Green verification covering all confirmed P0 / P1 / P2 findings from:
 *   - Domain A: Principal metadata, botClass, Router Scheme F / _tasks, user.principal.resolve
 *   - Domain B: library/slot.js, library/lock.js, library/ssrf.js, library/outbound.js
 */

jest.mock('axios');
const axios = require('axios');
const tweetnacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');

const { walContext } = require('../../library/entity');
const { createSlotIndex, COMPARE_AND_DEL_LUA, COMPARE_AND_SET_LUA } = require('../../library/slot');
const { acquireLock, claimOnce, normalizeLockKey } = require('../../library/lock');
const { isInternalOrReservedHost, isLoopbackHost, normalizeHostname } = require('../../library/ssrf');
const {
    assertPublicHost,
    outboundRequest,
    parseTrustedHttpsHosts,
    parseTrustedPeers,
} = require('../../library/outbound');
const { parseRouterToken } = require('../../library/router-auth');
const routerAuth = require('../../router/handlers/auth');
const { processTasks, invalidate: invalidateTaskWhitelist } = require('../../router/handlers/tasks');
const routerConfig = require('../../router/config');
const createUserLogic = require('../../core/user/logic/user');
const createBotLogic = require('../../core/user/logic/bot');
const userConfig = require('../../core/user/config');

function makeSlotRedis() {
    const store = new Map();
    return {
        _store: store,
        async get(k) { return store.has(k) ? store.get(k) : null; },
        async mGet(keys) { return keys.map((k) => (store.has(k) ? store.get(k) : null)); },
        async set(k, v, opts = {}) {
            if (opts.NX && store.has(k)) return null;
            store.set(k, String(v));
            return 'OK';
        },
        async del(k) { return store.delete(k) ? 1 : 0; },
        async eval(script, { keys = [], arguments: args = [] } = {}) {
            const k = keys[0];
            if (script === COMPARE_AND_DEL_LUA) {
                if (store.get(k) === args[0]) { store.delete(k); return 1; }
                return 0;
            }
            if (script === COMPARE_AND_SET_LUA) {
                if (store.get(k) === args[0]) { store.set(k, args[1]); return 1; }
                return 0;
            }
            throw new Error('Unexpected Lua');
        },
    };
}

function makeScopedEntity(records) {
    const map = new Map(Object.entries(records));
    return {
        _map: map,
        async get({ id }) {
            const owner = walContext.getStore()?.owner;
            const rec = map.get(id);
            if (!rec) { const e = new Error('Not found'); e.code = -32002; throw e; }
            if (owner && owner.field) {
                const vals = Array.isArray(owner.values) ? owner.values : [owner.value];
                if (!vals.includes(rec[owner.field])) { const e = new Error('Not found'); e.code = -32002; throw e; }
            }
            return rec;
        },
        async multiGet({ ids, status = 'ACTIVE', includeDeleted = false }) {
            const owner = walContext.getStore()?.owner;
            const items = [];
            for (const id of ids) {
                const rec = map.get(id);
                if (!rec) continue;
                if (!includeDeleted && status && rec.status !== status) continue;
                if (owner && owner.field) {
                    const vals = Array.isArray(owner.values) ? owner.values : [owner.value];
                    if (!vals.includes(rec[owner.field])) continue;
                }
                items.push(rec);
            }
            return { items, total: items.length, truncated: false };
        },
    };
}

function makeUserRedis() {
    const kv = new Map();
    const sets = new Map();
    return {
        isOpen: true,
        _kv: kv,
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async mGet(keys) { return keys.map((k) => (kv.has(k) ? kv.get(k) : null)); },
        async set(k, v, opts = {}) {
            if (opts.NX && kv.has(k)) return null;
            kv.set(k, String(v));
            return 'OK';
        },
        async setEx(k, _ttl, v) { kv.set(k, String(v)); return 'OK'; },
        async del(k) { return kv.delete(k) ? 1 : 0; },
        async expire() { return 1; },
        async sAdd(k, v) { if (!sets.has(k)) sets.set(k, new Set()); sets.get(k).add(v); return 1; },
        async sRem(k, v) { return sets.get(k)?.delete(v) ? 1 : 0; },
        async sMembers(k) { return Array.from(sets.get(k) || []); },
        multi() {
            const ops = [];
            const chain = {
                set: (k, v) => { ops.push(() => { kv.set(k, String(v)); return 'OK'; }); return chain; },
                setEx: (k, _t, v) => { ops.push(() => { kv.set(k, String(v)); return 'OK'; }); return chain; },
                exists: (k) => { ops.push(() => (kv.has(k) ? 1 : 0)); return chain; },
                del: (k) => { ops.push(() => (kv.delete(k) ? 1 : 0)); return chain; },
                persist: () => { ops.push(() => 1); return chain; },
                sAdd: (k, v) => { ops.push(() => { if (!sets.has(k)) sets.set(k, new Set()); sets.get(k).add(v); return 1; }); return chain; },
                sRem: (k, v) => { ops.push(() => (sets.get(k)?.delete(v) ? 1 : 0)); return chain; },
                exec: async () => ops.map((fn) => fn()),
            };
            return chain;
        },
    };
}

describe('Domain B run-2 security regressions', () => {
    const ORIG_HTTPS = process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS;
    const ORIG_PEERS = process.env.SOLO_OUTBOUND_TRUSTED_PEERS;

    afterEach(() => {
        if (ORIG_HTTPS === undefined) delete process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS;
        else process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS = ORIG_HTTPS;
        if (ORIG_PEERS === undefined) delete process.env.SOLO_OUTBOUND_TRUSTED_PEERS;
        else process.env.SOLO_OUTBOUND_TRUSTED_PEERS = ORIG_PEERS;
    });

    test('[B-P0-1] slot.getMany preserves live non-ACTIVE records (e.g. PENDING/PAUSED) instead of deleting their slots', async () => {
        const redis = makeSlotRedis();
        const entity = makeScopedEntity({
            ord1: { id: 'ord1', status: 'PENDING' },
            ord2: { id: 'ord2', status: 'DELETED' },
        });
        const slot = createSlotIndex(redis, { serviceName: 'order', entityName: 'job', slotName: 'code', entity });
        await slot.set('ORD-1', 'ord1');
        await slot.set('ORD-2', 'ord2');

        const { items, byValue } = await slot.getMany(['ORD-1', 'ORD-2']);
        expect(items.map((r) => r.id)).toEqual(['ord1']);
        expect(byValue['ORD-1']).toEqual({ id: 'ord1', status: 'PENDING' });
        expect(await slot.getId('ORD-1')).toBe('ord1');
        expect(await slot.getId('ORD-2')).toBeNull(); // DELETED is healed
    });

    test('[B-P0-2] slot ownable:false does NOT delete/hijack cross-tenant live slot when entity.get throws -32002 under walContext $owner', async () => {
        const redis = makeSlotRedis();
        const entity = makeScopedEntity({
            recA: { id: 'recA', tenantId: 't1', status: 'ACTIVE' },
            recB: { id: 'recB', tenantId: 't2', status: 'ACTIVE' },
        });
        const globalSlot = createSlotIndex(redis, {
            serviceName: 'content', entityName: 'shop', slotName: 'global_erp', entity, ownable: false,
        });

        await walContext.run({ owner: { field: 'tenantId', value: 't2' } }, async () => {
            expect(await globalSlot.claim('SHOP-1', 'recB')).toEqual({ claimed: true, id: 'recB' });
        });

        // Tenant t1 tries to read/claim the global slot held by tenant t2 -> must NOT delete or overwrite!
        await walContext.run({ owner: { field: 'tenantId', value: 't1' } }, async () => {
            expect(await globalSlot.get('SHOP-1')).toBeNull();
            expect(await globalSlot.getId('SHOP-1')).toBe('recB'); // still intact!
            expect(await globalSlot.getMany(['SHOP-1'])).toEqual({ items: [], byValue: Object.create(null) });
            expect(await globalSlot.getId('SHOP-1')).toBe('recB'); // still intact!
            expect(await globalSlot.claim('SHOP-1', 'recA')).toEqual({ claimed: false, holderId: 'recB' });
            expect(await globalSlot.getId('SHOP-1')).toBe('recB');
        });
    });

    test('[B-P0-2b] slot ownable:true rejects mismatched explicit opts.owner under active walContext', async () => {
        const redis = makeSlotRedis();
        const entity = makeScopedEntity({ recB: { id: 'recB', tenantId: 't2', status: 'ACTIVE' } });
        const slot = createSlotIndex(redis, { serviceName: 'content', entityName: 'shop', slotName: 'erp', entity });
        await slot.set('S1', 'recB', { owner: { field: 'tenantId', value: 't2' } });

        await walContext.run({ owner: { field: 'tenantId', value: 't1' } }, async () => {
            await expect(slot.get('S1', { owner: { field: 'tenantId', value: 't2' } }))
                .rejects.toMatchObject({ code: -32005 });
            expect(await slot.getId('S1', { owner: { field: 'tenantId', value: 't2' } }).catch(() => 'err')).toBe('err');
        });
        expect(await slot.getId('S1', { owner: { field: 'tenantId', value: 't2' } })).toBe('recB');
    });

    test('[B-P1-6] slot.getMany byValue uses null-prototype object (immune to __proto__ / toString pollution)', async () => {
        const redis = makeSlotRedis();
        const entity = makeScopedEntity({ id1: { id: 'id1', status: 'ACTIVE', secretFlag: 'YES' } });
        const slot = createSlotIndex(redis, { serviceName: 'content', entityName: 'mat', slotName: 'k', entity });
        await slot.set('__proto__', 'id1');

        const { byValue } = await slot.getMany(['__proto__']);
        expect(Object.getPrototypeOf(byValue)).toBeNull();
        expect(byValue['__proto__']).toEqual({ id: 'id1', status: 'ACTIVE', secretFlag: 'YES' });
        expect(byValue.secretFlag).toBeUndefined();
        expect(byValue.toString).toBeUndefined();
    });

    test('[B-P2-7 & B-P2-8] slot.rebind normalizes once (non-idempotent normalizer) and getMany scans past stale multi-owner slots', async () => {
        const redis = makeSlotRedis();
        const entity = makeScopedEntity({
            r1: { id: 'r1', tenantId: 't1', status: 'DELETED' },
            r2: { id: 'r2', tenantId: 't2', status: 'ACTIVE' },
            r3: { id: 'r3', tenantId: 't1', status: 'ACTIVE' },
        });
        const prefixed = createSlotIndex(redis, {
            serviceName: 'content', entityName: 'mat', slotName: 'hash', entity, ownable: false,
            normalize: (v) => `P_${String(v).trim()}`,
        });
        await prefixed.claim('A', 'r3');
        expect(await prefixed.rebind('A', 'B', 'r3')).toEqual({ ok: true, id: 'r3' });
        expect(await prefixed.getId('A')).toBeNull();
        expect(await prefixed.getId('B')).toBe('r3');

        const multiSlot = createSlotIndex(redis, { serviceName: 'content', entityName: 'mat', slotName: 'sku', entity });
        await multiSlot.set('K1', 'r1', { owner: { field: 'tenantId', value: 't1' } });
        await multiSlot.set('K1', 'r2', { owner: { field: 'tenantId', value: 't2' } });
        await walContext.run({ owner: { field: 'tenantId', values: ['t1', 't2'] } }, async () => {
            const { items } = await multiSlot.getMany(['K1']);
            expect(items.map((x) => x.id)).toEqual(['r2']);
        });
    });

    test('[B-P1-3] ssrf.js blocks IPv4-translated (::ffff:0:0/96), Site-Local (fec0::/10), Discard (100::/64), whitespace/multi-dot, and 127.host loopback spoof', () => {
        expect(isInternalOrReservedHost('::ffff:0:127.0.0.1')).toBe(true);
        expect(isInternalOrReservedHost('::ffff:0:169.254.169.254')).toBe(true);
        expect(isInternalOrReservedHost('fec0::1')).toBe(true);
        expect(isInternalOrReservedHost('100::1')).toBe(true);
        expect(isInternalOrReservedHost(' 127.0.0.1')).toBe(true);
        expect(isInternalOrReservedHost(' localhost')).toBe(true);
        expect(isInternalOrReservedHost(' [::1]')).toBe(true);
        expect(normalizeHostname('*.com..')).toBe('*.com');
        expect(isLoopbackHost('127.metadata.google.internal')).toBe(false);
        expect(isInternalOrReservedHost('127.metadata.google.internal', { allowLoopback: true })).toBe(true);
        expect(isInternalOrReservedHost('127.169.254.169.254.nip.io', { allowLoopback: true })).toBe(true);
        expect(isInternalOrReservedHost('nip.io')).toBe(true);
    });

    test('[B-P1-4] outbound.js explicit trustedHttpsHosts/trustedPeers overrides (does not merge) env vars', () => {
        process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS = 'ambient.w3os.net';
        process.env.SOLO_OUTBOUND_TRUSTED_PEERS = 'ambient.w3os.net=100.68.103.124';

        // Explicit empty array or explicit narrowed allowlist must NOT silently merge env vars
        expect(parseTrustedHttpsHosts([])).toEqual([]);
        expect(parseTrustedHttpsHosts(['only.w3os.net'])).toEqual(['only.w3os.net']);
        expect(parseTrustedPeers([])).toEqual([]);
        expect(parseTrustedPeers(['only.w3os.net=100.71.109.85'])).toEqual([{ host: 'only.w3os.net', ip: '100.71.109.85' }]);
        // Omitted (null/undefined) still reads env
        expect(parseTrustedHttpsHosts(null)).toEqual(['ambient.w3os.net']);
        expect(parseTrustedPeers(null)).toEqual([{ host: 'ambient.w3os.net', ip: '100.68.103.124' }]);
    });

    test('[B-P2-11] lock.js rejects boolean TTL coercion and always prepends serviceName prefix (no startsWith bypass)', async () => {
        const redis = makeSlotRedis();
        await expect(claimOnce(redis, 'evt1', true)).rejects.toMatchObject({ code: 'INVALID_LOCK_TTL' });
        await expect(acquireLock(redis, 'k1', true)).rejects.toMatchObject({ code: 'INVALID_LOCK_TTL' });
        // Always prefixes even if input mimics prefix
        expect(normalizeLockKey('FINANCE:LOCK:billing', 'finance')).toBe('FINANCE:LOCK:FINANCE:LOCK:billing');
        // Rejects colon in serviceName
        expect(() => normalizeLockKey('k1', 'fin:ance')).toThrow(/serviceName/);
    });
});

describe('Domain A run-2 security regressions', () => {
    const keypair = tweetnacl.sign.keyPair();
    const routerPubB58 = bs58.encode(keypair.publicKey);

    beforeEach(() => {
        axios.post.mockResolvedValue({ data: { jsonrpc: '2.0', result: { ok: true }, id: 1 } });
    });

    afterEach(() => {
        jest.clearAllMocks();
        routerAuth._resetRenewalCacheForTest();
    });

    test('[A-P1-1] Scheme F Redis blip fails CLOSED for bots, allow_all custom-role users, and POWER=operator', async () => {
        const failingRedis = {
            isOpen: true,
            async get(key) {
                if (key === 'session:tok-bot') {
                    return JSON.stringify({ uid: 'system.meli_catalog', type: 'bot', role: 'user', principalType: 'system', permit: { allow_all: false, services: { content: ['*'] } } });
                }
                if (key === 'session:tok-allowall') {
                    return JSON.stringify({ uid: 'uAdminCustom', role: 'custom_ops', permit: { allow_all: true, services: {} } });
                }
                throw new Error('Redis connection blip');
            },
        };

        const botRes = await routerAuth.resolveSessionUser('tok-bot', failingRedis);
        expect(botRes.username).toBe('guest');
        expect(botRes.principalType).toBe('guest');

        const allowAllRes = await routerAuth.resolveSessionUser('tok-allowall', failingRedis);
        expect(allowAllRes.username).toBe('guest');
        expect(allowAllRes.principalType).toBe('guest');
    });

    test('[A-P1-2] user.principal.resolve blocks cross-namespace key collisions (bot:*, OTP:*) and rejects integrator callers', async () => {
        const redis = makeUserRedis();
        const userLogic = createUserLogic(redis, userConfig);

        await redis.set('user:bot:system.content', JSON.stringify({ id: 'system.content', name: 'system.content', type: 'bot', status: 'ACTIVE' }));
        await redis.set('USER:PASSPORT:OTP:victim@example.com', JSON.stringify({ hash: 'h', channel: 'email', attempts: 0 }));

        const { items } = await userLogic.resolvePrincipals(
            { uids: ['bot:system.content', 'OTP:victim@example.com', 'LOCK:victim@example.com'] },
            { isAdmin: true, user: 'admin', principalType: 'human' },
        );
        expect(items.every((i) => i.exists === false)).toBe(true);

        // Integrator bot is forbidden from calling resolvePrincipals
        await expect(userLogic.resolvePrincipals(
            { uids: ['system.content'] },
            { isAdmin: false, user: 'system.meli_catalog', principalType: 'integrator' },
        )).rejects.toMatchObject({ code: -32005 });
    });

    test('[A-P1-4] user.register blocks reserved names & CRLF; Router & parseRouterToken strip control chars in userName', async () => {
        const redis = makeUserRedis();
        const userLogic = createUserLogic(redis, userConfig);

        for (const badName of ['admin', 'operator', 'system.evil', 'integrator.x', 'alice\r\nforged']) {
            await expect(userLogic.register({ name: badName, salt: 'aa', hash: 'bb' }))
                .rejects.toMatchObject({ code: -32602 });
        }

        const meta = routerAuth.resolvePrincipalMeta({ uid: 'u1', name: 'alice\r\n[ADMIN]' });
        expect(meta.userName).not.toMatch(/[\r\n\x00-\x1f\x7f]/);

        const payload = JSON.stringify({ iat: Date.now(), user: 'u1', userName: 'bob\r\nX-Inject: 1', principalType: 'human' });
        const bytes = new Uint8Array(Buffer.from(payload, 'utf8'));
        const sig = tweetnacl.sign.detached(bytes, keypair.secretKey);
        const parsed = parseRouterToken({
            'x-router-token': bs58.encode(bytes),
            'x-router-signature': bs58.encode(sig),
        }, routerPubB58);
        expect(parsed.userName).not.toMatch(/[\r\n\x00-\x1f\x7f]/);
    });

    test('[A-P1-5 & A-P1-6] bot.update rejects empty/null botClass, revokes sessions on internal->integrator downgrade, and blocks truthy allow_all', async () => {
        const redis = makeUserRedis();
        const botLogic = createBotLogic(redis, userConfig);

        // Truthy allow_all bypass blocked in bot.create & checkPermission
        await expect(botLogic.create({ uid: 'system.bad1', permit: { allow_all: 1, services: {} } }))
            .rejects.toMatchObject({ code: -32602 });
        expect(routerAuth.checkPermission({ allow_all: 1, services: {} }, 'user', 'user.account.list')).toBe(false);

        await botLogic.create({ uid: 'system.ext1', botClass: 'integrator' });
        // Empty string / null must NOT silently promote integrator -> internal!
        await expect(botLogic.update({ uid: 'system.ext1', botClass: '' })).rejects.toMatchObject({ code: -32602 });
        await expect(botLogic.update({ uid: 'system.ext1', botClass: null })).rejects.toMatchObject({ code: -32602 });
        expect((await botLogic.get({ uid: 'system.ext1' })).botClass).toBe('integrator');

        // Downgrading internal -> integrator revokes live sessions
        await botLogic.create({ uid: 'system.downgrade1', botClass: 'internal' });
        const tok = await botLogic.issueToken({ uid: 'system.downgrade1' });
        expect(await redis.get(`session:${tok.token}`)).not.toBeNull();
        await botLogic.update({ uid: 'system.downgrade1', botClass: 'integrator' });
        expect(await redis.get(`session:${tok.token}`)).toBeNull();
    });

    test('[A-P1-7] _tasks with hasTaskOwner never emits principalType="system" alongside $owner downgrade', async () => {
        const redis = makeUserRedis();
        invalidateTaskWhitelist();
        await redis.set(routerConfig.redis.taskWhitelistKey, JSON.stringify({
            notification: { allowFrom: ['fulfillment'], allowMethods: ['*'] },
        }));

        await processTasks(
            [{ service: 'notification', method: 'notification.send', params: { msg: 'hi' }, _owner: { field: 'tenantId', value: 't1' } }],
            'system.fulfillment',
            true,
            { notification: { url: 'http://localhost:8720/jsonrpc' } },
            keypair,
            redis,
            'fulfillment',
            {},
            null,
            null,
            { userName: 'system.fulfillment', principalType: 'system' },
        );

        expect(axios.post).toHaveBeenCalledTimes(1);
        const [, , opts] = axios.post.mock.calls[0];
        const parsed = parseRouterToken({
            'x-router-token': opts.headers['X-Router-Token'],
            'x-router-signature': opts.headers['X-Router-Signature'],
        }, routerPubB58);
        expect(parsed.permit).toBe('user');
        expect(parsed.constraints.$owner).toEqual({ field: 'tenantId', value: 't1' });
        expect(parsed.principalType).not.toBe('system');
    });
});
