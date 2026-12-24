/**
 * Hermetic tests for:
 *   1. `user.bot.create` / `user.bot.update` `botClass` ('internal' | 'integrator')
 *   2. `user.principal.resolve` batch desensitized resolution across users, bots, passports
 *   3. End-to-end Router `resolveSessionUser` -> `forwardRequest` -> `parseRouterToken` -> `auth.middleware`
 *      propagation of `req.userName` and `req.principalType` (including live Scheme F hot-sync)
 *   4. Router `_tasks` propagation of `userName` & `principalType`
 */

jest.mock('axios');
const axios = require('axios');
const tweetnacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');

const createUserLogic = require('../logic/user');
const createBotLogic = require('../logic/bot');
const config = require('../config');
const routerAuth = require('../../../router/handlers/auth');
const { forwardRequest } = require('../../../router/handlers/forward');
const { processTasks, invalidate: invalidateTaskWhitelist } = require('../../../router/handlers/tasks');
const routerConfig = require('../../../router/config');
const { parseRouterToken } = require('../../../library/router-auth');
const { createAuthHandlers } = require('../../../library/auth');

function makeFakeRedis() {
    const kv = new Map();
    const sets = new Map();
    return {
        isOpen: true,
        _kv: kv,
        _sets: sets,
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async mGet(keys) { return keys.map((k) => (kv.has(k) ? kv.get(k) : null)); },
        async set(k, v) { kv.set(k, String(v)); return 'OK'; },
        async setEx(k, _ttl, v) { kv.set(k, String(v)); return 'OK'; },
        async del(k) { return kv.delete(k) ? 1 : 0; },
        async expire() { return 1; },
        async sAdd(k, v) {
            if (!sets.has(k)) sets.set(k, new Set());
            sets.get(k).add(v);
            return 1;
        },
        async sRem(k, v) { return sets.get(k)?.delete(v) ? 1 : 0; },
        async sMembers(k) { return Array.from(sets.get(k) || []); },
        multi() {
            const ops = [];
            const chain = {
                set: (k, v) => { ops.push(() => { kv.set(k, String(v)); return 'OK'; }); return chain; },
                setEx: (k, _ttl, v) => { ops.push(() => { kv.set(k, String(v)); return 'OK'; }); return chain; },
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

describe('Gap 1: botClass, user.principal.resolve, and Router req.userName/req.principalType', () => {
    const keypair = tweetnacl.sign.keyPair();
    const routerPubB58 = bs58.encode(keypair.publicKey);

    beforeEach(() => {
        axios.post.mockResolvedValue({ data: { jsonrpc: '2.0', result: { ok: true }, id: 1 } });
    });

    afterEach(() => {
        jest.clearAllMocks();
        routerAuth._resetRenewalCacheForTest();
    });

    test('bot.create & bot.update support botClass (internal default, integrator explicit, invalid rejected)', async () => {
        const redis = makeFakeRedis();
        const botLogic = createBotLogic(redis, config);

        await botLogic.create({ uid: 'system.content', desc: 'internal worker' });
        const internalBot = await botLogic.get({ uid: 'system.content' });
        expect(internalBot.botClass).toBe('internal');

        await botLogic.create({ uid: 'system.meli_catalog', desc: 'external PoLP', botClass: 'integrator' });
        const extBot = await botLogic.get({ uid: 'system.meli_catalog' });
        expect(extBot.botClass).toBe('integrator');

        const issued = await botLogic.issueToken({ uid: 'system.meli_catalog' });
        const sessionRaw = await redis.get(`session:${issued.token}`);
        const session = JSON.parse(sessionRaw);
        expect(session.botClass).toBe('integrator');
        expect(session.principalType).toBe('integrator');

        await botLogic.update({ uid: 'system.content', botClass: 'integrator' });
        expect((await botLogic.get({ uid: 'system.content' })).botClass).toBe('integrator');

        await expect(botLogic.create({ uid: 'system.bad', botClass: 'superadmin' }))
            .rejects.toMatchObject({ code: -32602 });
        await expect(botLogic.update({ uid: 'system.content', botClass: 'invalid' }))
            .rejects.toMatchObject({ code: -32602 });
    });

    test('user.principal.resolve batch resolves human, internal bot, integrator bot, passport, and missing without leaking secrets', async () => {
        const redis = makeFakeRedis();
        const userLogic = createUserLogic(redis, config);

        const humanUid = '2222222222222221';
        const deletedUid = '2222222222222222';
        await redis.set(`user:${humanUid}`, JSON.stringify({
            id: humanUid,
            name: 'fuu',
            salt: 'SECRET_SALT',
            hash: 'SECRET_HASH',
            email: 'secret@example.com',
            phone: '13800138000',
            permit: { allow_all: true, services: {} },
            devices: { dev1: { last: 1 } },
            status: 'ACTIVE',
        }));
        await redis.set(`user:${deletedUid}`, JSON.stringify({
            id: deletedUid,
            name: 'former_staff',
            status: 'DELETED',
        }));
        await redis.set('user:bot:system.content', JSON.stringify({
            id: 'system.content',
            name: 'system.content',
            type: 'bot',
            botClass: 'internal',
            permit: { allow_all: false, services: { content: ['*'] } },
            status: 'ACTIVE',
        }));
        await redis.set('user:bot:system.meli_catalog', JSON.stringify({
            id: 'system.meli_catalog',
            name: 'system.meli_catalog',
            type: 'bot',
            botClass: 'integrator',
            status: 'SUSPENDED',
        }));
        await redis.set('USER:PASSPORT:email:ext@partner.com', JSON.stringify({
            id: 'email:ext@partner.com',
            name: 'Partner User',
            role: 'partner',
            status: 'ACTIVE',
        }));

        const { items } = await userLogic.resolvePrincipals({
            uids: [
                humanUid,
                'system.content',
                'system.meli_catalog',
                'email:ext@partner.com',
                deletedUid,
                'missingUid',
                humanUid, // duplicate should be deduped preserving first-seen order
            ],
        });

        expect(items).toEqual([
            { id: humanUid, exists: true, name: 'fuu', kind: 'human', botClass: null, status: 'ACTIVE', disabled: false },
            { id: 'system.content', exists: true, name: 'system.content', kind: 'bot', botClass: 'internal', status: 'ACTIVE', disabled: false },
            { id: 'system.meli_catalog', exists: true, name: 'system.meli_catalog', kind: 'bot', botClass: 'integrator', status: 'SUSPENDED', disabled: true },
            { id: 'email:ext@partner.com', exists: true, name: 'Partner User', kind: 'passport', botClass: null, status: 'ACTIVE', disabled: false },
            { id: deletedUid, exists: true, name: 'former_staff', kind: 'human', botClass: null, status: 'DELETED', disabled: true },
            { id: 'missingUid', exists: false, name: null, kind: null, botClass: null, status: null, disabled: false },
        ]);

        // Assert zero sensitive fields leaked
        const rawJson = JSON.stringify(items);
        expect(rawJson).not.toContain('SECRET_SALT');
        expect(rawJson).not.toContain('SECRET_HASH');
        expect(rawJson).not.toContain('secret@example.com');
        expect(rawJson).not.toContain('13800138000');
        expect(rawJson).not.toContain('permit');
        expect(rawJson).not.toContain('devices');

        // Validation guards
        await expect(userLogic.resolvePrincipals({ uids: [] })).rejects.toMatchObject({ code: -32602 });
        await expect(userLogic.resolvePrincipals({ uids: ['bad*uid'] })).rejects.toMatchObject({ code: -32602 });
        await expect(userLogic.resolvePrincipals({ uids: Array.from({ length: 101 }, (_, i) => `u${i}`) }))
            .rejects.toMatchObject({ code: -32602 });
    });

    test('Router resolveSessionUser -> forwardRequest -> parseRouterToken -> auth.middleware propagates userName & principalType (with Scheme F hot-sync)', async () => {
        const redis = makeFakeRedis();
        await redis.set('session:tok-human', JSON.stringify({
            uid: 'u1',
            username: 'old_name',
            permit: { allow_all: false, services: { content: ['*'] } },
        }));
        await redis.set('user:u1', JSON.stringify({
            id: 'u1',
            name: 'alice_live',
            status: 'ACTIVE',
            permit: { allow_all: false, services: { content: ['*'] } },
        }));

        await redis.set('session:tok-bot', JSON.stringify({
            uid: 'system.meli_catalog',
            name: 'system.meli_catalog',
            type: 'bot',
            botClass: 'internal', // stale session snapshot
            permit: { allow_all: false, services: { content: ['*'] } },
        }));
        await redis.set('user:bot:system.meli_catalog', JSON.stringify({
            id: 'system.meli_catalog',
            name: 'system.meli_catalog',
            type: 'bot',
            botClass: 'integrator', // hot-updated live record
            status: 'ACTIVE',
            permit: { allow_all: false, services: { content: ['*'] } },
        }));

        await redis.set('session:tok-passport', JSON.stringify({
            uid: 'email:p@example.com',
            name: 'External Guest',
            type: 'external',
            permit: { allow_all: false, services: { content: ['*'] }, constraints: { $owner: { field: 'ownerId', value: 'email:p@example.com' } } },
        }));

        await redis.set('session:tok-admin', JSON.stringify({
            username: 'admin',
            role: 'admin',
            permit: { allow_all: true, services: {} },
        }));

        const { middleware } = createAuthHandlers({ serviceName: 'content', routerPublicKey: routerPubB58 });

        async function runThrough(token, expectedAdmin = false) {
            const sessionUser = await routerAuth.resolveSessionUser(token, redis);
            const isAdmin = routerAuth.isAdmin(sessionUser);
            expect(isAdmin).toBe(expectedAdmin);

            axios.post.mockClear();
            await forwardRequest({
                targetService: { url: 'http://localhost:9999/jsonrpc' },
                method: 'content.sku.get',
                params: {},
                jsonrpc: '2.0',
                id: 1,
                sessionUser,
                isAdmin,
                keypair,
                debug: false,
                sourceHeaders: {},
            });
            const [, , opts] = axios.post.mock.calls[0];
            const headers = {
                'x-router-token': opts.headers['X-Router-Token'],
                'x-router-signature': opts.headers['X-Router-Signature'],
            };
            const parsed = parseRouterToken(headers, routerPubB58);

            const req = { path: '/jsonrpc', ip: '127.0.0.1', headers, body: { method: 'content.sku.get' } };
            const res = { status: () => res, json: () => res };
            let nexted = false;
            middleware(req, res, () => { nexted = true; });
            expect(nexted).toBe(true);
            return { parsed, req };
        }

        const humanRes = await runThrough('tok-human', false);
        expect(humanRes.req.user).toBe('u1');
        expect(humanRes.req.userName).toBe('alice_live');
        expect(humanRes.req.principalType).toBe('human');

        const botRes = await runThrough('tok-bot', false);
        expect(botRes.req.user).toBe('system.meli_catalog');
        expect(botRes.req.userName).toBe('system.meli_catalog');
        expect(botRes.req.principalType).toBe('integrator');

        const passRes = await runThrough('tok-passport', false);
        expect(passRes.req.user).toBe('email:p@example.com');
        expect(passRes.req.userName).toBe('External Guest');
        expect(passRes.req.principalType).toBe('passport');

        const adminRes = await runThrough('tok-admin', true);
        expect(adminRes.req.user).toBe('admin');
        expect(adminRes.req.userName).toBe('admin');
        expect(adminRes.req.principalType).toBe('human');
        expect(adminRes.req.permit).toBe('admin');

        const guestRes = await runThrough(null, false);
        expect(guestRes.req.user).toBe('guest');
        expect(guestRes.req.userName).toBe('');
        expect(guestRes.req.principalType).toBe('guest');
    });

    test('Router _tasks propagates principalMeta (userName & principalType) in signed X-Router-Token', async () => {
        const redis = makeFakeRedis();
        invalidateTaskWhitelist();
        await redis.set(routerConfig.redis.taskWhitelistKey, JSON.stringify({
            notification: { allowFrom: ['content'], allowMethods: ['*'] },
        }));

        await processTasks(
            [{ service: 'notification', method: 'notification.send', params: { msg: 'hi' } }],
            'u1',
            false,
            { notification: { url: 'http://localhost:8720/jsonrpc' } },
            keypair,
            redis,
            'content',
            {},
            null,
            null,
            { userName: 'fuu', principalType: 'human' },
        );

        expect(axios.post).toHaveBeenCalledTimes(1);
        const [, , opts] = axios.post.mock.calls[0];
        const parsed = parseRouterToken({
            'x-router-token': opts.headers['X-Router-Token'],
            'x-router-signature': opts.headers['X-Router-Signature'],
        }, routerPubB58);
        expect(parsed.context).toBe('task');
        expect(parsed.userName).toBe('fuu');
        expect(parsed.principalType).toBe('human');
    });
});
