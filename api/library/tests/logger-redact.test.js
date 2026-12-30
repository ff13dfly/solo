/**
 * Hermetic test for logger.redactSensitive — the denylist masking applied to params before
 * they're pushed to ERROR:QUEUE, so credentials (passport deviceToken, login challenge/response,
 * passwords…) never leak into the error log. Pure function, no I/O.
 */
const { redactSensitive, redactUrl, redactUrlsInText } = require('../logger');

describe('logger.redactSensitive', () => {
    test('masks credential-named keys at the top level (including callbackToken)', () => {
        const out = redactSensitive({
            anchor: 'user@x.com', deviceId: 'dev-1',
            deviceToken: 'SECRET32', password: 'p', challenge: 'c', response: 'r', otp: '123456',
            callbackToken: 'flcb_secret123', callback_token: 'flcb_secret456',
        });
        expect(out.deviceToken).toBe('***');
        expect(out.password).toBe('***');
        expect(out.challenge).toBe('***');
        expect(out.response).toBe('***');
        expect(out.otp).toBe('***');
        expect(out.callbackToken).toBe('***');
        expect(out.callback_token).toBe('***');
        // non-sensitive preserved
        expect(out.anchor).toBe('user@x.com');
        expect(out.deviceId).toBe('dev-1');
    });

    test('is case-insensitive', () => {
        const out = redactSensitive({ DeviceToken: 'a', PASSWORD: 'b', Token: 'c' });
        expect(out).toEqual({ DeviceToken: '***', PASSWORD: '***', Token: '***' });
    });

    test('masks nested objects and arrays', () => {
        const out = redactSensitive({
            user: 'u-1',
            permit: { services: {}, token: 'nested-secret' },
            devices: [{ deviceId: 'd1', deviceToken: 'aa' }, { deviceId: 'd2', deviceToken: 'bb' }],
        });
        expect(out.user).toBe('u-1');
        expect(out.permit.token).toBe('***');
        expect(out.permit.services).toEqual({});
        expect(out.devices[0].deviceToken).toBe('***');
        expect(out.devices[0].deviceId).toBe('d1');
        expect(out.devices[1].deviceToken).toBe('***');
    });

    test('tolerates non-objects / null / undefined', () => {
        expect(redactSensitive(undefined)).toBeUndefined();
        expect(redactSensitive(null)).toBeNull();
        expect(redactSensitive('plain')).toBe('plain');
        expect(redactSensitive(42)).toBe(42);
    });

    test('does not mutate the input', () => {
        const input = { deviceToken: 'live' };
        const out = redactSensitive(input);
        expect(input.deviceToken).toBe('live');   // original untouched
        expect(out.deviceToken).toBe('***');
    });

    test('stops at depth bound (no runaway on deeply nested) and logger.error redacts console.error object args', () => {
        let deep = { token: 'x' };
        for (let i = 0; i < 10; i++) deep = { nest: deep };
        expect(() => redactSensitive(deep)).not.toThrow();

        const { createLogger } = require('../logger');
        const log = createLogger('sec-test');
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            log.error('RPC Error:', new Error('fail'), {
                request: { secret: 'ingk_live_secret', callbackToken: 'flcb_live_token', webhook_secret: 'wh_sec' },
            });
            const printed = JSON.stringify(spy.mock.calls[0]);
            expect(printed).not.toContain('ingk_live_secret');
            expect(printed).not.toContain('flcb_live_token');
            expect(printed).not.toContain('wh_sec');
        } finally {
            spy.mockRestore();
        }
    });

    test('redactUrl and redactSensitive mask sensitive URL query params and userinfo while keeping benign URLs verbatim', () => {
        const dtUrl = 'https://oapi.dingtalk.com/robot/send?access_token=abcdef1234567890&sign=SIG_LONG_VALUE_XYZ';
        expect(redactUrl(dtUrl)).toBe('https://oapi.dingtalk.com/robot/send?access_token=abcd***7890&sign=SIG_***_XYZ');
        expect(redactUrl('https://user:pass@hook.example.com/cb?token=short')).toBe('https://***@hook.example.com/cb?token=***');
        expect(redactUrl('http://127.0.0.1:8080/cb?env=test')).toBe('http://127.0.0.1:8080/cb?env=test');

        const safeObj = redactSensitive({ url: dtUrl, secret: 'SEC_abc', nested: [{ url: dtUrl }] });
        expect(JSON.stringify(safeObj)).not.toContain('abcdef1234567890');
        expect(JSON.stringify(safeObj)).not.toContain('SIG_LONG_VALUE_XYZ');
        expect(JSON.stringify(safeObj)).not.toContain('SEC_abc');

        const text = redactUrlsInText(`POST failed for ${dtUrl} (err)`);
        expect(text).not.toContain('abcdef1234567890');
        expect(text).toContain('access_token=abcd***7890');

        // Feishu / Lark path-embedded hook token redaction (including percent-encoded, double-slash, tab-split, hash)
        const fsTok = 'fs_secret_hook_token_8899';
        const fsUrl = `https://open.feishu.cn/open-apis/bot/v2/hook/${fsTok}`;
        expect(redactUrl(fsUrl)).toBe('https://open.feishu.cn/open-apis/bot/v2/hook/fs_s***8899');
        expect(redactUrlsInText(`Feishu failed: ${fsUrl}`)).not.toContain(fsTok);
        expect(JSON.stringify(redactSensitive({ url: fsUrl }))).not.toContain(fsTok);

        for (const evasive of [
            `https://open.feishu.cn/open-apis/bot/v2/%68ook/${fsTok}`,
            `https://open.feishu.cn/%6fpen-apis/bot/v2/hook/${fsTok}`,
            `https://open.feishu.cn/open-apis/bot/v2/hook%2F${fsTok}`,
            `https://open.feishu.cn/open-apis//bot/v2/hook/${fsTok}`,
            `open.feishu.cn/open-apis/bot/v2/hook/\t${fsTok}`,
            `https://example.com/cb#/open-apis/bot/v2/hook/${fsTok}`,
        ]) {
            expect(redactUrl(evasive)).not.toContain(fsTok);
        }
        expect(redactUrlsInText(`Err: https://open.feishu.cn/open-apis/bot/v2/hook/\t${fsTok}`)).not.toContain(fsTok);
        expect(redactUrlsInText('Err: https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=\tLIVE_WC_KEY_99887766')).not.toContain('LIVE_WC_KEY_99887766');
    });

    test('run-2 hardening: redacts whitespace/tab-prefixed URLs, truncated )/] tails, malformed @ userinfo, and Error/stack in logger.error', async () => {
        const tok = 'LIVE_SECRET_TOKEN_9999';
        // P1-1: leading space and embedded tab (WHATWG URL normalization mismatch)
        expect(redactUrl(` https://oapi.dingtalk.com/robot/send?access_token=${tok}`)).not.toContain(tok);
        expect(redactUrl(`ht\ttps://oapi.dingtalk.com/robot/send?access_token=${tok}`)).not.toContain(tok);
        expect(JSON.stringify(redactSensitive({
            url: ` https://oapi.dingtalk.com/robot/send?access_token=${tok}`,
            msg: `POST failed to https://oapi.dingtalk.com/robot/send?access_token=${tok}`,
        }))).not.toContain(tok);

        // P1-4: delimiter truncation bypass `)` / `\t` before access_token
        expect(redactUrlsInText(`Failed: https://oapi.dingtalk.com/robot/send?x=)&access_token=${tok}`)).not.toContain(tok);
        expect(redactUrlsInText(`Failed: https://oapi.dingtalk.com/robot/send?x=1&\taccess_token=${tok}`)).not.toContain(tok);

        // P2-3: malformed userinfo containing `@`
        const mal = redactUrl('https://user:p@ssword@oapi.dingtalk.com:badport/robot/send?access_token=LIVE_MAL_123456');
        expect(mal).not.toContain('ssword');
        expect(mal).not.toContain('LIVE_MAL_123456');

        // P1-2: logger.error scrubs Error.message, Error.stack, and string args in stderr & ERROR:QUEUE
        const { createLogger } = require('../logger');
        const log = createLogger('sec-url-test');
        const pushed = [];
        log.setRedis({ isOpen: true, rPush: async (k, v) => { pushed.push({ k, v }); } });
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const err = new Error(`Upstream failed at https://oapi.dingtalk.com/robot/send?access_token=${tok}`);
            log.error(`Failed calling https://oapi.dingtalk.com/robot/send?access_token=${tok}`, err, {
                request: { url: `https://oapi.dingtalk.com/robot/send?access_token=${tok}`, secret: 'SEC_RAW_999' },
            });
            const stderrDump = spy.mock.calls[0].map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : JSON.stringify(a))).join('\n');
            expect(stderrDump).not.toContain(tok);
            expect(stderrDump).not.toContain('SEC_RAW_999');
            expect(pushed).toHaveLength(1);
            expect(pushed[0].v).not.toContain(tok);
            expect(pushed[0].v).not.toContain('SEC_RAW_999');
        } finally {
            spy.mockRestore();
        }
    });
});
