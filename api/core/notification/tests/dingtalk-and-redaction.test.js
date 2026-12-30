/**
 * End-to-end notification + DingTalk webhook closure & credential redaction tests.
 *
 * Covers:
 *   1. notification.config.set/get redaction + safe read-modify-write round-trip preservation
 *   2. Fail-closed validation of DingTalk rules and rejected masked secrets without existing rule
 *   3. notification.deadletter.list redaction without breaking deadletter.requeue
 *   4. End-to-end worker → relay (simulating JSON-RPC code-only error transport) → gateway.webhook.send(target='dingtalk'):
 *      - ref dedup
 *      - hashed webhook idempotencyKey (zero token leak, distinct per robot)
 *      - HTTP 200 errcode 310000/300001 → permanent DLQ (no retry burn, even without err.httpStatus across relay)
 *      - HTTP 200 errcode 130101 → retry queue → succeeds on subsequent delivery
 */
const os = require('os');
const path = require('path');
const http = require('http');

process.env.LOG_DIR = path.join(os.tmpdir(), `solo-notification-dingtalk-${process.pid}`);
process.env.WEBHOOK_ALLOW_LOOPBACK = '1';

const notifConfig = require('../config');
const createMessage = require('../logic/message');
const createConfig = require('../logic/config');
const createWorker = require('../logic/worker');
const createDeadletter = require('../logic/deadletter');
const webhook = require('../../gateway/logic/webhook');

function makeFakeRedis() {
    const kv = new Map();
    const lists = new Map();
    const zsets = new Map();
    const getL = (k) => (lists.has(k) ? lists.get(k) : lists.set(k, []).get(k));
    const getZ = (k) => (zsets.has(k) ? zsets.get(k) : zsets.set(k, new Map()).get(k));
    const apply = {
        set: (k, v, opts) => {
            if (opts && opts.NX && kv.has(k)) return null;
            kv.set(k, v);
            return 'OK';
        },
        zAdd: (k, { score, value }) => { getZ(k).set(value, score); return 1; },
    };
    return {
        _kv: kv,
        _lists: lists,
        _zsets: zsets,
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async set(k, v, opts) { return apply.set(k, v, opts); },
        async rPush(k, v) { return getL(k).push(v); },
        async lLen(k) { return getL(k).length; },
        async lTrim(k, start, end) {
            const arr = getL(k);
            const s = start < 0 ? Math.max(0, arr.length + start) : start;
            const e = end < 0 ? arr.length + end : end;
            lists.set(k, arr.slice(s, e + 1));
            return 'OK';
        },
        async lRange(k, start, end) {
            const arr = getL(k);
            const e = end < 0 ? arr.length + end : end;
            return arr.slice(start, e + 1);
        },
        async lRem(k, count, value) {
            const arr = getL(k);
            let removed = 0;
            for (let i = 0; i < arr.length && (count === 0 || removed < count);) {
                if (arr[i] === value) { arr.splice(i, 1); removed++; } else i++;
            }
            return removed;
        },
        async zAdd(k, m) { return apply.zAdd(k, m); },
        async zRangeByScore(k, min, max) {
            return [...getZ(k).entries()]
                .filter(([, s]) => s >= min && s <= max)
                .sort((a, b) => a[1] - b[1])
                .map(([m]) => m);
        },
        async zRem(k, member) { return getZ(k).delete(member) ? 1 : 0; },
        multi() {
            const ops = [];
            const chain = {
                set(k, v, opts) { ops.push(['set', k, v, opts]); return chain; },
                zAdd(k, m) { ops.push(['zAdd', k, m]); return chain; },
                async exec() { return ops.map(([op, ...args]) => apply[op](...args)); },
            };
            return chain;
        },
    };
}

let server;
let port;
let responses = [];
let received = [];

beforeAll((done) => {
    server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            received.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
            const next = responses.shift() || { status: 200, body: { errcode: 0, errmsg: 'ok' } };
            res.statusCode = next.status;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(next.body));
        });
    });
    server.listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
});

afterAll((done) => { server.close(done); });

