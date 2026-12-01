/**
 * 114 · Fulfillment Protocol v1.8.0 Declarative Convergence — Live Full-Stack E2E
 *
 * Exercises all five v1.8 convergence primitives end-to-end across the real multi-process
 * SOLO mesh (Router + Fulfillment + User + Collection + Market + Redis-Stack + real Ed25519
 * Level-3 service auth + `system.fulfillment` relay bot + live HTTP peer-relay + public
 * `Authorization: Bearer flcb_...` callbacks + multi-tenant `$owner` isolation):
 *
 *   1. Lint Rules 10–15 & Governance: `profile.submit` rejects invalid v1.8 configs;
 *      UI-only `state_meta` edits preserve `APPROVED` + `approvedDigest`; executable edits
 *      to `stateGuards`/`concurrency`/`assistPolicy` reopen `PENDING_REVIEW` and freeze instances.
 *   2. `concurrency.activeKey` + `stateGuards.terminal`: `-32009` (`ACTIVE_KEY_CONFLICT`)
 *      within `($owner, profileId)`, held across `ASSIST_REQUIRED`, cross-tenant isolated,
 *      released on custom business terminal `FAILED`, and self-healed on stale/missing holder.
 *   3. Cross-profile & cross-tenant physical `concurrency.lane`: shared `namespace` across
 *      two distinct profiles and two `$owner` tenants, `maxConcurrent: 1`, minimal `_lane`
 *      exposure (`{ status, position }` only), multi-hop seamless continuation, lease retention
 *      on `CAPTCHA` suspend vs `LANE_CASCADE` + release on `NODE_OFFLINE` + auto-recovery on
 *      holder resume, and `minIntervalMs` wake + parked `_task` dispatch to `collection`.
 *   4. `transition.prepare` + `transientKeys` + `once`/`onceKey` + `override.replayOnce` +
 *      `stateGuards.nonRepeatable`: real registered microservice `e2ev18prep` called via
 *      Router by `system.fulfillment` with narrow per-method permit, verifying `_fulfillment`
 *      tenant injection, zero-persistence `transientKeys` flowing into a live HTTP Steward peer,
 *      `once` blocking self-loop & plain `override`, `replayOnce: true` audited override,
 *      `flcb_` callback completion, `nonRepeatable` re-entry rejection, and `prepare.onError` suspend.
 *   5. `assistPolicy`: deterministic suspension triage, tamper-proof `instance.assist.autoResumes`
 *      immune to `instance.update`, bounded auto-resume firing real `collection.payment.record`
 *      `_tasks` via `flush`, quota exhaustion -> `hold`, and manual `resume` counter reset.
 *   6. `kind: "barrier_checkin"`: multi-child fan-in under `$owner` scope across direct
 *      `transition`, anonymous `flcb_` `callback`, and `reap` timeout — cross-tenant isolated
 *      and settling parent coordinator to trigger `market.shipment.create` once.
 */

const http = require('http');
const { rpc } = require('../lib/client');
const { read: readCtx } = require('../lib/context');
const redisLib = require('../lib/redis');
const V = require('../lib/verify');
const { ADMIN_TOKEN, sessionUser, setPermit, cleanupUser } = require('../harness/identity');
const { WL_KEY, TASK_WHITELIST_SUPERSET } = require('../lib/whitelist');
const { BOT_PERMITS } = require('../../deploy/bot-permits');
const { createAuthHandlers } = require('../../api/library/auth');
const jsonrpcLib = require('../../api/library/jsonrpc');

function createJsonServer(handler) {
    return http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            req.path = (req.url || '/').split('?')[0];
            req.ip = req.socket?.remoteAddress || '127.0.0.1';
            try { req.body = raw ? JSON.parse(raw) : {}; } catch (_) { req.body = {}; }
            let statusCode = 200;
            const resShim = {
                status(code) { statusCode = code; return resShim; },
                json(payload) {
                    const out = JSON.stringify(payload);
                    res.writeHead(statusCode, {
                        'Content-Type': 'application/json',
                        'Content-Length': Buffer.byteLength(out),
                    });
                    res.end(out);
                    return resShim;
                },
            };
            Promise.resolve(handler(req, resShim)).catch((err) => {
                const out = JSON.stringify({ jsonrpc: '2.0', id: req.body?.id ?? null, error: { code: -32603, message: err.message } });
                res.writeHead(500, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(out) });
                res.end(out);
            });
        });
    });
}

const PROFILE = (process.env.E2E_PROFILE || 'lite').toLowerCase();
const gate = PROFILE === 'full' ? describe : describe.skip;

const P = process.pid;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(fn, predicate, { tries = 120, delay = 250 } = {}) {
    for (let i = 0; i < tries; i++) {
        const v = await fn();
        if (predicate(v)) return v;
        await sleep(delay);
    }
    return null;
}

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let d = '';
            res.on('data', (c) => (d += c));
            res.on('end', () => {
                try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
            });
        }).on('error', reject);
    });
}

