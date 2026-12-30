/**
 * DingTalk custom group robot (`target: 'dingtalk'`) + webhook URL credential redaction tests.
 *
 * Hermetic: spins a local loopback http.Server as the mock DingTalk endpoint (`WEBHOOK_ALLOW_LOOPBACK=1`),
 * and tests default-deny SSRF/host allowlist in an isolated module registry without the escape hatch.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const LOG_DIR = path.join(os.tmpdir(), `solo-gateway-dingtalk-${process.pid}`);
process.env.LOG_DIR = LOG_DIR;
process.env.WEBHOOK_ALLOW_LOOPBACK = '1';
process.env.CLOCK_TEST_MODE = 'true';

const clock = require('../../../library/clock');
const createLogic = require('../logic');
const baseConfig = require('../config');
const introspection = require('../handlers/introspection');
const { checkReturn } = require('../../../library/contract');
const webhook = require('../logic/webhook');
const { computeDingtalkSign, buildSignedPath, buildDingtalkBody } = require('../logic/webhook-dingtalk');
const { makeFakeRedis } = require('./helpers/fake-redis');

const byName = Object.fromEntries(introspection.map((m) => [m.name, m]));
const contractOk = (n, result) => expect(checkReturn(byName[n], result)).toEqual([]);

let server;
let port;
let lastReq;
let nextHandler;

beforeAll((done) => {
    server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            lastReq = {
                method: req.method,
                url: req.url,
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            };
            if (nextHandler) {
                const fn = nextHandler;
                nextHandler = null;
                return fn(req, res, lastReq);
            }
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        });
    });
    server.listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
});

afterAll((done) => {
    server.close(() => {
        try { fs.rmSync(LOG_DIR, { recursive: true, force: true }); } catch (_) { /* best-effort */ }
        done();
    });
});

afterEach(() => {
    clock.reset();
    nextHandler = null;
});