beforeEach(() => {
    responses = [];
    received = [];
});

describe('notification.config — DingTalk validation, redaction, and safe round-trip preservation', () => {
    test('redacts url token and secret on config.get, and restores both on read-modify-write config.set', async () => {
        const redis = makeFakeRedis();
        const cfg = createConfig(redis, notifConfig);

        const rawToken = 'dt_token_secret_abcde12345';
        const rawSecret = 'SEC_super_secret_key_98765';
        const fullUrl = `http://127.0.0.1:${port}/robot/send?access_token=${rawToken}`;

        await cfg.set({
            targetId: 'finance-ops',
            rules: [{
                type: 'tax.restricted',
                channel: 'webhook',
                params: {
                    target: 'dingtalk',
                    url: fullUrl,
                    secret: rawSecret,
                    atMobiles: ['13800138000'],
                },
            }],
        });

        // 1. config.get must NOT expose raw token or secret
        const got = await cfg.get({ targetId: 'finance-ops' });
        expect(JSON.stringify(got)).not.toContain(rawToken);
        expect(JSON.stringify(got)).not.toContain(rawSecret);
        expect(got.rules[0].params.url).toBe(`http://127.0.0.1:${port}/robot/send?access_token=dt_t***2345`);
        expect(got.rules[0].params.secret).toBe(createConfig.SECRET_MASK);
        expect(got.rules[0].params.hasSecret).toBe(true);

        // 2. Admin edits atMobiles on the redacted response and saves back via config.set
        const edited = JSON.parse(JSON.stringify(got.rules));
        edited[0].params.atMobiles = ['13800138000', '13900139000'];
        await cfg.set({ targetId: 'finance-ops', rules: edited });

        // 3. Stored Redis config retains original full url & secret, without persisting hasSecret
        const stored = JSON.parse(await redis.get(notifConfig.redis.configPrefix + 'finance-ops'));
        expect(stored.rules[0].params.url).toBe(fullUrl);
        expect(stored.rules[0].params.secret).toBe(rawSecret);
        expect(stored.rules[0].params.atMobiles).toEqual(['13800138000', '13900139000']);
        expect(stored.rules[0].params.hasSecret).toBeUndefined();
    });

    test('rejects masked secret or redacted token when no matching existing rule exists (fail-closed)', async () => {
        const redis = makeFakeRedis();
        const cfg = createConfig(redis, notifConfig);

        await expect(cfg.set({
            targetId: 'fresh-target',
            rules: [{
                type: 'tax.restricted',
                channel: 'webhook',
                params: {
                    target: 'dingtalk',
                    url: `http://127.0.0.1:${port}/robot/send?access_token=dt_real_1234567890`,
                    secret: createConfig.SECRET_MASK,
                },
            }],
        })).rejects.toMatchObject({ code: -32602 });

        await expect(cfg.set({
            targetId: 'fresh-target',
            rules: [{
                type: 'tax.restricted',
                channel: 'webhook',
                params: {
                    target: 'dingtalk',
                    url: `http://127.0.0.1:${port}/robot/send?access_token=dt_t***2345`,
                },
            }],
        })).rejects.toMatchObject({ code: -32602 });
    });

    test('rejects non-DingTalk host in production mode (WEBHOOK_ALLOW_LOOPBACK unset)', async () => {
        const prev = process.env.WEBHOOK_ALLOW_LOOPBACK;
        delete process.env.WEBHOOK_ALLOW_LOOPBACK;
        try {
            const redis = makeFakeRedis();
            const cfg = createConfig(redis, notifConfig);
            await expect(cfg.set({
                targetId: 'prod-target',
                rules: [{
                    type: 'tax.restricted',
                    channel: 'webhook',
                    params: {
                        target: 'dingtalk',
                        url: 'https://evil.example.com/robot/send?access_token=tok123456789',
                    },
                }],
            })).rejects.toMatchObject({ code: -32602 });

            // P1-3: non-443 port and trailing dot rejected
            for (const badUrl of [
                'https://oapi.dingtalk.com:8443/robot/send?access_token=tok123456789',
                'https://oapi.dingtalk.com./robot/send?access_token=tok123456789',
                'https://oapi.dingtalk.com/robot/send?access_token=tok1&access_token=tok2',
                ' https://oapi.dingtalk.com/robot/send?access_token=tok123456789',
            ]) {
                await expect(cfg.set({
                    targetId: 'prod-target',
                    rules: [{ type: 'tax.restricted', channel: 'webhook', params: { target: 'dingtalk', url: badUrl } }],
                })).rejects.toMatchObject({ code: -32602 });
            }
        } finally {
            process.env.WEBHOOK_ALLOW_LOOPBACK = prev;
        }
    });

    test('run-2 P1-5: disambiguates two colliding redacted URLs via urlFingerprint and rejects ambiguous write without fingerprint', async () => {
        const redis = makeFakeRedis();
        const cfg = createConfig(redis, notifConfig);

        const urlA = `http://127.0.0.1:${port}/robot/send?access_token=aaaa1111bbbb`;
        const urlB = `http://127.0.0.1:${port}/robot/send?access_token=aaaa2222bbbb`;
        await cfg.set({
            targetId: 'ops-multi',
            rules: [
                { type: 'alert', channel: 'webhook', params: { target: 'dingtalk', url: urlA, secret: 'SEC_BOT_A', atMobiles: ['13800000001'] } },
                { type: 'alert', channel: 'webhook', params: { target: 'dingtalk', url: urlB, secret: 'SEC_BOT_B', atMobiles: ['13800000002'] } },
            ],
        });

        const got = await cfg.get({ targetId: 'ops-multi' });
        expect(got.rules[0].params.url).toBe(got.rules[1].params.url); // both redact to aaaa***bbbb
        expect(got.rules[0].params.urlFingerprint).not.toBe(got.rules[1].params.urlFingerprint);

        // Deleting rule[0] and saving [rule[1]] preserves BOT_B (NOT silently swapped to BOT_A!)
        await cfg.set({ targetId: 'ops-multi', rules: [got.rules[1]] });
        const stored = JSON.parse(await redis.get(notifConfig.redis.configPrefix + 'ops-multi'));
        expect(stored.rules).toHaveLength(1);
        expect(stored.rules[0].params.url).toBe(urlB);
        expect(stored.rules[0].params.secret).toBe('SEC_BOT_B');
        expect(stored.rules[0].params.urlFingerprint).toBeUndefined();

        // Re-seed both colliding rules and attempt write WITHOUT urlFingerprint → fail-closed -32602
        await cfg.set({
            targetId: 'ops-multi',
            rules: [
                { type: 'alert', channel: 'webhook', params: { target: 'dingtalk', url: urlA, secret: 'SEC_BOT_A' } },
                { type: 'alert', channel: 'webhook', params: { target: 'dingtalk', url: urlB, secret: 'SEC_BOT_B' } },
            ],
        });
        const noFp = JSON.parse(JSON.stringify(got.rules[1]));
        delete noFp.params.urlFingerprint;
        await expect(cfg.set({ targetId: 'ops-multi', rules: [noFp] }))
            .rejects.toMatchObject({ code: -32602 });

        // Generic webhook with unmatched masked query token also rejected
        await expect(cfg.set({
            targetId: 'fresh-generic',
            rules: [{ type: 'alert', channel: 'webhook', params: { url: 'https://hook.example.com/cb?token=ab***cd' } }],
        })).rejects.toMatchObject({ code: -32602 });
    });

    test('WeCom and Feishu rules: config.get redacts key/path token + secret, round-trip config.set restores cleanly, and e2e worker classifies retry vs DLQ', async () => {
        const redis = makeFakeRedis();
        const cfg = createConfig(redis, notifConfig);
        const message = createMessage(redis, notifConfig);
        const deadletter = createDeadletter(redis, notifConfig);
        const capturedCalls = [];
        const relay = {
            async call(method, params) {
                capturedCalls.push({ method, params });
                try {
                    return await webhook.send(params);
                } catch (err) {
                    const relayErr = new Error(err.message);
                    relayErr.code = 'RPC_FAILED';
                    relayErr.rpcCode = typeof err.code === 'number' ? err.code : -32603;
                    throw relayErr;
                }
            },
        };
        const worker = createWorker(redis, notifConfig, { relay });

        const wcKey = 'wc_e2e_secret_key_12345678';
        const wcUrl = `http://127.0.0.1:${port}/cgi-bin/webhook/send?key=${wcKey}`;
        const fsTok = 'fs-e2e-hook-token-abcdef123456';
        const fsSec = 'FS_E2E_SIGN_SECRET_7890';
        const fsUrl = `http://127.0.0.1:${port}/open-apis/bot/v2/hook/${fsTok}`;

        await cfg.set({
            targetId: 'multi-chatops',
            rules: [
                { type: 'tax.restricted', channel: 'webhook', params: { target: 'wecom', url: wcUrl, atUserIds: ['u_wc'] } },
                { type: 'tax.restricted', channel: 'webhook', params: { target: 'feishu', url: fsUrl, secret: fsSec, atUserIds: ['ou_fs'] } },
            ],
        });

        // 1. config.get redacts WeCom key AND Feishu path token + secret
        const got = await cfg.get({ targetId: 'multi-chatops' });
        const gotStr = JSON.stringify(got);
        expect(gotStr).not.toContain(wcKey);
        expect(gotStr).not.toContain(fsTok);
        expect(gotStr).not.toContain(fsSec);
        expect(got.rules[0].params.url).toContain('key=wc_e***5678');
        expect(got.rules[1].params.url).toContain('/open-apis/bot/v2/hook/fs-e***3456');
        expect(got.rules[1].params.secret).toBe(createConfig.SECRET_MASK);

        // 2. Round-trip config.set preserves both full URLs and Feishu secret
        const edited = JSON.parse(JSON.stringify(got.rules));
        edited[1].params.atUserIds = ['ou_fs', 'ou_fs_2'];
        await cfg.set({ targetId: 'multi-chatops', rules: edited });
        const stored = JSON.parse(await redis.get(notifConfig.redis.configPrefix + 'multi-chatops'));
        expect(stored.rules[0].params.url).toBe(wcUrl);
        expect(stored.rules[1].params.url).toBe(fsUrl);
        expect(stored.rules[1].params.secret).toBe(fsSec);

        // 3. Rejects unmatched redacted Feishu path token, masked userinfo, masked isSensitiveKey param, invalid target, and orphan hasSecret=true
        for (const badRule of [
            { type: 'alert', channel: 'webhook', params: { target: 'feishu', url: `http://127.0.0.1:${port}/open-apis/bot/v2/hook/fs-e***3456` } },
            { type: 'alert', channel: 'webhook', params: { url: 'https://***@hook.example.com/cb' } },
            { type: 'alert', channel: 'webhook', params: { url: 'https://hook.example.com/cb?bot_token=LIVE***7890' } },
            { type: 'alert', channel: 'webhook', params: { target: 'Feishu', url: 'https://evil.example.com/hook' } },
            { type: 'alert', channel: 'webhook', params: { url: 'https://hook.example.com/new', hasSecret: true } },
        ]) {
            await expect(cfg.set({ targetId: 'fresh-invalid', rules: [badRule] }))
                .rejects.toMatchObject({ code: -32602 });
        }

        // Duplicate identical-bot rules under same (type, channel, target) survive config.get → config.set round-trip
        await cfg.set({
            targetId: 'dup-same-bot',
            rules: [
                { type: 'alert', channel: 'webhook', params: { target: 'feishu', url: fsUrl, secret: fsSec, atUserIds: ['ou_1'] } },
                { type: 'alert', channel: 'webhook', params: { target: 'feishu', url: fsUrl, secret: fsSec, atUserIds: ['ou_2'] } },
            ],
        });
        const dupGot = await cfg.get({ targetId: 'dup-same-bot' });
        await cfg.set({ targetId: 'dup-same-bot', rules: dupGot.rules });
        const dupStored = JSON.parse(await redis.get(notifConfig.redis.configPrefix + 'dup-same-bot'));
        expect(dupStored.rules).toHaveLength(2);
        expect(dupStored.rules[0].params.url).toBe(fsUrl);
        expect(dupStored.rules[1].params.secret).toBe(fsSec);

        // 4. Send fans out to both WeCom and Feishu: WeCom 45009 → retry; Feishu 19021 → permanent DLQ (redacted list, working requeue)
        const sent = await message.send({
            targetId: 'multi-chatops',
            type: 'tax.restricted',
            ref: 'multi-ref-1',
            payload: { title: '多群告警', text: '主体受限' },
        });
        expect(sent.queued).toBe(2);

        const wcTask = JSON.parse(redis._lists.get(notifConfig.redis.queuePending).shift());
        const fsTask = JSON.parse(redis._lists.get(notifConfig.redis.queuePending).shift());

        responses.push({ status: 200, body: { errcode: 45009, errmsg: 'freq limit' } });
        await worker.processOne(wcTask);
        expect(redis._zsets.get(notifConfig.redis.queueRetry)?.size).toBe(1);
        expect(redis._lists.get(notifConfig.redis.queueDead)?.length || 0).toBe(0);

        responses.push({ status: 200, body: { code: 19021, msg: 'sign match fail' } });
        await worker.processOne(fsTask);
        const dlq = await deadletter.list({});
        expect(dlq.total).toBe(1);
        expect(dlq.items[0].permanent).toBe(true);
        expect(JSON.stringify(dlq)).not.toContain(fsTok);
        expect(JSON.stringify(dlq)).not.toContain(fsSec);

        // Requeue Feishu task and deliver successfully
        await deadletter.requeue({ messageId: sent.id });
        const requeuedFs = JSON.parse(redis._lists.get(notifConfig.redis.queuePending).shift());
        responses.push({ status: 200, body: { code: 0, msg: 'success' } });
        await worker.processOne(requeuedFs);
        expect(redis._lists.get(notifConfig.redis.queueDead)?.length || 0).toBe(0);
    });
});