gate('114 · fulfillment v1.8 declarative convergence (live full-stack mesh)', () => {
    let redis;
    let prevWhitelist;
    let submitter;
    let tenantA;
    let tenantB;

    // Ephemeral in-mesh microservice for `transition.prepare` + mock external Steward peer
    let prepServer = null;
    let prepPort = 0;
    let prepBehavior = 'ok';
    const prepReceivedCalls = [];

    let peerServer = null;
    let peerPort = 0;
    const peerReceivedCalls = [];

    // Tracked Redis keys for clean teardown
    const createdProfiles = new Set();
    const createdInstances = new Set();
    const createdBarriers = new Set();
    const createdPayments = new Set();
    const createdShipments = new Set();

    function trackProfile(id) { if (id) createdProfiles.add(id); return id; }
    function trackInstance(id) { if (id) createdInstances.add(id); return id; }

    beforeAll(async () => {
        redis = await redisLib.connect();
        prevWhitelist = await redis.get(WL_KEY);
        await redis.set(WL_KEY, JSON.stringify(TASK_WHITELIST_SUPERSET));

        // 1) Create submitter + two row-isolated `$owner` tenant sessions (`storeId = SHOP_A / SHOP_B`)
        submitter = await sessionUser(redis, `v18-sub-${P}`, {
            fulfillment: ['fulfillment.profile.submit'],
        });
        tenantA = await sessionUser(redis, `v18-shopa-${P}`, {
            fulfillment: ['*'],
            collection: ['*'],
            market: ['*'],
        });
        await setPermit(redis, tenantA.uid, {
            allow_all: false,
            services: { fulfillment: ['*'], collection: ['*'], market: ['*'] },
            constraints: { $owner: { field: 'storeId', value: `SHOP_A_${P}` } },
        });

        tenantB = await sessionUser(redis, `v18-shopb-${P}`, {
            fulfillment: ['*'],
            collection: ['*'],
            market: ['*'],
        });
        await setPermit(redis, tenantB.uid, {
            allow_all: false,
            services: { fulfillment: ['*'], collection: ['*'], market: ['*'] },
            constraints: { $owner: { field: 'storeId', value: `SHOP_B_${P}` } },
        });

        // 2) Boot real Ed25519-authenticated microservice `e2ev18prep` and register on Router
        const routerUrl = (readCtx().routerUrl || 'http://localhost:8600/').replace(/\/+$/, '');
        const keyInfo = await httpGetJson(`${routerUrl}/auth/key`);
        const prepAuth = createAuthHandlers({
            serviceName: 'e2ev18prep',
            routerPublicKey: keyInfo.publicKey,
        });
        const prepIntrospection = [
            {
                name: 'e2ev18prep.invoice.seal',
                params: [
                    { name: 'orderRef', type: 'string', required: false, maxLength: 128 },
                    { name: '_fulfillment', type: 'object', required: false },
                ],
                returns_schema: [
                    { name: 'payloadDigest', type: 'string' },
                    { name: 'pendingDispatch', type: 'object' },
                ],
                description: 'Stateless invoice envelope sealer for v1.8 prepare e2e',
                ai: false,
            },
            { name: 'ping', params: [], description: 'Health', ai: true, public: true },
            { name: 'methods', params: [], description: 'Introspection', ai: false, public: true },
            { name: 'entities', params: [], description: 'Entities', ai: false, public: true },
        ];

        prepServer = createJsonServer(async (req, res) => {
            const urlPath = (req.url || '').split('?')[0];
            if (req.method === 'GET' && urlPath === '/auth/seed') {
                return prepAuth.handleSeed(req, res);
            }
            if (req.method === 'POST' && urlPath === '/auth/verify') {
                return prepAuth.handleVerify(req, res, 'e2ev18prep', '1.0.0', Date.now());
            }
            if (req.method === 'POST' && urlPath === '/jsonrpc') {
                let nextCalled = false;
                prepAuth.middleware(req, res, () => { nextCalled = true; });
                if (!nextCalled) return;
                const { method, params, id } = req.body || {};
                if (method === 'ping') return jsonrpcLib.success(res, { status: 'ok', service: 'e2ev18prep' }, id);
                if (method === 'methods') return jsonrpcLib.success(res, prepIntrospection, id);
                if (method === 'entities') return jsonrpcLib.success(res, {}, id);
                if (method === 'e2ev18prep.invoice.seal') {
                    prepReceivedCalls.push({ user: req.user, permit: req.permit, constraints: req.constraints, params });
                    if (prepBehavior === 'fail') {
                        return jsonrpcLib.error(res, jsonrpcLib.INVALID_PARAM('HSM key slot locked'), id);
                    }
                    if (prepBehavior === 'timeout') {
                        await sleep(1600);
                    }
                    return jsonrpcLib.success(res, {
                        payloadDigest: `sha256:sealed-${params?.orderRef || 'na'}`,
                        pendingDispatch: {
                            sealedTaxSecret: `RSA_OAEP_CIPHER_${P}_DO_NOT_PERSIST`,
                            invoiceCode: `INV-${params?.orderRef || '0'}`,
                        },
                    }, id);
                }
                return jsonrpcLib.error(res, jsonrpcLib.METHOD_NOT_FOUND(method), id, 404);
            }
            res.status(404).json({ error: 'Not Found' });
        });

        await new Promise((resolve) => {
            prepServer.listen(0, '127.0.0.1', () => {
                prepPort = prepServer.address().port;
                resolve();
            });
        });

        V.assertResult(
            await rpc('system.service.add', { url: `http://127.0.0.1:${prepPort}` }, ADMIN_TOKEN),
            'system.service.add(e2ev18prep)'
        );

        // Grant narrow per-method permit to `system.fulfillment` (NO wildcard, per §2.2.2 item 3!)
        const narrowFulfillmentPermit = {
            allow_all: false,
            services: {
                ...BOT_PERMITS['system.fulfillment'],
                e2ev18prep: ['e2ev18prep.invoice.seal'],
            },
        };
        V.assertResult(
            await rpc('user.bot.update', { uid: 'system.fulfillment', permit: narrowFulfillmentPermit }, ADMIN_TOKEN),
            'bot.update(system.fulfillment)'
        );
        const issuedBotTok = V.assertResult(
            await rpc('user.bot.issue.token', { uid: 'system.fulfillment' }, ADMIN_TOKEN),
            'bot.issue.token(system.fulfillment)'
        );
        V.assertResult(
            await rpc('fulfillment.token.set', {
                token: issuedBotTok.token,
                expiresAt: issuedBotTok.expiresAt,
                sub: 'system.fulfillment',
            }, ADMIN_TOKEN),
            'fulfillment.token.set'
        );

        // 3) Boot mock external Steward Peer JSON-RPC server
        peerServer = createJsonServer((req, res) => {
            const { method, params, id } = req.body || {};
            peerReceivedCalls.push({ method, params, headers: req.headers });
            return res.json({
                jsonrpc: '2.0',
                id,
                result: {
                    bridgeId: `br-${peerReceivedCalls.length}`,
                    acceptedAt: Date.now(),
                },
            });
        });
        await new Promise((resolve) => {
            peerServer.listen(0, '127.0.0.1', () => {
                peerPort = peerServer.address().port;
                resolve();
            });
        });
    }, 60_000);

    afterAll(async () => {
        try {
            // Restore system.fulfillment bot permit
            await rpc('user.bot.update', {
                uid: 'system.fulfillment',
                permit: { allow_all: false, services: BOT_PERMITS['system.fulfillment'] },
            }, ADMIN_TOKEN);
            const restoredTok = await rpc('user.bot.issue.token', { uid: 'system.fulfillment' }, ADMIN_TOKEN);
            if (restoredTok.result?.token) {
                await rpc('fulfillment.token.set', {
                    token: restoredTok.result.token,
                    expiresAt: restoredTok.result.expiresAt,
                    sub: 'system.fulfillment',
                }, ADMIN_TOKEN);
            }
            await rpc('system.service.remove', { name: 'e2ev18prep' }, ADMIN_TOKEN);
        } catch (_) { /* best-effort */ }

        if (prepServer) await new Promise((r) => prepServer.close(() => r()));
        if (peerServer) await new Promise((r) => peerServer.close(() => r()));

        if (redis) {
            if (prevWhitelist) await redis.set(WL_KEY, prevWhitelist);
            else await redis.del(WL_KEY);

            for (const pid of createdProfiles) {
                await redis.del(`FULFILLMENT:PROFILE:${pid}`);
                await redis.sRem('FULFILLMENT:PROFILE:INDEX', pid);
            }
            for (const iid of createdInstances) {
                await redis.del(`FULFILLMENT:INSTANCE:${iid}`);
                await redis.sRem('FULFILLMENT:INSTANCE:INDEX', iid);
            }
            for (const bk of createdBarriers) {
                await redis.del(`FULFILLMENT:BARRIER:${bk}`);
                await redis.sRem('FULFILLMENT:BARRIER:INDEX', bk);
            }
            for (const payId of createdPayments) {
                await redis.del(`COLLECTION:PAYMENT:${payId}`);
                await redis.sRem('COLLECTION:PAYMENT:INDEX', payId);
            }
            for (const shpId of createdShipments) {
                await redis.del(`MARKET:SHIPMENT:${shpId}`);
                await redis.sRem('MARKET:SHIPMENT:INDEX', shpId);
            }
            const akKeys = await redisLib.scanAll(redis, 'FULFILLMENT:ACTIVEKEY:*');
            if (akKeys.length) await redis.del(akKeys);
            const laneKeys = await redisLib.scanAll(redis, `FULFILLMENT:LANE:e2e_node_${P}:*`);
            if (laneKeys.length) await redis.del(laneKeys);

            if (submitter) await cleanupUser(redis, submitter);
            if (tenantA) await cleanupUser(redis, tenantA);
            if (tenantB) await cleanupUser(redis, tenantB);
            await redis.quit();
        }
    }, 45_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 1. Live Lint Gate (Rules 10–15) & Governance (`state_meta` vs `stateGuards`)
    // ───────────────────────────────────────────────────────────────────────────

    test('① profile.submit enforces v1.8 Lint Rules 10–15; state_meta edits preserve APPROVED while stateGuards edits trigger re-review', async () => {
        const badId = `v18-bad-${P}`;
        const badRes = V.assertResult(await rpc('fulfillment.profile.submit', {
            id: badId,
            name: 'Broken v1.8 submission',
            stateGuards: { NONEXISTENT: { terminal: true } },
            concurrency: {
                lane: {
                    namespace: 'BAD_UPPER',
                    scope: 'n1',
                    acquireOnStates: ['DRAFT'],
                },
            },
            assistPolicy: {
                maxAutoResumes: 8,
                rules: [{ whenReasonCodeIn: ['ERR'], disposition: 'auto_resume', delayMs: 500 }],
            },
            transitions: [
                {
                    event: 'go', from: 'DRAFT', to: 'WORKING',
                    prepare: {
                        service: 'collection',
                        method: 'collection.payment.get',
                        timeoutMs: 9999,
                        transientKeys: ['secretBlob'],
                    },
                    actions: [
                        { kind: 'barrier_checkin', barrierKey: '' },
                        { type: 'task', method: 'notification.send', once: true, onceKey: 'BAD-KEY' },
                    ],
                },
                { event: 'finish', from: 'WORKING', to: 'COMPLETED' },
            ],
        }, submitter.token), 'submit(bad v1.8)');

        expect(badRes.ok).toBe(false);
        const errs = badRes.lintReport.errors.join('\n');
        expect(errs).toMatch(/NONEXISTENT/);
        expect(errs).toMatch(/BAD_UPPER/);
        expect(errs).toMatch(/maxAutoResumes/);
        expect(errs).toMatch(/timeoutMs must be a positive number <= 8000/);
        expect(errs).toMatch(/target state 'WORKING' must configure stateTtls/);
        expect(errs).toMatch(/barrier_checkin action requires/);
        expect(errs).toMatch(/BAD-KEY/);

        // Clean v1.8 submission -> approve -> UI-only state_meta edit vs executable stateGuards edit
        const cleanId = trackProfile(`v18-gov-${P}`);
        const cleanSub = V.assertResult(await rpc('fulfillment.profile.submit', {
            id: cleanId,
            name: 'Clean v1.8 submission',
            stateGuards: { FAILED: { terminal: true } },
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'WORKING', actions: [] },
                { event: 'fail', from: 'WORKING', to: 'FAILED', actions: [] },
                { event: 'done', from: 'WORKING', to: 'COMPLETED', actions: [] },
            ],
        }, submitter.token), 'submit(clean v1.8)');
        expect(cleanSub.ok).toBe(true);
        expect(cleanSub.reviewState).toBe('PENDING_REVIEW');

        const approved = V.assertResult(await rpc('fulfillment.profile.approve', { id: cleanId }, ADMIN_TOKEN), 'approve');
        expect(approved.reviewState).toBe('APPROVED');
        const profBefore = V.assertResult(await rpc('fulfillment.profile.get', { id: cleanId }, ADMIN_TOKEN), 'get approved');
        const digest1 = profBefore.approvedDigest;
        expect(digest1).toMatch(/^[a-f0-9]{64}$/);

        // UI-only state_meta update MUST NOT reopen review or alter approvedDigest
        V.assertResult(await rpc('fulfillment.profile.update', {
            id: cleanId,
            state_meta: {
                WORKING: { label: { zh: '执行中' }, group: { key: 'EXEC', label: { zh: '执行阶段' } } },
                FAILED: { terminal: true },
            },
        }, ADMIN_TOKEN), 'update(state_meta)');
        const profAfterUi = V.assertResult(await rpc('fulfillment.profile.get', { id: cleanId }, ADMIN_TOKEN), 'get after ui');
        expect(profAfterUi.reviewState).toBe('APPROVED');
        expect(profAfterUi.approvedDigest).toBe(digest1);

        // Create an active instance while APPROVED
        const govInst = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `gov-ord-${P}`,
            profileId: cleanId,
            meta: { storeId: `SHOP_A_${P}` },
        }, tenantA.token), 'create on approved');
        trackInstance(govInst.id);

        // Executable edit to stateGuards reopens PENDING_REVIEW and freezes in-flight instance!
        V.assertResult(await rpc('fulfillment.profile.update', {
            id: cleanId,
            stateGuards: { FAILED: { terminal: true }, WORKING: { nonRepeatable: true } },
        }, ADMIN_TOKEN), 'update(stateGuards)');
        const profReopened = V.assertResult(await rpc('fulfillment.profile.get', { id: cleanId }, ADMIN_TOKEN), 'get reopened');
        expect(profReopened.reviewState).toBe('PENDING_REVIEW');
        expect(profReopened.approvedDigest).toBeFalsy();

        const frozenAdvance = await rpc('fulfillment.instance.transition', { id: govInst.id, event: 'start' }, tenantA.token);
        V.assertRpcError(frozenAdvance, -32005, 'frozen instance must reject transition');
    }, 45_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 2. Live `activeKey` Uniqueness + `$owner` Isolation + `stateGuards.terminal`
    // ───────────────────────────────────────────────────────────────────────────

    test('② concurrency.activeKey rejects live duplicates (-32009 ACTIVE_KEY_CONFLICT), holds across ASSIST_REQUIRED, isolates $owner, releases on stateGuards.terminal, and self-heals stale holders', async () => {
        const akProfId = trackProfile(`v18-ak-${P}`);
        V.assertResult(await rpc('fulfillment.profile.create', {
            id: akProfId,
            name: 'ActiveKey E2E',
            stateGuards: { FAILED: { terminal: true } },
            concurrency: {
                activeKey: { cat: [{ var: 'instance.meta.bookId' }, ':', { var: 'instance.meta.actionCode' }] },
                activeRejectMessage: '同一账套与动作已有在途履约实例',
            },
            transitions: [
                { event: 'run', from: 'DRAFT', to: 'RUNNING', actions: [] },
                { event: 'fail', from: 'RUNNING', to: 'FAILED', actions: [] },
                { event: 'done', from: 'RUNNING', to: 'COMPLETED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'profile.create(activeKey)');

        const a1 = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `ak-src-1-${P}`,
            profileId: akProfId,
            meta: { storeId: `SHOP_A_${P}`, bookId: 'BOOK_01', actionCode: 'INVOICE' },
        }, tenantA.token), 'tenantA create #1');
        trackInstance(a1.id);
        expect(a1.activeKey.rawKey).toBe('BOOK_01:INVOICE');

        // Duplicate activeKey in Tenant A -> -32009 CONFLICT with ACTIVE_KEY_CONFLICT
        const dupErr = V.assertRpcError(await rpc('fulfillment.instance.create', {
            sourceId: `ak-src-2-${P}`,
            profileId: akProfId,
            meta: { storeId: `SHOP_A_${P}`, bookId: 'BOOK_01', actionCode: 'INVOICE' },
        }, tenantA.token), -32009, 'duplicate activeKey must return -32009');
        expect(dupErr.message).toBe('同一账套与动作已有在途履约实例');
        expect(dupErr.data).toEqual({ reason: 'ACTIVE_KEY_CONFLICT' });

        // Updating meta.bookId after create does NOT drift frozen activeKey, and ASSIST_REQUIRED still holds activeKey
        V.assertResult(await rpc('fulfillment.instance.update', {
            id: a1.id,
            meta: { bookId: 'CHANGED_BOOK' },
        }, tenantA.token), 'update meta');
        V.assertResult(await rpc('fulfillment.instance.transition', { id: a1.id, event: 'run' }, tenantA.token), 'run a1');
        V.assertResult(await rpc('fulfillment.instance.suspend', { id: a1.id, reason: 'QR login', reasonCode: 'QR_REQUIRED' }, tenantA.token), 'suspend a1');

        V.assertRpcError(await rpc('fulfillment.instance.create', {
            sourceId: `ak-src-3-${P}`,
            profileId: akProfId,
            meta: { storeId: `SHOP_A_${P}`, bookId: 'BOOK_01', actionCode: 'INVOICE' },
        }, tenantA.token), -32009, 'ASSIST_REQUIRED must keep holding activeKey');

        // Tenant B with identical raw activeKey 'BOOK_01:INVOICE' succeeds ($owner namespace isolation!)
        const b1 = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `ak-b1-${P}`,
            profileId: akProfId,
            meta: { storeId: `SHOP_B_${P}`, bookId: 'BOOK_01', actionCode: 'INVOICE' },
        }, tenantB.token), 'tenantB create isolated');
        trackInstance(b1.id);

        // Resume a1 and transition to custom business terminal FAILED -> releases activeKey!
        V.assertResult(await rpc('fulfillment.instance.resume', { id: a1.id, resolution: 'Scanned' }, tenantA.token), 'resume a1');
        const failedA1 = V.assertResult(await rpc('fulfillment.instance.transition', { id: a1.id, event: 'fail' }, tenantA.token), 'fail a1');
        expect(failedA1.state).toBe('FAILED');

        const a2 = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `ak-src-4-${P}`,
            profileId: akProfId,
            meta: { storeId: `SHOP_A_${P}`, bookId: 'BOOK_01', actionCode: 'INVOICE' },
        }, tenantA.token), 'tenantA create #2 after FAILED release');
        trackInstance(a2.id);

        // Simulate abrupt eviction/crash of a2 WITHOUT eager activeKey release -> read-time liveness verification heals!
        await redis.del(`FULFILLMENT:INSTANCE:${a2.id}`);
        const a3 = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `ak-src-5-${P}`,
            profileId: akProfId,
            meta: { storeId: `SHOP_A_${P}`, bookId: 'BOOK_01', actionCode: 'INVOICE' },
        }, tenantA.token), 'tenantA create #3 self-healing stale holder');
        trackInstance(a3.id);
    }, 45_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 3. Live Cross-Profile & Cross-Tenant Physical `lane` + Cascade + Cooldown
    // ───────────────────────────────────────────────────────────────────────────

    test('③ concurrency.lane coordinates physical node across profiles & tenants, preserves lease on CAPTCHA, cascades NODE_OFFLINE + auto-recovers, and dispatches parked _tasks after minIntervalMs', async () => {
        const laneNs = `e2e_node_${P}`;
        const profInvoice = trackProfile(`v18-lane-inv-${P}`);
        const profScrape = trackProfile(`v18-lane-scr-${P}`);
        const orderRefA = `lane-pay-a-${P}`;
        const orderRefB = `lane-pay-b-${P}`;

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: profInvoice,
            name: 'Invoice RPA Sharing Browser Node',
            concurrency: {
                lane: {
                    namespace: laneNs,
                    scope: { var: 'instance.meta.nodeSite' },
                    acquireOnStates: ['AUTH_LOGIN', 'EXECUTING_TASK'],
                    maxConcurrent: 1,
                    minIntervalMs: 1200,
                    releaseOnSuspendCodes: ['NODE_OFFLINE'],
                    cascadeSuspendCodes: ['NODE_OFFLINE'],
                },
            },
            transitions: [
                {
                    event: 'enter_browser', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{
                        type: 'task',
                        method: 'collection.payment.record',
                        params: { source: 'fulfillment', orderId: { var: 'instance.meta.payOrderRef' }, amount: 101, currency: 'CNY' },
                    }],
                },
                { event: 'login_ok', from: 'AUTH_LOGIN', to: 'EXECUTING_TASK', actions: [] },
                { event: 'finish', from: 'EXECUTING_TASK', to: 'COMPLETED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'create profInvoice');

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: profScrape,
            name: 'Scrape RPA Sharing Same Browser Node',
            concurrency: {
                lane: {
                    namespace: laneNs,
                    scope: { var: 'instance.meta.nodeSite' },
                    acquireOnStates: ['AUTH_LOGIN'],
                    maxConcurrent: 1,
                    minIntervalMs: 1200,
                },
            },
            transitions: [
                {
                    event: 'enter_browser', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{
                        type: 'task',
                        method: 'collection.payment.record',
                        params: { source: 'fulfillment', orderId: { var: 'instance.meta.payOrderRef' }, amount: 202, currency: 'CNY' },
                    }],
                },
                { event: 'done', from: 'AUTH_LOGIN', to: 'COMPLETED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'create profScrape');

        const holderInst = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `lane-h-${P}`,
            profileId: profInvoice,
            meta: { storeId: `SHOP_A_${P}`, nodeSite: 'HAND001:chinatax', payOrderRef: orderRefA },
        }, tenantA.token), 'create holder');
        trackInstance(holderInst.id);

        const waiterInst = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `lane-w-${P}`,
            profileId: profScrape,
            meta: { storeId: `SHOP_B_${P}`, nodeSite: 'HAND001:chinatax', payOrderRef: orderRefB },
        }, tenantB.token), 'create waiter');
        trackInstance(waiterInst.id);

        // Tenant A enters AUTH_LOGIN -> GRANTED immediately, _task records payment 101 in collection
        const hStep1 = V.assertResult(await rpc('fulfillment.instance.transition', {
            id: holderInst.id,
            event: 'enter_browser',
        }, tenantA.token), 'holder enter_browser');
        expect(hStep1._lane).toEqual({ status: 'GRANTED', position: 0 });

        const payA = await poll(
            async () => V.assertResult(await rpc('collection.payment.list', { pageSize: 500 }, tenantA.token), 'list payA'),
            (r) => r.items.some((x) => x.orderId === orderRefA)
        );
        expect(payA).toBeTruthy();
        createdPayments.add(payA.items.find((x) => x.orderId === orderRefA).id);

        // Tenant B (different profile AND different tenant!) enters AUTH_LOGIN -> QUEUED (minimal _lane exposure, task parked!)
        const wStep1 = V.assertResult(await rpc('fulfillment.instance.transition', {
            id: waiterInst.id,
            event: 'enter_browser',
        }, tenantB.token), 'waiter enter_browser');
        expect(wStep1.state).toBe('AUTH_LOGIN');
        expect(wStep1._lane).toEqual({ status: 'QUEUED', position: 1 });
        expect(Object.keys(wStep1._lane).sort()).toEqual(['position', 'status']);

        await sleep(400);
        const payBWhileQueued = V.assertResult(await rpc('collection.payment.list', { pageSize: 500 }, tenantB.token), 'list payB while queued');
        expect(payBWhileQueued.items.some((x) => x.orderId === orderRefB)).toBe(false);

        // Holder seamlessly continues AUTH_LOGIN -> EXECUTING_TASK without losing lease
        const hStep2 = V.assertResult(await rpc('fulfillment.instance.transition', {
            id: holderInst.id,
            event: 'login_ok',
        }, tenantA.token), 'holder login_ok');
        expect(hStep2._lane).toEqual({ status: 'GRANTED', position: 0 });

        // CAPTCHA suspend retains lease (waiter stays in AUTH_LOGIN queue)
        V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: holderInst.id,
            reason: 'Manual SMS code',
            reasonCode: 'CAPTCHA',
        }, tenantA.token), 'holder CAPTCHA suspend');
        const wDuringCaptcha = V.assertResult(await rpc('fulfillment.instance.get', { id: waiterInst.id }, tenantB.token), 'waiter during CAPTCHA');
        expect(wDuringCaptcha.state).toBe('AUTH_LOGIN');
        V.assertResult(await rpc('fulfillment.instance.resume', { id: holderInst.id, resolution: 'SMS entered' }, tenantA.token), 'holder CAPTCHA resume');

        // NODE_OFFLINE suspend cascades LANE_CASCADE to Tenant B waiter AND releases holder lease
        V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: holderInst.id,
            reason: 'Desktop agent disconnected',
            reasonCode: 'NODE_OFFLINE',
        }, tenantA.token), 'holder NODE_OFFLINE suspend');

        const wCascaded = V.assertResult(await rpc('fulfillment.instance.get', { id: waiterInst.id }, tenantB.token), 'waiter cascaded');
        expect(wCascaded.state).toBe('ASSIST_REQUIRED');
        expect(wCascaded.suspension.reasonCode).toBe('LANE_CASCADE');
        expect(wCascaded.suspension.cascadedFrom).toBeUndefined();

        // Resuming holder automatically recovers Tenant B waiter back into AUTH_LOGIN queue!
        V.assertResult(await rpc('fulfillment.instance.resume', {
            id: holderInst.id,
            resolution: 'Desktop agent reconnected',
        }, tenantA.token), 'holder NODE_OFFLINE resume');

        const wRecovered = V.assertResult(await rpc('fulfillment.instance.get', { id: waiterInst.id }, tenantB.token), 'waiter recovered');
        expect(wRecovered.state).toBe('AUTH_LOGIN');
        expect(wRecovered.suspension).toBeNull();
        expect(wRecovered.lane.status).toBe('QUEUED');

        // Holder finishes -> releases lane -> after minIntervalMs (1200ms), flush grants waiter and Router dispatches Tenant B's parked payment!
        V.assertResult(await rpc('fulfillment.instance.transition', {
            id: holderInst.id,
            event: 'finish',
        }, tenantA.token), 'holder finish');

        await sleep(1350);
        await rpc('fulfillment.instance.flush', {}, ADMIN_TOKEN);

        const payBAfterGrant = await poll(
            async () => V.assertResult(await rpc('collection.payment.list', { pageSize: 500 }, tenantB.token), 'list payB after grant'),
            (r) => r.items.some((x) => x.orderId === orderRefB)
        );
        expect(payBAfterGrant).toBeTruthy();
        const recB = payBAfterGrant.items.find((x) => x.orderId === orderRefB);
        createdPayments.add(recB.id);
        expect(recB.amount).toBe(202);
    }, 90_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 4. Live `prepare` + `transientKeys` + `peer_rpc_with_callback` + `once` + `nonRepeatable`
    // ───────────────────────────────────────────────────────────────────────────

    test('④ transition.prepare calls live microservice via system.fulfillment, feeds transientKeys to Steward peer with zero persistence, enforces once/replayOnce & nonRepeatable, and handles prepare.onError', async () => {
        const prepProfId = trackProfile(`v18-prep-once-${P}`);
        prepReceivedCalls.length = 0;
        peerReceivedCalls.length = 0;

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: prepProfId,
            name: 'Tax Submit Prepare + Once + NonRepeatable',
            stateGuards: {
                C1_TAX_SUBMIT: { nonRepeatable: true },
                FAILED: { terminal: true },
            },
            stateTtls: {
                C1_TAX_SUBMIT: { ttlMs: 120000, event: 'submit_timeout' },
            },
            transitions: [
                { event: 'pack_done', from: 'DRAFT', to: 'B_PACKING', actions: [] },
                {
                    event: 'submit_tax', from: 'B_PACKING', to: 'C1_TAX_SUBMIT',
                    prepare: {
                        service: 'e2ev18prep',
                        method: 'e2ev18prep.invoice.seal',
                        params: { orderRef: { var: 'instance.sourceId' } },
                        timeoutMs: 1000,
                        transientKeys: ['pendingDispatch'],
                        onError: { event: 'suspend', reasonCode: 'PREPARE_FAILED', metaKey: 'prepareError' },
                    },
                    evidence: { requiredFields: ['payloadDigest'] },
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        endpoint: `http://127.0.0.1:${peerPort}/jsonrpc`,
                        apiKey: 'e2e-steward-peer-key',
                        method: 'steward.bridge.dispatch',
                        paramsFromMeta: 'pendingDispatch',
                        once: true,
                        onceKey: 'chinatax_submit_blue',
                        resultMetaKey: 'activeBridge',
                        callback: { allowedEvents: ['tax_submitted_ok'] },
                    }],
                },
                {
                    event: 'retry_submit', from: 'C1_TAX_SUBMIT', to: 'C1_TAX_SUBMIT',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        endpoint: `http://127.0.0.1:${peerPort}/jsonrpc`,
                        apiKey: 'e2e-steward-peer-key',
                        method: 'steward.bridge.dispatch',
                        once: true,
                        onceKey: 'chinatax_submit_blue',
                        callback: { allowedEvents: ['tax_submitted_ok'] },
                    }],
                },
                { event: 'tax_submitted_ok', from: 'C1_TAX_SUBMIT', to: 'C2_TAX_VERIFY', actions: [] },
                { event: 'illegal_loopback', from: 'C2_TAX_VERIFY', to: 'C1_TAX_SUBMIT', actions: [] },
                { event: 'submit_timeout', from: 'C1_TAX_SUBMIT', to: 'FAILED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'create prepProfId');

        const invInst = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `INV-${P}`,
            profileId: prepProfId,
            meta: { storeId: `SHOP_A_${P}` },
        }, tenantA.token), 'create invInst');
        trackInstance(invInst.id);

        V.assertResult(await rpc('fulfillment.instance.transition', { id: invInst.id, event: 'pack_done' }, tenantA.token), 'pack_done');

        // 4a) First test prepare failure/timeout -> suspends in B_PACKING without entering C1_TAX_SUBMIT!
        prepBehavior = 'timeout';
        const onPrepTimeout = V.assertResult(await rpc('fulfillment.instance.transition', {
            id: invInst.id,
            event: 'submit_tax',
        }, tenantA.token), 'submit_tax timeout -> suspend');
        expect(onPrepTimeout.state).toBe('ASSIST_REQUIRED');
        expect(onPrepTimeout.suspension.blockedState).toBe('B_PACKING');
        expect(onPrepTimeout.suspension.reasonCode).toBe('PREPARE_FAILED');
        expect(onPrepTimeout.meta.prepareError.code).toBe('PREPARE_TIMEOUT');
        expect(peerReceivedCalls).toHaveLength(0);

        V.assertResult(await rpc('fulfillment.instance.resume', {
            id: invInst.id,
            resolution: 'HSM recovered',
        }, tenantA.token), 'resume after prep timeout');

        // 4b) Now prepare succeeds -> calls e2ev18prep as system.fulfillment with _fulfillment, delivers transient cipher to peer, strips from Redis!
        prepBehavior = 'ok';
        const submitted = V.assertResult(await rpc('fulfillment.instance.transition', {
            id: invInst.id,
            event: 'submit_tax',
        }, tenantA.token), 'submit_tax ok');
        expect(submitted.state).toBe('C1_TAX_SUBMIT');

        const lastPrepCall = prepReceivedCalls.at(-1);
        expect(lastPrepCall.user).toBe('system.fulfillment');
        expect(lastPrepCall.params._fulfillment).toEqual({
            instanceId: invInst.id,
            profileId: prepProfId,
            fromState: 'B_PACKING',
            toState: 'C1_TAX_SUBMIT',
            owner: { field: 'storeId', value: `SHOP_A_${P}` },
        });

        // Steward peer received both transient secret AND single-use callbackToken
        expect(peerReceivedCalls).toHaveLength(1);
        const peerPayload = peerReceivedCalls[0].params;
        expect(peerPayload.sealedTaxSecret).toBe(`RSA_OAEP_CIPHER_${P}_DO_NOT_PERSIST`);
        expect(peerPayload.upstream.callbackToken).toMatch(/^flcb_/);

        // Zero trace of transient secret in Redis, instance.get, or transition response!
        const rawRedisDoc = await redis.get(`FULFILLMENT:INSTANCE:${invInst.id}`);
        expect(rawRedisDoc).not.toContain('pendingDispatch');
        expect(rawRedisDoc).not.toContain(`RSA_OAEP_CIPHER_${P}_DO_NOT_PERSIST`);
        expect(JSON.stringify(submitted)).not.toContain(`RSA_OAEP_CIPHER_${P}_DO_NOT_PERSIST`);
        expect(submitted.meta.payloadDigest).toBe(`sha256:sealed-INV-${P}`);
        expect(submitted.meta.activeBridge.bridgeId).toBe('br-1');

        // 4c) Self-loop retry hitting same onceKey is blocked (-32602 ONCE_ACTION_ALREADY_FIRED)
        const onceErr = V.assertRpcError(await rpc('fulfillment.instance.transition', {
            id: invInst.id,
            event: 'retry_submit',
        }, tenantA.token), -32602, 'self-loop once must block');
        expect(onceErr.data).toEqual({ reason: 'ONCE_ACTION_ALREADY_FIRED' });
        expect(peerReceivedCalls).toHaveLength(1);

        // Plain admin override WITHOUT replayOnce is ALSO blocked!
        const plainOverrideErr = V.assertRpcError(await rpc('fulfillment.instance.override', {
            id: invInst.id,
            event: 'retry_submit',
            reason: 'operator force without replayOnce',
        }, ADMIN_TOKEN), -32602, 'plain override must still honor once');
        expect(plainOverrideErr.data).toEqual({ reason: 'ONCE_ACTION_ALREADY_FIRED' });
        expect(peerReceivedCalls).toHaveLength(1);

        // Explicit replayOnce: true + reason succeeds and audits forced + replayOnce!
        const forcedReplay = V.assertResult(await rpc('fulfillment.instance.override', {
            id: invInst.id,
            event: 'retry_submit',
            reason: 'Verified unsubmitted in ChinaTax portal',
            replayOnce: true,
        }, ADMIN_TOKEN), 'override with replayOnce');
        expect(peerReceivedCalls).toHaveLength(2);
        expect(forcedReplay.history.at(-1)).toMatchObject({ forced: true, replayOnce: true });

        // 4d) External Steward peer completes hop via PUBLIC flcb_ callback header (no user session!)
        const latestCbToken = peerReceivedCalls[1].params.upstream.callbackToken;
        const afterCb = V.assertResult(await rpc(
            'fulfillment.instance.callback',
            { event: 'tax_submitted_ok', metaUpdate: { invoiceNo: '263320000001' } },
            null,
            { authHeader: `Bearer ${latestCbToken}` }
        ), 'public flcb callback');
        expect(afterCb.state).toBe('C2_TAX_VERIFY');

        // 4e) Attempting to re-enter C1_TAX_SUBMIT from C2_TAX_VERIFY is blocked by stateGuards.nonRepeatable!
        const nonRepErr = V.assertRpcError(await rpc('fulfillment.instance.transition', {
            id: invInst.id,
            event: 'illegal_loopback',
        }, tenantA.token), -32602, 'nonRepeatable must reject re-entry');
        expect(nonRepErr.data).toEqual({ reason: 'NON_REPEATABLE_STATE' });
    }, 60_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 5. Live `assistPolicy` Bounded Auto-Resume + Tamper-Proof Engine Counter
    // ───────────────────────────────────────────────────────────────────────────

    test('⑤ assistPolicy auto-resumes via flush and dispatches real _tasks up to maxAutoResumes, resists meta tampering, and resets on manual resume', async () => {
        const assistProfId = trackProfile(`v18-assist-${P}`);
        const retryPayPrefix = `assist-pay-${P}`;

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: assistProfId,
            name: 'AssistPolicy E2E',
            assistPolicy: {
                maxAutoResumes: 2,
                resetOnManualResume: true,
                rules: [
                    {
                        whenReasonCodeIn: ['JST_EXPORT_COOLDOWN'],
                        disposition: 'auto_resume',
                        delayMs: 1000,
                        resumeEvent: 'retry_export',
                        resolution: 'JST export cooldown elapsed',
                    },
                ],
            },
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'EXPORTING', actions: [] },
                {
                    event: 'retry_export', from: 'EXPORTING', to: 'EXPORTING',
                    actions: [{
                        type: 'task',
                        method: 'collection.payment.record',
                        params: { source: 'fulfillment', orderId: { var: 'instance.meta.currentRetryRef' }, amount: 55, currency: 'CNY' },
                    }],
                },
                { event: 'done', from: 'EXPORTING', to: 'COMPLETED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'create assistProfId');

        const aInst = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `assist-src-${P}`,
            profileId: assistProfId,
            meta: { storeId: `SHOP_A_${P}`, currentRetryRef: `${retryPayPrefix}-1` },
        }, tenantA.token), 'create assist inst');
        trackInstance(aInst.id);
        V.assertResult(await rpc('fulfillment.instance.transition', { id: aInst.id, event: 'start' }, tenantA.token), 'start assist');

        // Auto-resume #1
        V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: aInst.id,
            reason: 'JST export queue busy',
            reasonCode: 'JST_EXPORT_COOLDOWN',
        }, tenantA.token), 'suspend #1');

        await sleep(1150);
        await rpc('fulfillment.instance.flush', {}, ADMIN_TOKEN);

        const pay1 = await poll(
            async () => V.assertResult(await rpc('collection.payment.list', { pageSize: 500 }, tenantA.token), 'poll retry #1 payment'),
            (r) => r.items.some((x) => x.orderId === `${retryPayPrefix}-1`)
        );
        expect(pay1).toBeTruthy();
        createdPayments.add(pay1.items.find((x) => x.orderId === `${retryPayPrefix}-1`).id);

        // Attempt to reset counter via instance.update(meta) -> engine-managed `instance.assist` stays 1!
        const tampered = V.assertResult(await rpc('fulfillment.instance.update', {
            id: aInst.id,
            meta: { currentRetryRef: `${retryPayPrefix}-2`, assist: { autoResumes: 0 } },
        }, tenantA.token), 'tamper attempt');
        expect(tampered.assist.autoResumes).toBe(1);
        const resumeHistEntry = tampered.history.find((h) => h.event === 'resume');
        expect(resumeHistEntry).toMatchObject({ auto: true, ruleIndex: 0 });

        // Auto-resume #2
        V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: aInst.id,
            reason: 'JST export queue busy again',
            reasonCode: 'JST_EXPORT_COOLDOWN',
        }, tenantA.token), 'suspend #2');
        await sleep(1150);
        await rpc('fulfillment.instance.flush', {}, ADMIN_TOKEN);

        const pay2 = await poll(
            async () => V.assertResult(await rpc('collection.payment.list', { pageSize: 500 }, tenantA.token), 'poll retry #2 payment'),
            (r) => r.items.some((x) => x.orderId === `${retryPayPrefix}-2`)
        );
        expect(pay2).toBeTruthy();
        createdPayments.add(pay2.items.find((x) => x.orderId === `${retryPayPrefix}-2`).id);

        // Suspend #3 -> quota (2) exhausted -> degrades to hold!
        const s3 = V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: aInst.id,
            reason: 'Still busy #3',
            reasonCode: 'JST_EXPORT_COOLDOWN',
        }, tenantA.token), 'suspend #3 exhausted');
        expect(s3.assist.autoResumes).toBe(2);
        expect(s3.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'QUOTA_EXHAUSTED' });

        // Manual operator resume resets autoResumes back to 0
        const manualRes = V.assertResult(await rpc('fulfillment.instance.resume', {
            id: aInst.id,
            resolution: 'Operator verified JST recovered',
        }, tenantA.token), 'manual resume reset');
        expect(manualRes.assist.autoResumes).toBe(0);
    }, 90_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 6. Live `barrier_checkin` Fan-In Across `transition` + `callback` + `reap`
    // ───────────────────────────────────────────────────────────────────────────

    test('⑥ barrier_checkin settles $owner-scoped fan-in barrier across direct transition, anonymous flcb_ callback, and reap timeout, firing parent shipment once', async () => {
        const parentProfId = trackProfile(`v18-bparent-${P}`);
        const childProfId = trackProfile(`v18-bchild-${P}`);
        const batchKey = `erp-batch-${P}`;
        const parentOrderId = `batch-ship-${P}`;
        createdBarriers.add(`storeId=SHOP_A_${P}:${batchKey}`);

        // Seed a payment so market.shipment.create has a paymentId
        const seedPay = V.assertResult(await rpc('collection.payment.record', {
            source: 'fulfillment',
            orderId: parentOrderId,
            amount: 300,
            currency: 'CNY',
        }, tenantA.token), 'seedPay');
        createdPayments.add(seedPay.id);

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: parentProfId,
            name: 'Batch Coordinator Parent',
            transitions: [
                { event: 'await_children', from: 'DRAFT', to: 'WAITING_FAN_IN', actions: [] },
                {
                    event: 'batch_settled', from: 'WAITING_FAN_IN', to: 'COMPLETED',
                    actions: [{
                        type: 'task',
                        method: 'market.shipment.create',
                        params: { orderId: { var: 'instance.sourceId' }, paymentId: { var: 'instance.meta.paymentId' } },
                    }],
                },
            ],
        }, ADMIN_TOKEN), 'create parentProfId');

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: childProfId,
            name: 'Batch Fan-Out Child',
            stateTtls: {
                SCRAPING: { ttlMs: 800, event: 'scrape_timeout' },
            },
            transitions: [
                { event: 'begin', from: 'DRAFT', to: 'SCRAPING', actions: [] },
                {
                    event: 'scrape_done', from: 'SCRAPING', to: 'COMPLETED',
                    actions: [{
                        kind: 'barrier_checkin',
                        barrierKey: { var: 'instance.meta.batchKey' },
                        outcome: 'DONE',
                        result: { shop: { var: 'instance.sourceId' } },
                    }],
                },
                {
                    event: 'scrape_timeout', from: 'SCRAPING', to: 'CANCELLED',
                    actions: [{
                        kind: 'barrier_checkin',
                        barrierKey: { var: 'instance.meta.batchKey' },
                        outcome: 'SKIPPED',
                    }],
                },
            ],
        }, ADMIN_TOKEN), 'create childProfId');

        const parentInst = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: parentOrderId,
            profileId: parentProfId,
            meta: { storeId: `SHOP_A_${P}`, paymentId: seedPay.id },
        }, tenantA.token), 'create parentInst');
        trackInstance(parentInst.id);
        V.assertResult(await rpc('fulfillment.instance.transition', { id: parentInst.id, event: 'await_children' }, tenantA.token), 'parent await');

        V.assertResult(await rpc('fulfillment.barrier.create', {
            barrierKey: batchKey,
            expectedCount: 3,
            onSettled: { target: 'fulfillment', instanceId: parentInst.id, event: 'batch_settled' },
        }, tenantA.token), 'barrier.create');

        // Spawn 3 children under Tenant A + 1 cross-tenant child under Tenant B
        const children = [];
        for (let i = 1; i <= 3; i++) {
            const ch = V.assertResult(await rpc('fulfillment.instance.create', {
                sourceId: `child-${i}-${P}`,
                profileId: childProfId,
                meta: { storeId: `SHOP_A_${P}`, batchKey },
            }, tenantA.token), `create child ${i}`);
            trackInstance(ch.id);
            V.assertResult(await rpc('fulfillment.instance.transition', { id: ch.id, event: 'begin' }, tenantA.token), `begin child ${i}`);
            children.push(ch);
        }

        // Cross-tenant rogue child with identical batchKey MUST NOT check into Tenant A's barrier
        const rogue = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `rogue-${P}`,
            profileId: childProfId,
            meta: { storeId: `SHOP_B_${P}`, batchKey },
        }, tenantB.token), 'create rogue');
        trackInstance(rogue.id);
        V.assertResult(await rpc('fulfillment.instance.transition', { id: rogue.id, event: 'begin' }, tenantB.token), 'begin rogue');
        const rogueDone = V.assertResult(await rpc('fulfillment.instance.transition', { id: rogue.id, event: 'scrape_done' }, tenantB.token), 'finish rogue');
        expect(rogueDone.barrierCheckins[0].ok).toBe(false);

        // Child 1 checks in via authenticated transition (1/3)
        const c1Res = V.assertResult(await rpc('fulfillment.instance.transition', {
            id: children[0].id,
            event: 'scrape_done',
        }, tenantA.token), 'child 1 done');
        expect(c1Res.barrierCheckins[0]).toMatchObject({ ok: true, justSettled: false });

        // Child 2 checks in via PUBLIC flcb_ callback with NO user session (2/3)
        const cbTok2 = V.assertResult(await rpc('fulfillment.instance.token.issue', {
            id: children[1].id,
            allowedEvents: ['scrape_done'],
        }, tenantA.token), 'issue tok child 2');
        const c2Res = V.assertResult(await rpc(
            'fulfillment.instance.callback',
            { event: 'scrape_done' },
            null,
            { authHeader: `Bearer ${cbTok2.callbackToken}` }
        ), 'child 2 callback');
        expect(c2Res.barrierCheckins[0]).toMatchObject({ ok: true, justSettled: false });

        // Child 3 exceeds 800ms stateTtls -> ADMIN reap triggers scrape_timeout -> barrier_checkin (3/3) -> settles parent & creates shipment!
        await sleep(950);
        const reapRes = V.assertResult(await rpc('fulfillment.instance.reap', {
            profileId: childProfId,
        }, ADMIN_TOKEN), 'reap child 3');
        expect(reapRes.reaped.some((r) => r.id === children[2].id)).toBe(true);

        const settledBarrier = V.assertResult(await rpc('fulfillment.barrier.get', { barrierKey: batchKey }, tenantA.token), 'barrier.get');
        expect(settledBarrier.status).toBe('SETTLED');
        expect(settledBarrier.completedCount).toBe(3);
        expect(settledBarrier.succeeded).toBe(2);
        expect(settledBarrier.skipped).toBe(1);

        const settledParent = V.assertResult(await rpc('fulfillment.instance.get', { id: parentInst.id }, tenantA.token), 'parent get');
        expect(settledParent.state).toBe('COMPLETED');

        // Verify downstream market.shipment.create _task actually created a single shipment in Market!
        const shipments = await poll(
            async () => V.assertResult(await rpc('market.shipment.list', { pageSize: 500 }, tenantA.token), 'poll shipment'),
            (r) => r.items.some((s) => s.orderId === parentOrderId)
        );
        expect(shipments).toBeTruthy();
        const matchingShipments = shipments.items.filter((s) => s.orderId === parentOrderId);
        expect(matchingShipments).toHaveLength(1);
        createdShipments.add(matchingShipments[0].id);
    }, 90_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 7. Live `reap` Sweeps for `lane.maxHoldMs`, `lane.queueTimeoutMs`, & Grant-Time `stateTtls`
    // ───────────────────────────────────────────────────────────────────────────

    test('⑦ instance.reap enforces lane.queueTimeoutMs while queued (exempting stateTtls) and lane.maxHoldMs on stuck holders (releasing lease)', async () => {
        const laneNs = `e2e_node_${P}`;
        const holdProfId = trackProfile(`v18-lane-hold-${P}`);
        const qtoProfId = trackProfile(`v18-lane-qto-${P}`);

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: holdProfId,
            name: 'Lane MaxHoldMs E2E',
            concurrency: {
                lane: {
                    namespace: laneNs,
                    scope: 'HAND002:jky',
                    acquireOnStates: ['ACTIVE_SLOT'],
                    maxConcurrent: 1,
                    maxHoldMs: 1200,
                },
            },
            transitions: [
                { event: 'grab', from: 'DRAFT', to: 'ACTIVE_SLOT', actions: [] },
                { event: 'done', from: 'ACTIVE_SLOT', to: 'COMPLETED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'create holdProfId');

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: qtoProfId,
            name: 'Lane QueueTimeoutMs E2E',
            stateTtls: {
                // Intentionally shorter than queueTimeoutMs to prove stateTtls is suspended while QUEUED!
                ACTIVE_SLOT: { ttlMs: 300, event: 'slot_ttl_expired' },
            },
            concurrency: {
                lane: {
                    namespace: laneNs,
                    scope: 'HAND002:jky',
                    acquireOnStates: ['ACTIVE_SLOT'],
                    maxConcurrent: 1,
                    queueTimeoutMs: 900,
                    onQueueTimeout: { event: 'suspend', reasonCode: 'CUSTOM_QUEUE_EXPIRED' },
                },
            },
            transitions: [
                { event: 'grab', from: 'DRAFT', to: 'ACTIVE_SLOT', actions: [] },
                { event: 'slot_ttl_expired', from: 'ACTIVE_SLOT', to: 'CANCELLED', actions: [] },
                { event: 'done', from: 'ACTIVE_SLOT', to: 'COMPLETED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'create qtoProfId');

        const stuckHolder = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `hold-1-${P}`,
            profileId: holdProfId,
            meta: { storeId: `SHOP_A_${P}` },
        }, tenantA.token), 'create stuckHolder');
        trackInstance(stuckHolder.id);

        const queuedWaiter = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `qto-1-${P}`,
            profileId: qtoProfId,
            meta: { storeId: `SHOP_B_${P}` },
        }, tenantB.token), 'create queuedWaiter');
        trackInstance(queuedWaiter.id);

        const hGrant = V.assertResult(await rpc('fulfillment.instance.transition', { id: stuckHolder.id, event: 'grab' }, tenantA.token), 'grab stuckHolder');
        expect(hGrant._lane.status).toBe('GRANTED');

        const wQueued = V.assertResult(await rpc('fulfillment.instance.transition', { id: queuedWaiter.id, event: 'grab' }, tenantB.token), 'grab queuedWaiter');
        expect(wQueued._lane).toEqual({ status: 'QUEUED', position: 1 });

        // At +450ms (> 300ms stateTtls, < 900ms queueTimeoutMs): queuedWaiter MUST NOT be reaped by stateTtls!
        await sleep(450);
        const earlyReap = V.assertResult(await rpc('fulfillment.instance.reap', { profileId: qtoProfId }, ADMIN_TOKEN), 'early reap');
        expect(earlyReap.reaped).toEqual([]);

        // At +600ms more (total ~1050ms > 900ms queueTimeoutMs): queuedWaiter is suspended with CUSTOM_QUEUE_EXPIRED!
        await sleep(600);
        const qtoReap = V.assertResult(await rpc('fulfillment.instance.reap', { profileId: qtoProfId }, ADMIN_TOKEN), 'qto reap');
        expect(qtoReap.reaped.some((r) => r.id === queuedWaiter.id)).toBe(true);
        const wAfterQto = V.assertResult(await rpc('fulfillment.instance.get', { id: queuedWaiter.id }, tenantB.token), 'get wAfterQto');
        expect(wAfterQto.state).toBe('ASSIST_REQUIRED');
        expect(wAfterQto.suspension.reasonCode).toBe('CUSTOM_QUEUE_EXPIRED');

        // At +350ms more (total ~1400ms > 1200ms maxHoldMs): stuckHolder is suspended with LANE_HOLD_TIMEOUT and releases the lane!
        await sleep(350);
        const holdReap = V.assertResult(await rpc('fulfillment.instance.reap', { profileId: holdProfId }, ADMIN_TOKEN), 'hold reap');
        expect(holdReap.reaped.some((r) => r.id === stuckHolder.id)).toBe(true);
        const hAfterHoldTmo = V.assertResult(await rpc('fulfillment.instance.get', { id: stuckHolder.id }, tenantA.token), 'get hAfterHoldTmo');
        expect(hAfterHoldTmo.state).toBe('ASSIST_REQUIRED');
        expect(hAfterHoldTmo.suspension.reasonCode).toBe('LANE_HOLD_TIMEOUT');
        expect(hAfterHoldTmo.lane).toBeUndefined();

        // New comer immediately gets GRANTED because stuckHolder's lease was released!
        const newcomer = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `hold-2-${P}`,
            profileId: holdProfId,
            meta: { storeId: `SHOP_B_${P}` },
        }, tenantB.token), 'create newcomer');
        trackInstance(newcomer.id);
        const ncGrant = V.assertResult(await rpc('fulfillment.instance.transition', { id: newcomer.id, event: 'grab' }, tenantB.token), 'grab newcomer');
        expect(ncGrant._lane).toEqual({ status: 'GRANTED', position: 0 });
    }, 60_000);

    // ───────────────────────────────────────────────────────────────────────────
    // 8. Live `assistPolicy` JsonLogic Condition, Per-Rule `maxAttempts`, Forbidden States & `once` Fallback
    // ───────────────────────────────────────────────────────────────────────────

    test('⑧ assistPolicy enforces JsonLogic condition over { instance, suspension }, per-rule maxAttempts, forbidden nonRepeatable states, and once-blocked fallback to hold', async () => {
        const apEdgeProf = trackProfile(`v18-apedge-${P}`);

        V.assertResult(await rpc('fulfillment.profile.create', {
            id: apEdgeProf,
            name: 'AssistPolicy Edge Guards E2E',
            stateGuards: {
                LOCKED_VERIFY: { nonRepeatable: true },
            },
            assistPolicy: {
                maxAutoResumes: 4,
                neverAutoResumeFromStates: ['SENSITIVE_REVIEW'],
                rules: [
                    {
                        whenReasonCodeIn: ['TRANSIENT_TAB'],
                        condition: { '==': [{ var: 'suspension.checkpoint.retryable' }, true] },
                        disposition: 'auto_resume',
                        maxAttempts: 1,
                        delayMs: 1000,
                        resumeEvent: 'retry_tab',
                    },
                    {
                        whenReasonCodeIn: ['AFTER_ONCE_ERR'],
                        disposition: 'auto_resume',
                        delayMs: 1000,
                        resumeEvent: 'fire_once_step',
                    },
                ],
            },
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'SCRAPING', actions: [] },
                { event: 'retry_tab', from: 'SCRAPING', to: 'SCRAPING', actions: [] },
                {
                    event: 'fire_once_step', from: 'SCRAPING', to: 'SCRAPING',
                    actions: [{ type: 'task', method: 'notification.send', once: true, onceKey: 'single_notify', params: { targetId: 'ops', title: 'once', content: 'ok' } }],
                },
                { event: 'to_sensitive', from: 'SCRAPING', to: 'SENSITIVE_REVIEW', actions: [] },
                { event: 'to_locked', from: 'SENSITIVE_REVIEW', to: 'LOCKED_VERIFY', actions: [] },
                { event: 'done', from: '*', to: 'COMPLETED', actions: [] },
            ],
        }, ADMIN_TOKEN), 'create apEdgeProf');

        const edgeInst = V.assertResult(await rpc('fulfillment.instance.create', {
            sourceId: `apedge-1-${P}`,
            profileId: apEdgeProf,
            meta: { storeId: `SHOP_A_${P}` },
        }, tenantA.token), 'create edgeInst');
        trackInstance(edgeInst.id);
        V.assertResult(await rpc('fulfillment.instance.transition', { id: edgeInst.id, event: 'start' }, tenantA.token), 'start edgeInst');

        // 8a) Condition false (`checkpoint.retryable = false`) -> defaults to hold!
        const sNoMatch = V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: edgeInst.id,
            reason: 'Tab crashed non-retryable',
            reasonCode: 'TRANSIENT_TAB',
            checkpoint: { retryable: false },
        }, tenantA.token), 'suspend retryable=false');
        expect(sNoMatch.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'DEFAULT_HOLD' });
        V.assertResult(await rpc('fulfillment.instance.resume', { id: edgeInst.id, resolution: 'reset' }, tenantA.token), 'resume 8a');

        // 8b) Condition true (`checkpoint.retryable = true`) -> auto-resumes once, then 2nd attempt hits per-rule maxAttempts=1!
        const sMatch1 = V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: edgeInst.id,
            reason: 'Tab crashed retryable #1',
            reasonCode: 'TRANSIENT_TAB',
            checkpoint: { retryable: true },
        }, tenantA.token), 'suspend retryable=true #1');
        expect(sMatch1.assist.lastDecision.disposition).toBe('auto_resume');
        await sleep(1100);
        await rpc('fulfillment.instance.flush', {}, ADMIN_TOKEN);
        const afterAuto1 = V.assertResult(await rpc('fulfillment.instance.get', { id: edgeInst.id }, tenantA.token), 'after auto #1');
        expect(afterAuto1.state).toBe('SCRAPING');
        expect(afterAuto1.assist.byRule['0']).toBe(1);

        const sMatch2 = V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: edgeInst.id,
            reason: 'Tab crashed retryable #2',
            reasonCode: 'TRANSIENT_TAB',
            checkpoint: { retryable: true },
        }, tenantA.token), 'suspend retryable=true #2');
        expect(sMatch2.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'QUOTA_EXHAUSTED', ruleIndex: 0 });
        V.assertResult(await rpc('fulfillment.instance.resume', { id: edgeInst.id, resolution: 'manual' }, tenantA.token), 'resume 8b');

        // 8c) Fire `fire_once_step` once, then suspend with `AFTER_ONCE_ERR` -> flush hits ONCE_ACTION_ALREADY_FIRED and safely degrades to hold!
        V.assertResult(await rpc('fulfillment.instance.transition', { id: edgeInst.id, event: 'fire_once_step' }, tenantA.token), 'fire_once_step #1');
        V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: edgeInst.id,
            reason: 'Error after once',
            reasonCode: 'AFTER_ONCE_ERR',
        }, tenantA.token), 'suspend AFTER_ONCE_ERR');
        await sleep(1100);
        await rpc('fulfillment.instance.flush', {}, ADMIN_TOKEN);
        const heldOnOnce = V.assertResult(await rpc('fulfillment.instance.get', { id: edgeInst.id }, tenantA.token), 'get heldOnOnce');
        expect(heldOnOnce.state).toBe('ASSIST_REQUIRED');
        expect(heldOnOnce.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'ONCE_ACTION_ALREADY_FIRED' });
        V.assertResult(await rpc('fulfillment.instance.resume', { id: edgeInst.id, resolution: 'manual' }, tenantA.token), 'resume 8c');

        // 8d) Both neverAutoResumeFromStates ('SENSITIVE_REVIEW') AND stateGuards.nonRepeatable ('LOCKED_VERIFY') forbid auto-resume!
        V.assertResult(await rpc('fulfillment.instance.transition', { id: edgeInst.id, event: 'to_sensitive' }, tenantA.token), 'to_sensitive');
        const sSens = V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: edgeInst.id,
            reason: 'Retryable code in sensitive state',
            reasonCode: 'TRANSIENT_TAB',
            checkpoint: { retryable: true },
        }, tenantA.token), 'suspend in SENSITIVE_REVIEW');
        expect(sSens.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'FORBIDDEN_STATE', state: 'SENSITIVE_REVIEW' });
        V.assertResult(await rpc('fulfillment.instance.resume', { id: edgeInst.id, resolution: 'manual' }, tenantA.token), 'resume sensitive');

        V.assertResult(await rpc('fulfillment.instance.transition', { id: edgeInst.id, event: 'to_locked' }, tenantA.token), 'to_locked');
        const sLocked = V.assertResult(await rpc('fulfillment.instance.suspend', {
            id: edgeInst.id,
            reason: 'Retryable code in nonRepeatable state',
            reasonCode: 'TRANSIENT_TAB',
            checkpoint: { retryable: true },
        }, tenantA.token), 'suspend in LOCKED_VERIFY');
        expect(sLocked.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'FORBIDDEN_STATE', state: 'LOCKED_VERIFY' });
    }, 60_000);
});