describe('gateway.webhook.send (target="dingtalk") — protocol, signing, and payload adaptation', () => {
    test('computes HMAC-SHA256 Base64 URL-encoded signature matching official DingTalk test vector', () => {
        // Official DingTalk docs test vector:
        // timestamp = 1577262236757, secret = 'this is secret'
        const ts = 1577262236757;
        const secret = 'this is secret';
        const expected = encodeURIComponent(
            crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64')
        );
        expect(computeDingtalkSign(secret, ts)).toBe(expected);

        // Overwrites stale timestamp & sign params rather than duplicating them
        const signedPath = buildSignedPath(
            new URL('https://oapi.dingtalk.com/robot/send?access_token=abc123&timestamp=111&sign=OLD'),
            secret,
            ts
        );
        expect(signedPath).toBe(`/robot/send?access_token=abc123&timestamp=${ts}&sign=${expected}`);
    });

    test('sends signed markdown card with rule + message atMobiles/atUserIds deduplication', async () => {
        const fixedNow = 1767081600000;
        clock.freeze(fixedNow);

        const secret = 'SEC_dingtalk_test_secret_001';
        const token = 'dt_token_live_1234567890abcdef';
        const res = await webhook.send({
            target: 'dingtalk',
            url: `http://127.0.0.1:${port}/robot/send?access_token=${token}&timestamp=999&sign=stale`,
            secret,
            type: 'tax.restricted',
            atMobiles: ['13800138000', '13900139000'],
            atUserIds: ['u_rule_1'],
            payload: {
                title: '销方主体开票受限',
                text: '### 受限通知\n- 主体：某公司\n- 原因：风险纳税人',
                atMobiles: ['13900139000', '13700137000'],
                atUserIds: ['u_msg_1'],
            },
        });

        expect(res).toEqual({
            success: true,
            status: 200,
            provider: 'dingtalk',
            messageId: `dt-${fixedNow}`,
        });
        contractOk('gateway.webhook.send', res);

        const expectedSign = computeDingtalkSign(secret, fixedNow);
        expect(lastReq.url).toBe(`/robot/send?access_token=${token}&timestamp=${fixedNow}&sign=${expectedSign}`);
        expect(lastReq.headers['x-solo-signature']).toBeUndefined();

        const sentBody = JSON.parse(lastReq.body);
        expect(sentBody).toEqual({
            msgtype: 'markdown',
            markdown: {
                title: '销方主体开票受限',
                text: '### 受限通知\n- 主体：某公司\n- 原因：风险纳税人',
            },
            at: {
                isAtAll: false,
                atMobiles: ['13900139000', '13700137000', '13800138000'],
                atUserIds: ['u_msg_1', 'u_rule_1'],
            },
        });
    });

    test('supports explicit msgtype text, link, actionCard, generic degradation, and per-message at override', () => {
        // Explicit empty atMobiles + isAtAll:false overrides rule defaults
        const mdOverride = buildDingtalkBody({
            type: 'tax.recovered',
            atMobiles: ['13800138000'],
            isAtAll: true,
            payload: { title: '恢复', text: '已恢复', at: { atMobiles: [], isAtAll: false } },
        });
        expect(mdOverride.at).toBeUndefined();

        // msgtype = text
        const textBody = buildDingtalkBody({
            type: 'alert',
            atMobiles: ['13800138000'],
            payload: { msgtype: 'text', text: { content: 'hello world' } },
        });
        expect(textBody).toEqual({
            msgtype: 'text',
            text: { content: 'hello world' },
            at: { isAtAll: false, atMobiles: ['13800138000'] },
        });

        // msgtype = link
        const linkBody = buildDingtalkBody({
            type: 'alert',
            payload: {
                msgtype: 'link',
                link: { title: 'Report', text: 'See details', messageUrl: 'https://example.com/r', picUrl: 'https://example.com/p.png' },
            },
        });
        expect(linkBody).toEqual({
            msgtype: 'link',
            link: { title: 'Report', text: 'See details', messageUrl: 'https://example.com/r', picUrl: 'https://example.com/p.png' },
        });

        // msgtype = actionCard (singleTitle + singleURL)
        const cardBody = buildDingtalkBody({
            type: 'approval',
            payload: {
                msgtype: 'actionCard',
                actionCard: { title: '审批', text: '请审批', singleTitle: '去处理', singleURL: 'https://example.com/a' },
            },
        });
        expect(cardBody).toEqual({
            msgtype: 'actionCard',
            actionCard: { title: '审批', text: '请审批', singleTitle: '去处理', singleURL: 'https://example.com/a' },
        });

        // Generic notification degradation: { subject, content }
        const degradedSubject = buildDingtalkBody({
            type: 'ops.alert',
            payload: { subject: 'DLQ Alert', content: 'Queue depth exceeded threshold' },
        });
        expect(degradedSubject).toEqual({
            msgtype: 'markdown',
            markdown: { title: 'DLQ Alert', text: 'Queue depth exceeded threshold' },
        });

        // Generic arbitrary object degradation (e.g. ops.dlq_depth)
        const degradedJson = buildDingtalkBody({
            type: 'ops.dlq_depth',
            payload: { queue: 'notification_deadletter', depth: 12, threshold: 10 },
        });
        expect(degradedJson.msgtype).toBe('markdown');
        expect(degradedJson.markdown.title).toBe('[ops.dlq_depth]');
        expect(degradedJson.markdown.text).toContain('notification_deadletter');
        expect(degradedJson.markdown.text).toContain('"depth": 12');

        // Unsupported msgtype → 400 / -32602
        expect(() => buildDingtalkBody({ type: 'x', payload: { msgtype: 'feedCard' } }))
            .toThrow(/unsupported msgtype/);
    });

    test('classifies HTTP 200 DingTalk business errcodes onto httpStatus + JSON-RPC code', async () => {
        const baseUrl = `http://127.0.0.1:${port}/robot/send?access_token=tok_classify_123456`;

        // 310000: signature/keyword mismatch → permanent 403 / -32003
        nextHandler = (req, res) => { res.statusCode = 200; res.end(JSON.stringify({ errcode: 310000, errmsg: 'sign not match' })); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 403, code: -32003 });

        // 300001: invalid token → permanent 401 / -32001
        nextHandler = (req, res) => { res.statusCode = 200; res.end(JSON.stringify({ errcode: 300001, errmsg: 'token is not exist' })); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 401, code: -32001 });

        // 130101: rate limit (20/min) → retryable 429 / -32029
        nextHandler = (req, res) => { res.statusCode = 200; res.end(JSON.stringify({ errcode: 130101, errmsg: 'send too fast' })); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 429, code: -32029 });

        // -1: system busy → retryable 502 (no permanent RPC code)
        nextHandler = (req, res) => { res.statusCode = 200; res.end(JSON.stringify({ errcode: -1, errmsg: 'system busy' })); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 502 });

        // 400001: other client error → permanent 400 / -32602
        nextHandler = (req, res) => { res.statusCode = 200; res.end(JSON.stringify({ errcode: 400001, errmsg: 'msgtype missing' })); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 400, code: -32602 });

        // Invalid JSON → retryable 502
        nextHandler = (req, res) => { res.statusCode = 200; res.end('<html>not json</html>'); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 502 });

        // 408 timeout → retryable 408 / -32007 (NOT permanent -32602)
        nextHandler = (req, res) => { res.statusCode = 408; res.end('request timeout'); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 408, code: -32007 });

        // 302 redirect → refused without following (502)
        nextHandler = (req, res) => { res.statusCode = 302; res.setHeader('Location', 'http://169.254.169.254/latest'); res.end(); };
        await expect(webhook.send({ target: 'dingtalk', url: baseUrl, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 502 });
    });

    test('enforces strict https://oapi.dingtalk.com/robot/send + access_token allowlist when WEBHOOK_ALLOW_LOOPBACK is unset', async () => {
        await jest.isolateModulesAsync(async () => {
            const prev = process.env.WEBHOOK_ALLOW_LOOPBACK;
            delete process.env.WEBHOOK_ALLOW_LOOPBACK;
            try {
                const strictWebhook = require('../logic/webhook');
                const badUrls = [
                    'http://oapi.dingtalk.com/robot/send?access_token=abc123456',
                    'https://evil.example.com/robot/send?access_token=abc123456',
                    'https://oapi.dingtalk.com/other/path?access_token=abc123456',
                    'https://oapi.dingtalk.com/robot/send',
                    'https://oapi.dingtalk.com/robot/send?access_token=   ',
                    'https://oapi.dingtalk.com:8443/robot/send?access_token=abc123456',
                    'https://oapi.dingtalk.com./robot/send?access_token=abc123456',
                    'https://oapi.dingtalk.com/robot/send?access_token=a&access_token=b',
                    ' https://oapi.dingtalk.com/robot/send?access_token=abc123456',
                    'ht\ttps://oapi.dingtalk.com/robot/send?access_token=abc123456',
                    'https://user:pass@oapi.dingtalk.com/robot/send?access_token=abc123456',
                    `http://127.0.0.1:${port}/robot/send?access_token=abc123456`,
                    'https://169.254.169.254/robot/send?access_token=abc123456',
                    'https://10.0.0.1/robot/send?access_token=abc123456',
                ];
                for (const u of badUrls) {
                    await expect(strictWebhook.send({
                        target: 'dingtalk',
                        url: u,
                        payload: { title: 'T', text: 'B' },
                    })).rejects.toMatchObject({ httpStatus: 400, code: -32602 });
                }
            } finally {
                process.env.WEBHOOK_ALLOW_LOOPBACK = prev;
            }
        });
    });
});