describe('notification end-to-end DingTalk delivery, retry/DLQ classification, and deadletter redaction', () => {
    /**
     * Simulates the real cross-service Relay transport (`library/relay.js` over Router):
     * gateway/index.js returns JSON-RPC error `{ code: err.code || -32603, message }` with HTTP 200,
     * so `relay.call` rejects with `{ code: 'RPC_FAILED', rpcCode }` and NO `err.httpStatus`!
     */
    function makeRelayToGateway(capturedCalls) {
        return {
            async call(method, params) {
                capturedCalls.push({ method, params });
                if (method !== 'gateway.webhook.send') throw new Error(`unexpected method ${method}`);
                try {
                    return await webhook.send(params);
                } catch (err) {
                    const relayErr = new Error(err.message);
                    relayErr.code = 'RPC_FAILED';
                    relayErr.rpcCode = typeof err.code === 'number' ? err.code : -32603;
                    throw relayErr;
                }
            },
        };
    }

    test('ref dedup, hashed idempotencyKey, 130101 retry → success, 310000 permanent DLQ + redacted list + working requeue', async () => {
        const redis = makeFakeRedis();
        const cfg = createConfig(redis, notifConfig);
        const message = createMessage(redis, notifConfig);
        const deadletter = createDeadletter(redis, notifConfig);
        const capturedCalls = [];
        const worker = createWorker(redis, notifConfig, { relay: makeRelayToGateway(capturedCalls) });

        const rawToken = 'dt_e2e_secret_token_abcdef123456';
        const rawSecret = 'SEC_e2e_signing_secret_xyz789';
        const url = `http://127.0.0.1:${port}/robot/send?access_token=${rawToken}`;

        await cfg.set({
            targetId: 'channel-domestic',
            rules: [{
                type: 'tax.restricted',
                channel: 'webhook',
                params: { target: 'dingtalk', url, secret: rawSecret, atMobiles: ['13800138000'] },
            }],
        });

        // 1. Send with ref + duplicate ref dedup
        const first = await message.send({
            targetId: 'channel-domestic',
            type: 'tax.restricted',
            ref: 'tax_block:companyA:2026-12-30',
            payload: { title: '主体受限', text: '### 风险纳税人限制开票' },
        });
        const dup = await message.send({
            targetId: 'channel-domestic',
            type: 'tax.restricted',
            ref: 'tax_block:companyA:2026-12-30',
            payload: { title: '主体受限', text: '### 风险纳税人限制开票' },
        });
        expect(first.status).toBe('stored');
        expect(first.queued).toBe(1);
        expect(dup.status).toBe('duplicate');
        expect(dup.queued).toBe(0);

        // 2. First attempt hits DingTalk 130101 rate limit → scheduled for retry (NOT DLQ)
        responses.push({ status: 200, body: { errcode: 130101, errmsg: 'too many requests' } });
        const pendingTask = JSON.parse(redis._lists.get(notifConfig.redis.queuePending).shift());
        await worker.processOne(pendingTask);

        expect(redis._zsets.get(notifConfig.redis.queueRetry)?.size).toBe(1);
        expect(redis._lists.get(notifConfig.redis.queueDead)?.length || 0).toBe(0);

        // Verify idempotencyKey never leaks rawToken
        expect(capturedCalls[0].params.idempotencyKey).toMatch(/^notification:[^:]+:webhook:wh:[0-9a-f]{16}$/);
        expect(capturedCalls[0].params.idempotencyKey).not.toContain(rawToken);

        // 3. Retry succeeds when DingTalk returns errcode 0
        responses.push({ status: 200, body: { errcode: 0, errmsg: 'ok' } });
        const [retryJson] = [...redis._zsets.get(notifConfig.redis.queueRetry).keys()];
        await worker.processOne(JSON.parse(retryJson));
        expect(received).toHaveLength(2);
        expect(received[1].body.msgtype).toBe('markdown');
        expect(received[1].body.at.atMobiles).toEqual(['13800138000']);
        expect(received[1].url).toContain('timestamp=');
        expect(received[1].url).toContain('sign=');

        // 4. Permanent error (errcode 310000 across Relay with rpcCode=-32003, no httpStatus) → straight to DLQ
        const msg2 = await message.send({
            targetId: 'channel-domestic',
            type: 'tax.restricted',
            ref: 'tax_block:companyB:2026-12-30',
            payload: { title: '主体B受限', text: '详情' },
        });
        responses.push({ status: 200, body: { errcode: 310000, errmsg: 'sign not match' } });
        const task2 = JSON.parse(redis._lists.get(notifConfig.redis.queuePending).shift());
        await worker.processOne(task2);

        const dlqView = await deadletter.list({});
        expect(dlqView.total).toBe(1);
        expect(dlqView.items[0].messageId).toBe(msg2.id);
        expect(dlqView.items[0].permanent).toBe(true);
        // Deadletter list must redact url token & secret
        expect(JSON.stringify(dlqView)).not.toContain(rawToken);
        expect(JSON.stringify(dlqView)).not.toContain(rawSecret);
        expect(dlqView.items[0].params.secret).toBe(createConfig.SECRET_MASK);
        expect(dlqView.items[0].params.hasSecret).toBe(true);

        // 5. Deadletter requeue must preserve real credentials so redelivery succeeds!
        const rq = await deadletter.requeue({ messageId: msg2.id });
        expect(rq).toEqual({ requeued: 1, exhausted: 0 });

        responses.push({ status: 200, body: { errcode: 0, errmsg: 'ok' } });
        const requeuedTask = JSON.parse(redis._lists.get(notifConfig.redis.queuePending).shift());
        expect(requeuedTask.params.url).toBe(url);
        expect(requeuedTask.params.secret).toBe(rawSecret);
        await worker.processOne(requeuedTask);
        expect(redis._lists.get(notifConfig.redis.queueDead)?.length || 0).toBe(0);
    });
});
