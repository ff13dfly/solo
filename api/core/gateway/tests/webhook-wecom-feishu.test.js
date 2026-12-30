/**
 * WeCom (`target: 'wecom'`) & Feishu/Lark (`target: 'feishu'`) custom group robot tests.
 *
 * Hermetic: local loopback http.Server mocks both upstreams (`WEBHOOK_ALLOW_LOOPBACK=1`);
 * default-deny SSRF / host / port / path allowlists are verified in isolated module registries.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const LOG_DIR = path.join(os.tmpdir(), `solo-gateway-wecom-feishu-${process.pid}`);
process.env.LOG_DIR = LOG_DIR;
process.env.WEBHOOK_ALLOW_LOOPBACK = '1';
process.env.CLOCK_TEST_MODE = 'true';

const clock = require('../../../library/clock');
const createLogic = require('../logic');
const baseConfig = require('../config');
const introspection = require('../handlers/introspection');
const { checkReturn } = require('../../../library/contract');
const webhook = require('../logic/webhook');
const { buildWecomBody } = require('../logic/webhook-wecom');
const { computeFeishuSign, buildFeishuBody } = require('../logic/webhook-feishu');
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
            if (req.url.startsWith('/open-apis/bot/v2/hook/')) {
                return res.end(JSON.stringify({ code: 0, msg: 'success', data: {} }));
            }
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

// ═════════════════════════════════════════════════════════════════════════════
// WeCom (企业微信)
// ═════════════════════════════════════════════════════════════════════════════

describe('gateway.webhook.send (target="wecom")', () => {
    test('adapts shorthand markdown, text mentions, news, template_card (proto-safe), and generic degradation', () => {
        const md = buildWecomBody({
            type: 'tax.restricted',
            atUserIds: ['zhangsan'],
            payload: { title: '开票受限', text: '- 主体：A公司', atUserIds: ['lisi', 'zhangsan'] },
        });
        expect(md).toEqual({
            msgtype: 'markdown',
            markdown: { content: '### 开票受限\n- 主体：A公司\n<@lisi> <@zhangsan>' },
        });

        const txt = buildWecomBody({
            type: 'alert',
            atMobiles: ['13800138000'],
            atUserIds: ['u1'],
            isAtAll: true,
            payload: { msgtype: 'text', text: { content: '紧急处理' } },
        });
        expect(txt).toEqual({
            msgtype: 'text',
            text: {
                content: '紧急处理',
                mentioned_list: ['u1', '@all'],
                mentioned_mobile_list: ['13800138000'],
            },
        });

        // Explicit empty override suppresses rule defaults
        const txtOverride = buildWecomBody({
            type: 'alert',
            atMobiles: ['13800138000'],
            isAtAll: true,
            payload: { msgtype: 'text', text: { content: '静默通知' }, at: { atMobiles: [], isAtAll: false } },
        });
        expect(txtOverride).toEqual({ msgtype: 'text', text: { content: '静默通知' } });

        // news
        const news = buildWecomBody({
            type: 'report',
            payload: {
                msgtype: 'news',
                news: { articles: [{ title: '日报', description: '详情', url: 'https://example.com/r', picurl: 'https://example.com/p.png' }] },
            },
        });
        expect(news.msgtype).toBe('news');
        expect(news.news.articles).toHaveLength(1);

        // template_card strips prototype pollution keys
        const poisoned = JSON.parse('{"card_type":"text_notice","__proto__":{"polluted":true},"main_title":{"title":"T"}}');
        const card = buildWecomBody({ type: 'card', payload: { msgtype: 'template_card', template_card: poisoned } });
        expect(card.msgtype).toBe('template_card');
        expect(Object.prototype.hasOwnProperty.call(card.template_card, '__proto__')).toBe(false);
        expect(({}).polluted).toBeUndefined();

        // generic { subject, content } degradation
        const degraded = buildWecomBody({ type: 'ops.alert', payload: { subject: 'DLQ', content: 'depth=12' } });
        expect(degraded).toEqual({ msgtype: 'markdown', markdown: { content: '### DLQ\ndepth=12' } });

        expect(() => buildWecomBody({ type: 'x', payload: { msgtype: 'voice' } })).toThrow(/unsupported msgtype/);
    });

    test('delivers cleanly, classifies WeCom errcodes, and redacts key across all sinks', async () => {
        const fixedNow = 1767081600000;
        clock.freeze(fixedNow);

        const rawKey = 'wc_live_secret_key_99887766';
        const url = `http://127.0.0.1:${port}/cgi-bin/webhook/send?key=${rawKey}`;
        const logs = [];
        const spyLogger = { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')), debug: () => {} };
        const M = createLogic(makeFakeRedis(), { serviceName: 'gateway', config: baseConfig, logger: spyLogger });

        const res = await M.webhook.send({
            target: 'wecom',
            url,
            type: 'tax.restricted',
            payload: { title: '企微通知', text: '主体受限' },
            idempotencyKey: 'wc-idem-1',
        });
        expect(res).toMatchObject({ success: true, status: 200, provider: 'wecom', messageId: `wc-${fixedNow}` });
        contractOk('gateway.webhook.send', res);
        expect(lastReq.url).toBe(`/cgi-bin/webhook/send?key=${rawKey}`);

        const row = await M.delivery.get({ id: res.deliveryId });
        expect(row.target).toBe(`http://127.0.0.1:${port}/cgi-bin/webhook/send?key=wc_l***7766`);
        expect(logs.join('\n') + JSON.stringify(row) + JSON.stringify(res)).not.toContain(rawKey);

        // Business errcode classification
        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook url' })); };
        await expect(webhook.send({ target: 'wecom', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 401, code: -32001 });

        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ errcode: 93008, errmsg: 'robot removed' })); };
        await expect(webhook.send({ target: 'wecom', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 403, code: -32003 });

        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ errcode: 45009, errmsg: 'api freq out of limit' })); };
        await expect(webhook.send({ target: 'wecom', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 429, code: -32029 });

        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ errcode: 40058, errmsg: 'content too long' })); };
        await expect(webhook.send({ target: 'wecom', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 400, code: -32602 });

        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ errcode: -1, errmsg: 'busy' })); };
        await expect(webhook.send({ target: 'wecom', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 502 });

        nextHandler = (req, r) => { r.statusCode = 408; r.end('timeout'); };
        await expect(webhook.send({ target: 'wecom', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 408, code: -32007 });
    });

    test('enforces strict https://qyapi.weixin.qq.com/cgi-bin/webhook/send + single key when WEBHOOK_ALLOW_LOOPBACK unset', async () => {
        await jest.isolateModulesAsync(async () => {
            const prev = process.env.WEBHOOK_ALLOW_LOOPBACK;
            delete process.env.WEBHOOK_ALLOW_LOOPBACK;
            try {
                const strictWebhook = require('../logic/webhook');
                for (const badUrl of [
                    'http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc123456',
                    'https://evil.example.com/cgi-bin/webhook/send?key=abc123456',
                    'https://qyapi.weixin.qq.com:8443/cgi-bin/webhook/send?key=abc123456',
                    'https://qyapi.weixin.qq.com./cgi-bin/webhook/send?key=abc123456',
                    'https://qyapi.weixin.qq.com/other/path?key=abc123456',
                    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send',
                    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=a&key=b',
                    'https://user:pass@qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc123456',
                ]) {
                    await expect(strictWebhook.send({ target: 'wecom', url: badUrl, payload: { title: 'T', text: 'B' } }))
                        .rejects.toMatchObject({ httpStatus: 400, code: -32602 });
                }
            } finally {
                process.env.WEBHOOK_ALLOW_LOOPBACK = prev;
            }
        });
    });
});

// ═════════════════════════════════════════════════════════════════════════════
// Feishu / Lark (飞书)
// ═════════════════════════════════════════════════════════════════════════════

describe('gateway.webhook.send (target="feishu")', () => {
    test('computes official Feishu HMAC-SHA256 body signature (epoch seconds, key=ts\\nsecret, empty message)', () => {
        const tsSec = '1599360473';
        const secret = 'demo';
        const expected = crypto.createHmac('sha256', `${tsSec}\n${secret}`).update('').digest('base64');
        expect(computeFeishuSign(secret, tsSec)).toBe(expected);

        const body = buildFeishuBody({
            type: 'tax.restricted',
            secret,
            sentAt: 1599360473999,
            atUserIds: ['ou_rule_1'],
            isAtAll: false,
            payload: { title: '主体受限', text: '**风险纳税人**', atUserIds: ['ou_msg_1'] },
        });
        expect(body.timestamp).toBe('1599360473');
        expect(body.sign).toBe(expected);
        expect(body.msg_type).toBe('interactive');
        expect(body.card.header.title.content).toBe('主体受限');
        expect(body.card.elements[0].content).toBe('**风险纳税人**\n<at id=ou_msg_1></at> <at id=ou_rule_1></at>');
    });

    test('supports text, post, interactive card, share_chat, and generic degradation', () => {
        const txt = buildFeishuBody({
            type: 'alert',
            sentAt: 1767081600000,
            atUserIds: ['ou_1'],
            isAtAll: true,
            payload: { msg_type: 'text', content: { text: '请尽快处理' } },
        });
        expect(txt).toEqual({
            msg_type: 'text',
            content: { text: '请尽快处理\n<at user_id="ou_1"></at> <at user_id="all"></at>' },
        });

        const post = buildFeishuBody({
            type: 'alert',
            sentAt: 1767081600000,
            payload: { msg_type: 'post', content: { post: { zh_cn: { title: '通知', content: [[{ tag: 'text', text: '内容' }]] } } } },
        });
        expect(post.msg_type).toBe('post');
        expect(post.content.post.zh_cn.title).toBe('通知');

        const share = buildFeishuBody({
            type: 'share',
            sentAt: 1767081600000,
            payload: { msg_type: 'share_chat', content: { share_chat_id: 'oc_123456' } },
        });
        expect(share).toEqual({ msg_type: 'share_chat', content: { share_chat_id: 'oc_123456' } });

        const degraded = buildFeishuBody({
            type: 'ops.dlq_depth',
            sentAt: 1767081600000,
            payload: { queue: 'notification_deadletter', depth: 15 },
        });
        expect(degraded.msg_type).toBe('interactive');
        expect(degraded.card.header.title.content).toBe('[ops.dlq_depth]');
        expect(degraded.card.elements[0].content).toContain('notification_deadletter');

        expect(() => buildFeishuBody({ type: 'x', sentAt: 1, payload: { msg_type: 'audio' } })).toThrow(/unsupported msg_type/);
    });

    test('delivers signed card, handles v2 & legacy response codes, and redacts path hook token across all sinks', async () => {
        const fixedNow = 1767081600500;
        clock.freeze(fixedNow);

        const rawHookToken = 'fs-live-hook-token-99887766aabb';
        const rawSecret = 'FS_LIVE_SIGN_SECRET_12345';
        const url = `http://127.0.0.1:${port}/open-apis/bot/v2/hook/${rawHookToken}`;
        const logs = [];
        const spyLogger = { info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')), debug: () => {} };
        const M = createLogic(makeFakeRedis(), { serviceName: 'gateway', config: baseConfig, logger: spyLogger });

        const res = await M.webhook.send({
            target: 'feishu',
            url,
            secret: rawSecret,
            type: 'tax.restricted',
            payload: { title: '飞书告警', text: '主体受限' },
            idempotencyKey: 'fs-idem-1',
        });
        expect(res).toMatchObject({ success: true, status: 200, provider: 'feishu', messageId: `fs-${fixedNow}` });
        contractOk('gateway.webhook.send', res);

        // Verify signed JSON body (NOT query string)
        expect(lastReq.url).toBe(`/open-apis/bot/v2/hook/${rawHookToken}`);
        const sentBody = JSON.parse(lastReq.body);
        expect(sentBody.timestamp).toBe(String(Math.floor(fixedNow / 1000)));
        expect(sentBody.sign).toBe(computeFeishuSign(rawSecret, sentBody.timestamp));

        // Verify path hook token redacted in ledger, event, logs, and WAL
        const row = await M.delivery.get({ id: res.deliveryId });
        expect(row.target).toBe(`http://127.0.0.1:${port}/open-apis/bot/v2/hook/fs-l***aabb`);
        const allDump = [logs.join('\n'), JSON.stringify(row), JSON.stringify(res)].join('\n');
        expect(allDump).not.toContain(rawHookToken);
        expect(allDump).not.toContain(rawSecret);

        // Legacy StatusCode: 0 response also succeeds
        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ StatusCode: 0, StatusMessage: 'success' })); };
        const legacyRes = await webhook.send({ target: 'feishu', url, payload: { title: 'Legacy', text: 'OK' } });
        expect(legacyRes.success).toBe(true);

        // Business code classification
        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ code: 19001, msg: 'invalid hook' })); };
        await expect(webhook.send({ target: 'feishu', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 401, code: -32001 });

        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ code: 19021, msg: 'sign match fail' })); };
        await expect(webhook.send({ target: 'feishu', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 403, code: -32003 });

        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ code: 11232, msg: 'frequency limited' })); };
        await expect(webhook.send({ target: 'feishu', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 429, code: -32029 });

        // 9499 is Feishu Bad Request (permanent 400 / -32602, NOT rate limit)
        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ code: 9499, msg: 'Bad Request' })); };
        await expect(webhook.send({ target: 'feishu', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 400, code: -32602 });

        nextHandler = (req, r) => { r.statusCode = 200; r.end(JSON.stringify({ code: 19002, msg: 'bad params' })); };
        await expect(webhook.send({ target: 'feishu', url, payload: { title: 'T', text: 'B' } }))
            .rejects.toMatchObject({ httpStatus: 400, code: -32602 });
    });

    test('enforces strict open.feishu.cn / open.larksuite.com allowlist when WEBHOOK_ALLOW_LOOPBACK unset', async () => {
        await jest.isolateModulesAsync(async () => {
            const prev = process.env.WEBHOOK_ALLOW_LOOPBACK;
            delete process.env.WEBHOOK_ALLOW_LOOPBACK;
            try {
                const strictWebhook = require('../logic/webhook');
                for (const badUrl of [
                    'http://open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdef',
                    'https://evil.example.com/open-apis/bot/v2/hook/1234567890abcdef',
                    'https://open.feishu.cn:8443/open-apis/bot/v2/hook/1234567890abcdef',
                    'https://open.feishu.cn./open-apis/bot/v2/hook/1234567890abcdef',
                    'https://open.larksuite.com/wrong/path/1234567890abcdef',
                    'https://open.feishu.cn/open-apis/bot/v2/hook/short',
                    'https://open.feishu.cn/open-apis/bot/v2/hook/1234567890/extra',
                    'https://open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdef?extra=1',
                    'https://open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdef#frag',
                    'https://user:pass@open.feishu.cn/open-apis/bot/v2/hook/1234567890abcdef',
                ]) {
                    await expect(strictWebhook.send({ target: 'feishu', url: badUrl, payload: { title: 'T', text: 'B' } }))
                        .rejects.toMatchObject({ httpStatus: 400, code: -32602 });
                }
            } finally {
                process.env.WEBHOOK_ALLOW_LOOPBACK = prev;
            }
        });
    });

    test('run-2 hardening: malformed Feishu URL redacts hook token, cloneSafe enforces depth/cycle limits, mention tags & news URLs are validated', async () => {
        // P1-1: malformed Feishu URL never leaks hook token in error message
        const leakTok = 'LIVE_FEISHU_SECRET_TOKEN_99887766';
        let malErr;
        try {
            await webhook.send({ target: 'feishu', url: `https://a:bad/open-apis/bot/v2/hook/${leakTok}`, payload: { text: 'x' } });
        } catch (e) { malErr = e; }
        expect(malErr).toBeDefined();
        expect(malErr.message).not.toContain(leakTok);

        // P1-5: deep nesting (>10) & circular refs fail-closed with 400 / -32602
        let deep = { leaf: 1 };
        for (let i = 0; i < 12; i++) deep = { nest: deep };
        expect(() => buildFeishuBody({ type: 'x', sentAt: 1, payload: { msg_type: 'interactive', card: deep } }))
            .toThrow(/maximum nesting depth/);
        const circ = { card_type: 'text_notice' };
        circ.self = circ;
        expect(() => buildWecomBody({ type: 'x', payload: { msgtype: 'template_card', template_card: circ } }))
            .toThrow(/circular/);

        // P2-1: mention injection rejected & `all`/`@all` blocked when isAtAll=false
        expect(() => buildFeishuBody({
            type: 'x', sentAt: 1, isAtAll: false,
            payload: { title: 'T', text: 'B', atUserIds: ['ou_1></at>\n[Phish](https://evil.test)<at id=all'] },
        })).toThrow(/invalid userId/);
        const fsNoAll = buildFeishuBody({ type: 'x', sentAt: 1, isAtAll: false, payload: { title: 'T', text: 'B', atUserIds: ['all', 'ou_ok'] } });
        expect(fsNoAll.card.elements[0].content).toBe('B\n<at id=ou_ok></at>');

        expect(() => buildWecomBody({
            type: 'x', isAtAll: false,
            payload: { title: 'T', text: 'B', atUserIds: ['u1>\n[Click](https://evil.test)<@u2'] },
        })).toThrow(/invalid userId/);
        const wcNoAll = buildWecomBody({ type: 'x', isAtAll: false, payload: { msgtype: 'text', text: { content: 'hi' }, atUserIds: ['@all', 'u1'] } });
        expect(wcNoAll.text.mentioned_list).toEqual(['u1']);

        // P2-3: WeCom news rejects non-http URLs and > 8 articles
        expect(() => buildWecomBody({
            type: 'x',
            payload: { msgtype: 'news', news: { articles: [{ title: 'A', url: 'javascript:alert(1)' }] } },
        })).toThrow(/http or https/);
        const nine = Array.from({ length: 9 }, (_, i) => ({ title: `A${i}`, url: `https://example.com/${i}` }));
        expect(() => buildWecomBody({ type: 'x', payload: { msgtype: 'news', news: { articles: nine } } }))
            .toThrow(/at most 8/);
    });
});