describe('gateway.webhook.send — zero credential leakage across logs, delivery ledger, events, WAL, and idempotency', () => {
    test('redacts access_token and never leaks secret/sign in logs, ledger, events, WAL, or errors', async () => {
        const logs = [];
        const spyLogger = {
            info: (...a) => logs.push(a.join(' ')),
            warn: (...a) => logs.push(a.join(' ')),
            error: (...a) => logs.push(a.join(' ')),
            debug: () => {},
        };
        const redis = makeFakeRedis();
        const M = createLogic(redis, { serviceName: 'gateway', config: baseConfig, logger: spyLogger });

        const rawToken = 'dt_live_secret_token_99998888';
        const rawSecret = 'SEC_live_signing_secret_77776666';
        const url = `http://127.0.0.1:${port}/robot/send?access_token=${rawToken}`;

        const res = await M.webhook.send({
            target: 'dingtalk',
            url,
            secret: rawSecret,
            type: 'tax.restricted',
            payload: { title: 'Alert', text: 'Body' },
            idempotencyKey: 'idem-dt-1',
        });

        expect(res.success).toBe(true);
        expect(res.provider).toBe('dingtalk');
        const row = await M.delivery.get({ id: res.deliveryId });
        const list = await M.delivery.list({});

        // Verify redaction format in delivery ledger and event
        expect(row.target).toBe(`http://127.0.0.1:${port}/robot/send?access_token=dt_l***8888`);
        expect(list.items[0].target).toBe(row.target);
        expect(res._event[0].payload.target).toBe(row.target);

        // Scan logs, ledger JSON, events, and WAL files on disk
        const serializedArtifacts = [
            logs.join('\n'),
            JSON.stringify(row),
            JSON.stringify(list),
            JSON.stringify(res),
        ];
        // Collect WAL files written under LOG_DIR
        const walkFiles = (dir) => {
            if (!fs.existsSync(dir)) return [];
            let out = [];
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) out = out.concat(walkFiles(full));
                else out.push(fs.readFileSync(full, 'utf8'));
            }
            return out;
        };
        const allText = serializedArtifacts.concat(walkFiles(LOG_DIR)).join('\n');
        expect(allText).not.toContain(rawToken);
        expect(allText).not.toContain(rawSecret);

        // Failure path also must not leak credentials in error message or failed ledger row
        nextHandler = (req, res2) => { res2.statusCode = 200; res2.end(JSON.stringify({ errcode: 310000, errmsg: 'invalid sign' })); };
        let caughtErr;
        try {
            await M.webhook.send({
                target: 'dingtalk',
                url,
                secret: rawSecret,
                type: 'tax.restricted',
                payload: { title: 'Fail', text: 'Body' },
            });
        } catch (e) {
            caughtErr = e;
        }
        expect(caughtErr).toBeDefined();
        expect(caughtErr.message).not.toContain(rawToken);
        expect(caughtErr.message).not.toContain(rawSecret);
        const afterFailList = await M.delivery.list({});
        expect(JSON.stringify(afterFailList)).not.toContain(rawToken);
        expect(JSON.stringify(afterFailList)).not.toContain(rawSecret);
    });

    test('fans out the same business idempotencyKey to two distinct DingTalk robots without colliding on redacted target', async () => {
        const redis = makeFakeRedis();
        const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
        const M = createLogic(redis, { serviceName: 'gateway', config: baseConfig, logger: silent });

        // Both tokens are <= 8 chars so BOTH redact to access_token=*** — targetScope hash must still separate them!
        const r1 = await M.webhook.send({
            target: 'dingtalk',
            url: `http://127.0.0.1:${port}/robot/send?access_token=bot1tok`,
            payload: { title: 'Hi', text: 'Bot 1' },
            idempotencyKey: 'shared-biz-key',
        });
        const r2 = await M.webhook.send({
            target: 'dingtalk',
            url: `http://127.0.0.1:${port}/robot/send?access_token=bot2tok`,
            payload: { title: 'Hi', text: 'Bot 2' },
            idempotencyKey: 'shared-biz-key',
        });

        expect(r1.deduplicated).toBeUndefined();
        expect(r2.deduplicated).toBeUndefined();
        expect((await M.delivery.list({})).total).toBe(2);
    });

    test('run-2 hardening: rejects scheme-less malformed URL without leaking query token in error or ledger, and keeps cloud metadata blocked even under WEBHOOK_ALLOW_LOOPBACK=1', async () => {
        const redis = makeFakeRedis();
        const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
        const M = createLogic(redis, { serviceName: 'gateway', config: baseConfig, logger: silent });

        const leaked = 'LIVE_MALFORMED_TOKEN_4242';
        let err;
        try {
            await M.webhook.send({
                target: 'dingtalk',
                url: `oapi.dingtalk.com/robot/send?access_token=${leaked}`,
                payload: { title: 'X', text: 'Y' },
            });
        } catch (e) {
            err = e;
        }
        expect(err).toBeDefined();
        expect(err.message).not.toContain(leaked);
        expect(JSON.stringify(await M.delivery.list({}))).not.toContain(leaked);

        // Even with WEBHOOK_ALLOW_LOOPBACK=1 active, cloud metadata IP must remain blocked
        await expect(webhook.send({
            url: 'http://169.254.169.254/latest/meta-data/',
            payload: {},
        })).rejects.toThrow(/loopback/);
    });
});
