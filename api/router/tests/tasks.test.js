const axios = require('axios');
const tweetnacl = require('tweetnacl');
const { processTasks } = require('../handlers/tasks');
const config = require('../config');

jest.mock('axios');

class MockRedisClient {
    constructor() { this.store = []; this.isOpen = true; }
    async rPush(key, val) { this.store.push(val); }
    async get() { return null; }   // no Redis whitelist override → config defaults apply
}

describe('Tasks Handler', () => {

    let SERVICES;
    let mockRedis;
    const keypair = {
        publicKey: { toBase58: () => 'pk' },
        secretKey: new Uint8Array(64)
    };

    beforeEach(() => {
        mockRedis = new MockRedisClient();
        SERVICES = {
            'gateway': { url: 'http://gateway' },
            'notification': { url: 'http://notification' },
            'finance': { url: 'http://finance' }
        };
        jest.clearAllMocks();
        // Speed up retry backoff in tests (production default stays 200ms — see config.js).
        config.tasks.retryBaseMs = 1;
    });

    // Default whitelist (router/config.js): notification/gateway, allowFrom
    // ['fulfillment'] only — the wildcard and the stale authority/log entries are gone.

    test('executes a whitelisted task from an allowed source', async () => {
         const tasks = [
             { service: 'gateway', method: 'gateway.email.send', params: { to: 'a@b.c' } }
         ];

         axios.post.mockResolvedValueOnce({});

         await processTasks(tasks, 'user1', false, SERVICES, keypair, mockRedis, 'fulfillment');

         expect(axios.post).toHaveBeenCalledTimes(1);
         expect(axios.post).toHaveBeenCalledWith(
             'http://gateway',
             expect.objectContaining({ method: 'gateway.email.send' }),
             expect.any(Object)
         );
    });

    test('blocks a source not in allowFrom (wildcard removed)', async () => {
         const tasks = [
             { service: 'notification', method: 'notification.send', params: {} }
         ];

         // 'collection' is not an allowed _tasks producer for notification
         await processTasks(tasks, 'user1', false, SERVICES, keypair, mockRedis, 'collection');

         expect(axios.post).not.toHaveBeenCalled();
    });

    test('blocks services outside the whitelist entirely', async () => {
         const tasks = [
             { service: 'finance', method: 'pay', params: { amt: 100 } }
         ];

         await processTasks(tasks, 'user1', true, SERVICES, keypair, mockRedis, 'fulfillment');

         expect(axios.post).not.toHaveBeenCalled();
    });

    test('blocks methods not in allowMethods', async () => {
         const tasks = [
             { service: 'gateway', method: 'gateway.smtp.delete', params: { id: 'x' } }
         ];

         await processTasks(tasks, 'user1', false, SERVICES, keypair, mockRedis, 'fulfillment');

         expect(axios.post).not.toHaveBeenCalled();
    });

    // 2026-09-05 — docs/feedback/done/fulfillment-actions-have-no-business-egress.md §五.1.
    // A blocked task used to leave NOTHING behind: `_tasks` is stripped from the response
    // before the client sees it, processTasks is not awaited, and the whitelist is consulted
    // AFTER res.json() already returned 200. So "the state machine drove a business action"
    // failed silently on the first try, while a schema failure two lines below WAS persisted.
    describe('blocked tasks are persisted to ERROR:QUEUE:router (they used to vanish)', () => {
        const queued = () => mockRedis.store.map((v) => JSON.parse(v));

        test('target gate: a service outside the whitelist leaves a TASK_BLOCKED record', async () => {
            await processTasks([{ service: 'finance', method: 'pay', params: {} }],
                'user1', true, SERVICES, keypair, mockRedis, 'fulfillment');
            const rows = queued();
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                code: 'TASK_BLOCKED', gate: 'target',
                service: 'finance', targetService: 'finance', sourceService: 'fulfillment', method: 'pay'
            });
            expect(rows[0].error).toMatch(/setting\.task\.update/);   // says how to fix it
            expect(typeof rows[0].stamp).toBe('string');
        });

        test('source gate: a disallowed producer is recorded as gate=source', async () => {
            await processTasks([{ service: 'notification', method: 'notification.send', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'collection');
            expect(queued()[0]).toMatchObject({ code: 'TASK_BLOCKED', gate: 'source', sourceService: 'collection' });
        });

        test('method gate: an unlisted method is recorded as gate=method', async () => {
            await processTasks([{ service: 'gateway', method: 'gateway.smtp.delete', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment');
            expect(queued()[0]).toMatchObject({ code: 'TASK_BLOCKED', gate: 'method', method: 'gateway.smtp.delete' });
        });

        test('resolution gate: whitelisted but not deployed is recorded too', async () => {
            delete SERVICES.notification;   // whitelisted in config, absent from this deployment
            await processTasks([{ service: 'notification', method: 'notification.send', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment');
            expect(queued()[0]).toMatchObject({ code: 'TASK_BLOCKED', gate: 'resolution' });
        });

        test('a task that IS allowed still dispatches and records nothing', async () => {
            axios.post.mockResolvedValue({ data: { result: 'ok' } });
            await processTasks([{ service: 'notification', method: 'notification.send', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment');
            expect(axios.post).toHaveBeenCalled();
            expect(mockRedis.store).toHaveLength(0);
        });

        test('a closed Redis client cannot break dispatch (bookkeeping is best-effort)', async () => {
            mockRedis.isOpen = false;
            await expect(processTasks([{ service: 'finance', method: 'pay', params: {} }],
                'user1', true, SERVICES, keypair, mockRedis, 'fulfillment')).resolves.not.toThrow();
            expect(mockRedis.store).toHaveLength(0);
        });
    });

    test('carries the trace context into the signed task token meta', async () => {
         const bs58 = require('bs58').default || require('bs58');
         const tasks = [
             { service: 'notification', method: 'notification.send', params: {} }
         ];
         axios.post.mockResolvedValueOnce({});

         await processTasks(tasks, 'user1', false, SERVICES, keypair, mockRedis, 'fulfillment', null,
             { trace: 'chain-task', depth: 2 });

         const headers = axios.post.mock.calls[0][2].headers;
         const payload = JSON.parse(Buffer.from(bs58.decode(headers['X-Router-Token'])).toString('utf8'));
         expect(payload.meta.trace).toBe('chain-task');
         expect(payload.meta.depth).toBe(2);
         expect(payload.context).toBe('task');
    });

    test('logs execution errors to redis after exhausting retries', async () => {
         const tasks = [
             { service: 'notification', method: 'notification.send', params: {} }
         ];

         axios.post.mockRejectedValue(new Error('Connect failed'));

         await processTasks(tasks, 'user1', false, SERVICES, keypair, mockRedis, 'fulfillment');

         expect(axios.post).toHaveBeenCalledTimes(config.tasks.maxAttempts);
         expect(mockRedis.store.length).toBe(1);
         const log = JSON.parse(mockRedis.store[0]);
         expect(log.code).toBe('TASK_ERROR');
         expect(log.error).toBe('Connect failed');
         expect(log.attempts).toBe(config.tasks.maxAttempts);
    });

    test('retries a transient failure and succeeds without logging an error (P0, 2026-07-05)', async () => {
         const tasks = [
             { service: 'gateway', method: 'gateway.email.send', params: { to: 'a@b.c' } }
         ];

         axios.post
             .mockRejectedValueOnce(new Error('ECONNRESET'))
             .mockResolvedValueOnce({});

         await processTasks(tasks, 'user1', false, SERVICES, keypair, mockRedis, 'fulfillment');

         expect(axios.post).toHaveBeenCalledTimes(2);
         expect(mockRedis.store.length).toBe(0);
    });

    test('invalidate: bust 缓存 → 下次 processTasks 立即用新白名单(不等 60s TTL)', async () => {
        const { invalidate } = require('../handlers/tasks');
        const config = require('../config');
        let wl = {};   // 空白名单 = 全部 block
        const redis = {
            isOpen: true, store: [],
            async rPush(k, v) { this.store.push(v); },
            async get(k) { return k === config.redis.taskWhitelistKey ? JSON.stringify(wl) : null; },
        };
        const tasks = [{ service: 'gateway', method: 'gateway.email.send', params: { to: 'a@b.c' } }];
        axios.post.mockResolvedValue({});

        invalidate();   // 清掉前面用例遗留的模块级缓存
        await processTasks(tasks, 'u', false, SERVICES, keypair, redis, 'fulfillment');
        expect(axios.post).not.toHaveBeenCalled();   // 空白名单 → block（缓存了空白名单）

        wl = { gateway: { allowFrom: ['fulfillment'], allowMethods: ['gateway.email.send'] } };   // 底层放开
        await processTasks(tasks, 'u', false, SERVICES, keypair, redis, 'fulfillment');
        expect(axios.post).not.toHaveBeenCalled();   // TTL 内仍走缓存的空白名单 → 还是 block

        invalidate();
        await processTasks(tasks, 'u', false, SERVICES, keypair, redis, 'fulfillment');
        expect(axios.post).toHaveBeenCalledTimes(1); // bust 后重读 → 放行
        invalidate();                                // 收尾
    });

    test('should propagate caller constraints (e.g. $owner) into signed X-Router-Token payload', async () => {
        const bs58 = require('bs58').default || require('bs58');
        const tasks = [{ service: 'gateway', method: 'gateway.email.send', params: { to: 'a@b.c' } }];
        const constraints = { $owner: { field: 'createdBy', value: 'ext-user-1' } };
        axios.post.mockResolvedValue({ data: { result: 'ok' } });

        await processTasks(tasks, 'ext-user-1', false, SERVICES, keypair, mockRedis, 'fulfillment', null, null, constraints);

        expect(axios.post).toHaveBeenCalledTimes(1);
        const [, , opts] = axios.post.mock.calls[0];
        const decodedPayload = JSON.parse(Buffer.from(bs58.decode(opts.headers['X-Router-Token'])).toString('utf8'));
        expect(decodedPayload.constraints).toEqual(constraints);
    });

    describe('JSON-RPC error ack & configurable timeoutMs (2026-12-02 feedback)', () => {
        const queued = () => mockRedis.store.map((v) => JSON.parse(v));

        test('HTTP 200 with deterministic JSON-RPC error (-32003 / -32005 / -32602) does NOT retry and logs TASK_RPC_REJECTED', async () => {
            axios.post.mockResolvedValue({
                data: { jsonrpc: '2.0', error: { code: -32003, message: 'Forbidden: task context required' }, id: 'task-1' }
            });

            await processTasks(
                [{ service: 'notification', method: 'notification.send', params: {} }],
                'guest', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );

            expect(axios.post).toHaveBeenCalledTimes(1);
            const rows = queued();
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                code: 'TASK_RPC_REJECTED',
                rpcCode: -32003,
                service: 'notification',
                sourceService: 'fulfillment',
                targetService: 'notification',
                method: 'notification.send',
                error: 'Forbidden: task context required',
                attempts: 1,
            });

            mockRedis.store = [];
            axios.post.mockClear();
            axios.post.mockResolvedValue({
                data: { jsonrpc: '2.0', error: { code: -32005, message: 'Scope denied' }, id: 'task-2' }
            });
            await processTasks(
                [{ service: 'notification', method: 'notification.send', params: {} }],
                'guest', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );
            expect(axios.post).toHaveBeenCalledTimes(1);
            expect(queued()[0]).toMatchObject({ code: 'TASK_RPC_REJECTED', rpcCode: -32005, attempts: 1 });
        });

        test('HTTP 404 Axios rejection with deterministic JSON-RPC error (-32601) does NOT retry and logs TASK_RPC_REJECTED', async () => {
            const notFoundErr = new Error('Request failed with status code 404');
            notFoundErr.response = {
                status: 404,
                data: { jsonrpc: '2.0', error: { code: -32601, message: 'Method notification.send not found' } }
            };
            axios.post.mockRejectedValue(notFoundErr);

            await processTasks(
                [{ service: 'notification', method: 'notification.send', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );

            expect(axios.post).toHaveBeenCalledTimes(1);
            expect(queued()[0]).toMatchObject({
                code: 'TASK_RPC_REJECTED',
                rpcCode: -32601,
                method: 'notification.send',
                attempts: 1,
            });
        });

        test('HTTP 200 with transient JSON-RPC error (-32007 / -32603) retries and logs TASK_ERROR only if exhausted', async () => {
            axios.post
                .mockResolvedValueOnce({ data: { jsonrpc: '2.0', error: { code: -32007, message: 'Retry later' } } })
                .mockResolvedValueOnce({ data: { jsonrpc: '2.0', result: { ok: true } } });

            await processTasks(
                [{ service: 'gateway', method: 'gateway.email.send', params: { to: 'a@b.c' } }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );
            expect(axios.post).toHaveBeenCalledTimes(2);
            expect(mockRedis.store).toHaveLength(0);

            axios.post.mockClear();
            axios.post.mockResolvedValue({
                data: { jsonrpc: '2.0', error: { code: -32603, message: 'Temporary DB error' } }
            });
            await processTasks(
                [{ service: 'gateway', method: 'gateway.email.send', params: { to: 'a@b.c' } }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );
            expect(axios.post).toHaveBeenCalledTimes(config.tasks.maxAttempts);
            expect(queued()[0]).toMatchObject({
                code: 'TASK_ERROR',
                rpcCode: -32603,
                service: 'gateway',
                method: 'gateway.email.send',
                error: 'Temporary DB error',
                attempts: config.tasks.maxAttempts,
            });
        });

        test('resolves timeoutMs from task > CAPABILITY_MAP.taskTimeoutMs > config.tasks.timeoutMs with clamping', async () => {
            axios.post.mockResolvedValue({ data: { jsonrpc: '2.0', result: 'ok' } });

            // 1) Default 5000ms
            await processTasks(
                [{ service: 'notification', method: 'notification.send', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );
            expect(axios.post.mock.calls[0][2].timeout).toBe(5000);

            // 2) Capability map declaration (e.g. 30000ms)
            const capMap = {
                'notification.send': { params: [], taskTimeoutMs: 30000 }
            };
            await processTasks(
                [{ service: 'notification', method: 'notification.send', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment', capMap
            );
            expect(axios.post.mock.calls[1][2].timeout).toBe(30000);

            // 3) Per-task override wins over capability map, and clamps to [1000, maxTimeoutMs]
            await processTasks(
                [{ service: 'notification', method: 'notification.send', timeoutMs: 45000, params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment', capMap
            );
            expect(axios.post.mock.calls[2][2].timeout).toBe(45000);

            await processTasks(
                [{ service: 'notification', method: 'notification.send', timeoutMs: 9999999, params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment', capMap
            );
            expect(axios.post.mock.calls[3][2].timeout).toBe(config.tasks.maxTimeoutMs || 120000);

            await processTasks(
                [{ service: 'notification', method: 'notification.send', timeoutMs: 50, params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment', capMap
            );
            expect(axios.post.mock.calls[4][2].timeout).toBe(1000);
        });

        test('run-2 [A-1]: re-signs X-Router-Token with fresh iat on each retry attempt', async () => {
            const bs58 = require('bs58').default || require('bs58');
            let fakeNow = 1_700_000_000_000;
            const spyNow = jest.spyOn(Date, 'now').mockImplementation(() => {
                fakeNow += 120_000;
                return fakeNow;
            });
            try {
                axios.post
                    .mockRejectedValueOnce(new Error('timeout of 120000ms exceeded'))
                    .mockRejectedValueOnce(new Error('timeout of 120000ms exceeded'))
                    .mockResolvedValueOnce({ data: { jsonrpc: '2.0', result: 'ok' } });

                await processTasks(
                    [{ service: 'gateway', method: 'gateway.email.send', timeoutMs: 120000, params: { to: 'a@b.c' } }],
                    'user1', false, SERVICES, keypair, mockRedis, 'fulfillment'
                );

                expect(axios.post).toHaveBeenCalledTimes(3);
                const iats = axios.post.mock.calls.map((c) => {
                    const tok = c[2].headers['X-Router-Token'];
                    return JSON.parse(Buffer.from(bs58.decode(tok)).toString('utf8')).iat;
                });
                expect(iats[1]).toBeGreaterThan(iats[0]);
                expect(iats[2]).toBeGreaterThan(iats[1]);
            } finally {
                spyNow.mockRestore();
            }
        });

        test('run-2 [A-2/A-3/A-5]: blocks prototype service keys, redacts flcb_/Bearer secrets & circular errors, and guards non-array tasks', async () => {
            let trimmedArgs = null;
            mockRedis.lTrim = async (k, s, e) => { trimmedArgs = [k, s, e]; };

            // Prototype targetService ('constructor' / '__proto__') must hit target gate, not Object.prototype
            await processTasks(
                [{ service: 'constructor', method: 'toString', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );
            expect(axios.post).not.toHaveBeenCalled();
            expect(queued()[0]).toMatchObject({ code: 'TASK_BLOCKED', gate: 'target', targetService: 'constructor' });

            // Secret redaction in TASK_RPC_REJECTED + lTrim bound
            mockRedis.store = [];
            axios.post.mockResolvedValueOnce({
                data: {
                    jsonrpc: '2.0',
                    error: {
                        code: -32602,
                        message: 'Bad token flcb_1234567890abcdef12345678 and Bearer eyJhbGciOiJIUzI1NiJ9.secret and https://u:pass123@host.local/rpc',
                    },
                },
            });
            await processTasks(
                [{ service: 'notification', method: 'notification.send', params: {} }],
                'guest', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );
            const rec = queued()[0];
            expect(rec.code).toBe('TASK_RPC_REJECTED');
            expect(rec.error).not.toContain('flcb_1234567890abcdef12345678');
            expect(rec.error).not.toContain('eyJhbGciOiJIUzI1NiJ9.secret');
            expect(rec.error).not.toContain('pass123');
            expect(trimmedArgs).toEqual([`${config.redis.errorQueuePrefix}router`, -2000, -1]);

            // Circular error object inside catch(e) must not abort retries
            mockRedis.store = [];
            axios.post.mockClear();
            const circ = {};
            circ.self = circ;
            const weirdAxiosErr = new Error('Socket hang up');
            weirdAxiosErr.response = { status: 502, data: { error: circ } };
            axios.post
                .mockRejectedValueOnce(weirdAxiosErr)
                .mockResolvedValueOnce({ data: { jsonrpc: '2.0', result: 'ok' } });

            await processTasks(
                [{ service: 'notification', method: 'notification.send', params: {} }],
                'user1', false, SERVICES, keypair, mockRedis, 'fulfillment'
            );
            expect(axios.post).toHaveBeenCalledTimes(2);
            expect(mockRedis.store).toHaveLength(0);

            // Non-array tasks argument does not throw
            await expect(
                processTasks({ notAnArray: true }, 'user1', false, SERVICES, keypair, mockRedis, 'fulfillment')
            ).resolves.toBeUndefined();
        });
    });

});
