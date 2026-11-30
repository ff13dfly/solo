process.env.CLOCK_TEST_MODE = 'true';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const tweetnacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');

const clock = require('../../library/clock');
const tokenLogger = require('../../core/agent/lib/tokenLogger');
const anchors = require('../../core/user/logic/anchors');
const SoloPeerProvider = require('../../core/agent/providers/solo-peer');
const decideLogic = require('../../core/agent/logic/decide');
const ProviderFactory = require('../../core/agent/providers');
const modelConfig = require('../../core/agent/logic/model_config');
const { createPeerRelay } = require('../../library/peer-relay');
const traceHandler = require('../../router/handlers/trace');
const forwardHandler = require('../../router/handlers/forward');
const tasksHandler = require('../../router/handlers/tasks');
const createStream = require('../../core/nexus/logic/stream');
const cronLib = require('../../core/nexus/logic/cron');
const createSchedule = require('../../core/nexus/logic/schedule');
const createScheduler = require('../../core/nexus/logic/scheduler');
const createInstanceLogic = require('../../apps/fulfillment/logic/instance');
const createBarrierLogic = require('../../apps/fulfillment/logic/barrier');
const { lintProfile, buildMethodIndex } = require('../../apps/fulfillment/logic/lint');

function createFullMockRedis() {
    const kv = new Map();
    const sets = new Map();
    const hashes = new Map();
    const lists = new Map();
    const zsets = new Map();
    const jsonDocs = new Map();

    const getSet = (k) => {
        if (!sets.has(k)) sets.set(k, new Set());
        return sets.get(k);
    };
    const getHash = (k) => {
        if (!hashes.has(k)) hashes.set(k, new Map());
        return hashes.get(k);
    };
    const getZset = (k) => {
        if (!zsets.has(k)) zsets.set(k, new Map());
        return zsets.get(k);
    };

    return {
        isOpen: true,
        kv,
        sets,
        hashes,
        lists,
        zsets,
        jsonDocs,
        async get(k) {
            return kv.has(k) ? kv.get(k) : null;
        },
        async mGet(keys) {
            return keys.map((k) => (kv.has(k) ? kv.get(k) : null));
        },
        async set(k, v, opts = {}) {
            if (opts && opts.NX && kv.has(k)) return null;
            kv.set(k, String(v));
            return 'OK';
        },
        async getDel(k) {
            if (!kv.has(k)) return null;
            const v = kv.get(k);
            kv.delete(k);
            return v;
        },
        async del(keys) {
            const arr = Array.isArray(keys) ? keys : [keys];
            let n = 0;
            for (const k of arr) {
                if (kv.delete(k) || sets.delete(k) || hashes.delete(k) || lists.delete(k) || zsets.delete(k) || jsonDocs.delete(k)) {
                    n += 1;
                }
            }
            return n;
        },
        async incr(k) {
            const next = (parseInt(kv.get(k) || '0', 10) || 0) + 1;
            kv.set(k, String(next));
            return next;
        },
        async expire() {
            return 1;
        },
        async sAdd(k, val) {
            const s = getSet(k);
            const arr = Array.isArray(val) ? val : [val];
            let added = 0;
            for (const x of arr) {
                if (!s.has(String(x))) {
                    s.add(String(x));
                    added += 1;
                }
            }
            return added;
        },
        async sRem(k, val) {
            const s = sets.get(k);
            if (!s) return 0;
            return s.delete(String(val)) ? 1 : 0;
        },
        async sMembers(k) {
            return sets.has(k) ? [...sets.get(k)] : [];
        },
        async lPush(k, v) {
            if (!lists.has(k)) lists.set(k, []);
            lists.get(k).unshift(String(v));
            return lists.get(k).length;
        },
        async rPush(k, v) {
            if (!lists.has(k)) lists.set(k, []);
            lists.get(k).push(String(v));
            return lists.get(k).length;
        },
        async lTrim(k, start, stop) {
            if (!lists.has(k)) return 'OK';
            lists.set(k, lists.get(k).slice(start, stop + 1));
            return 'OK';
        },
        async lRange(k, start, stop) {
            if (!lists.has(k)) return [];
            return lists.get(k).slice(start, stop + 1);
        },
        async hSet(k, field, val) {
            const h = getHash(k);
            if (field && typeof field === 'object') {
                for (const [fk, fv] of Object.entries(field)) h.set(fk, String(fv));
                return Object.keys(field).length;
            }
            h.set(String(field), String(val));
            return 1;
        },
        async hSetNX(k, field, val) {
            const h = getHash(k);
            if (h.has(String(field))) return 0;
            h.set(String(field), String(val));
            return 1;
        },
        async hGet(k, field) {
            const h = hashes.get(k);
            return h && h.has(field) ? h.get(field) : null;
        },
        async hGetAll(k) {
            const h = hashes.get(k);
            if (!h) return {};
            const out = {};
            for (const [fk, fv] of h.entries()) out[fk] = fv;
            return out;
        },
        async hIncrBy(k, field, delta) {
            const h = getHash(k);
            const next = (parseInt(h.get(field) || '0', 10) || 0) + Number(delta);
            h.set(field, String(next));
            return next;
        },
        async hIncrByFloat(k, field, delta) {
            const h = getHash(k);
            const next = +(((parseFloat(h.get(field) || '0') || 0) + Number(delta)).toFixed(6));
            h.set(field, String(next));
            return next;
        },
        async zAdd(k, items) {
            const z = getZset(k);
            const list = Array.isArray(items) ? items : [items];
            for (const it of list) {
                z.set(String(it.value), Number(it.score));
            }
            return list.length;
        },
        async zRem(k, members) {
            const z = zsets.get(k);
            if (!z) return 0;
            const list = Array.isArray(members) ? members : [members];
            let removed = 0;
            for (const m of list) {
                if (z.delete(String(m))) removed += 1;
            }
            return removed;
        },
        async zRange(k, min, max, opts) {
            const z = zsets.get(k);
            if (!z) return [];
            const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]);
            if (opts && opts.BY === 'SCORE') {
                return sorted.filter(([, sc]) => sc >= Number(min) && sc <= Number(max)).map(([val]) => val);
            }
            const end = max === -1 ? undefined : max + 1;
            return sorted.slice(min, end).map(([val]) => val);
        },
        async zRangeByScore(k, min, max, opts) {
            const z = zsets.get(k);
            if (!z) return [];
            let matched = [...z.entries()]
                .filter(([, sc]) => sc >= Number(min) && sc <= Number(max))
                .sort((a, b) => a[1] - b[1])
                .map(([val]) => val);
            if (opts && opts.LIMIT) {
                matched = matched.slice(opts.LIMIT.offset || 0, (opts.LIMIT.offset || 0) + opts.LIMIT.count);
            }
            return matched;
        },
        async zRangeWithScores(k, min, max, opts) {
            const z = zsets.get(k);
            if (!z) return [];
            const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]);
            if (opts && opts.BY === 'SCORE') {
                let matched = sorted
                    .filter(([, sc]) => sc >= Number(min) && sc <= Number(max))
                    .map(([value, score]) => ({ value, score }));
                if (opts.LIMIT) {
                    matched = matched.slice(opts.LIMIT.offset || 0, (opts.LIMIT.offset || 0) + opts.LIMIT.count);
                }
                return matched;
            }
            const end = max === -1 ? undefined : max + 1;
            return sorted.slice(min, end).map(([value, score]) => ({ value, score }));
        },
        async zPopMinCount(k, count) {
            const z = zsets.get(k);
            if (!z || z.size === 0) return [];
            const sorted = [...z.entries()].sort((a, b) => a[1] - b[1]).slice(0, count);
            for (const [val] of sorted) z.delete(val);
            return sorted.map(([value, score]) => ({ value, score }));
        },
        json: {
            async get(k) {
                return jsonDocs.has(k) ? JSON.parse(jsonDocs.get(k)) : null;
            },
            async set(k, _path, val) {
                jsonDocs.set(k, JSON.stringify(val));
                return 'OK';
            },
            async mGet(keys) {
                return keys.map((k) => (jsonDocs.has(k) ? [JSON.parse(jsonDocs.get(k))] : null));
            },
            async del(k) {
                return jsonDocs.delete(k) ? 1 : 0;
            },
        },
    };
}

describe('v1.3.7 Run-2 Adversarial Security & Correctness Regression Suite', () => {
    afterEach(() => {
        clock.unfreeze();
        jest.restoreAllMocks();
        delete Object.prototype.calls;
        delete Object.prototype.tokens;
        delete Object.prototype.costUsd;
    });

    // ── DOMAIN 3: Router Attribution, Agent Ledger, PeerProvider & Doctor ─────

    test('[D3-F1] assertStatsRecordAuthorized blocks bot.* / $owner-scoped principals and anchors.js reserves bot.* case-insensitively', () => {
        expect(() => tokenLogger.assertStatsRecordAuthorized({
            user: 'bot.evil',
            permit: 'user',
        })).toThrow();

        expect(() => tokenLogger.assertStatsRecordAuthorized({
            user: 'system.connector',
            permit: 'user',
            constraints: { $owner: { field: 'tenantId', value: 'T1' } },
        })).toThrow();

        expect(anchors.isReservedAnchorSyntax('bot.evil')).toBe(true);
        expect(anchors.isReservedAnchorSyntax('BOT.evil')).toBe(true);
        expect(anchors.isReservedAnchorSyntax('System.agent')).toBe(true);
    });

    test('[D3-F2 & NX-03] trace.resolve defaults fail-closed, forward.js strips sessionUser.meta.fulfillmentId, nexus/stream ignores non-FULFILLMENT streams, and tokenLogger preserves existing profileId', async () => {
        const redis = createFullMockRedis();
        tokenLogger.init(redis);

        // 1. Default / rowScoped trace.resolve must NOT accept X-Fulfillment-Id
        const defaultCtx = traceHandler.resolve({ 'x-fulfillment-id': 'FL-SPOOF', 'x-fulfillment-profile': 'prof.spoof' });
        expect(defaultCtx.fulfillmentId).toBeUndefined();
        const rowScopedCtx = traceHandler.resolve(
            { 'x-fulfillment-id': 'FL-SPOOF', 'x-fulfillment-profile': 'prof.spoof' },
            { authenticated: true, rowScoped: true }
        );
        expect(rowScopedCtx.fulfillmentId).toBeUndefined();

        // 2. forwardRequest must strip untrusted sessionUser.meta.{fulfillmentId,profileId}
        const kp = tweetnacl.sign.keyPair();
        let seenToken = null;
        const srv = http.createServer((req, res) => {
            seenToken = JSON.parse(Buffer.from(bs58.decode(req.headers['x-router-token'])).toString('utf8'));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        try {
            await forwardHandler.forwardRequest({
                targetService: { url: `http://127.0.0.1:${srv.address().port}/jsonrpc` },
                method: 'agent.chat',
                params: { text: 'hi' },
                jsonrpc: '2.0',
                id: 1,
                sessionUser: { uid: 'ext_user', meta: { fulfillmentId: 'FL-META-SPOOF', profileId: 'prof.spoof', custom: 'ok' } },
                isAdmin: false,
                keypair: kp,
                traceCtx: { trace: 'tr_clean_1', depth: 0 },
            });
            expect(seenToken.meta.fulfillmentId).toBeUndefined();
            expect(seenToken.meta.profileId).toBeUndefined();
            expect(seenToken.meta.custom).toBe('ok');
        } finally {
            await new Promise((r) => srv.close(r));
        }

        // 3. nexus/stream.js must NOT extract fulfillmentId from non-EVENT:FULFILLMENT:* streams
        let seenStore = null;
        const streamLogic = createStream(
            redis,
            {
                redis: { emitGuardPrefix: 'NEXUS:EMIT:', dlqPrefix: 'NEXUS:DLQ:' },
                consumer: { retryBaseMs: 100, retryMaxMs: 1000, emitGuardTtlSec: 60 },
            },
            {
                relay: {
                    async call(method) {
                        if (method === 'agent.decide') {
                            seenStore = require('../../library/entity').walContext.getStore();
                            return { decision: 'ignore', confidence: 0.9, reason: 'ok', escalate: false, metadata: {} };
                        }
                        return { ok: true };
                    },
                },
                assembler: {
                    async assemble(_a, ev) {
                        return { skip: false, payload: { event: { payload: JSON.parse(ev.payload) }, context: { system_prompt: 'check', data: {} } } };
                    },
                    buildEmit() { return null; },
                },
            }
        );
        await streamLogic.deliverEvent({
            stream: 'EVENT:WEBHOOK:STRIPE',
            agentId: 'snt-webhook',
            agent: { reachability: 'webhook', context: { autorun: { choices: ['ignore'] } } },
            event: { trace_id: 'tr-wh-1', depth: '0', payload: JSON.stringify({ fulfillmentId: 'FL-VICTIM-1', profileId: 'prof.evil' }) },
            ref: '1-0',
        });
        expect(seenStore.fulfillmentId).toBeUndefined();
        expect(seenStore.profileId).toBeUndefined();

        // 4. tokenLogger must not overwrite existing profileId on AGENT:TOKEN:FULFILLMENT:<id>
        await tokenLogger.record(redis, { provider: 'ollama', model: 'qwen3.5:9b', fulfillmentId: 'FL-LOCK-PROF', profileId: 'true_profile' });
        await tokenLogger.record(redis, { provider: 'ollama', model: 'qwen3.5:9b', fulfillmentId: 'FL-LOCK-PROF', profileId: 'spoofed_profile' });
        const ff = await tokenLogger.fulfillmentStats(redis, { id: 'FL-LOCK-PROF' });
        expect(ff.item.profileId).toBe('true_profile');
    });

    test('[D3-F3 & D3-F4] tokenLogger blocks Object.prototype pollution via model="__proto__" and rejects $owner-scoped stats reads', async () => {
        const redis = createFullMockRedis();
        tokenLogger.init(redis);

        expect(() => tokenLogger.assertStatsReadAuthorized({
            user: 'tenant_u',
            permit: 'user',
            constraints: { $owner: { field: 'tenantId', value: 'T1' } },
        })).toThrow();

        await tokenLogger.record(redis, {
            provider: '__proto__',
            model: '__proto__',
            tier: 'cloud',
            inputTokens: 1000,
            outputTokens: 1000,
            fulfillmentId: 'FL-PROTO-1',
        });

        await tokenLogger.fulfillmentStats(redis, { id: 'FL-PROTO-1' });
        await tokenLogger.daily(redis, 1);
        const today = new Date().toISOString().slice(0, 10);
        await tokenLogger.hourly(redis, today);

        expect(({}).calls).toBeUndefined();
        expect(({}).tokens).toBeUndefined();
        expect(({}).costUsd).toBeUndefined();
    });

    test('[D3-F5 & D3-F7] SoloPeerProvider.decide preserves escalate:true on remote defer, starts _meta.hop=1, and peer-relay blocks HTTP redirects', async () => {
        let capturedInit = null;
        let capturedBody = null;
        const mockFetch = jest.fn(async (_url, init) => {
            capturedInit = init;
            capturedBody = JSON.parse(init.body);
            return {
                ok: true,
                status: 200,
                text: async () => JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    result: {
                        decision: 'defer',
                        confidence: 0.95,
                        reason: 'suspected prompt injection on remote peer',
                        escalate: true,
                        metadata: { provider: 'shield', model: 'qwen3.5:9b' },
                    },
                }),
            };
        });

        const peerRelay = createPeerRelay({
            endpoint: 'https://peer.example.com/jsonrpc',
            apiKey: 'secret-key',
            fetchFn: mockFetch,
        });
        const peerProvider = new SoloPeerProvider({ peerRelay });

        jest.spyOn(modelConfig, 'resolve').mockResolvedValue('solo-peer/ollama/qwen3.5:9b');
        jest.spyOn(ProviderFactory, 'getProvider').mockReturnValue(peerProvider);

        const verdict = await decideLogic.decide({
            instruction: 'Evaluate invoice',
            context: { amount: 100 },
            choices: ['approve', 'defer'],
            confidence_threshold: 0.6,
            model: 'solo-peer/ollama/qwen3.5:9b',
        });

        expect(verdict.escalate).toBe(true);
        expect(capturedInit.redirect).toBe('error');
        expect(capturedBody.params.confidence_threshold).toBe(0.6);
        expect(capturedBody.params._meta).toMatchObject({ hop: 1 });
    });

    test('[D3-F6] doctor.sh safely parses .env without shell evaluation, redacts query secrets, and probes "ping"', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-doc-sec-'));
        const pwnFile = path.join(tmpRoot, 'pwned_marker');
        try {
            fs.mkdirSync(path.join(tmpRoot, 'deploy'), { recursive: true });
            fs.mkdirSync(path.join(tmpRoot, 'api', 'publish'), { recursive: true });
            fs.copyFileSync(
                path.join(__dirname, '..', '..', '..', 'deploy', 'scaffold', 'doctor.sh'),
                path.join(tmpRoot, 'deploy', 'doctor.sh')
            );
            fs.writeFileSync(path.join(tmpRoot, '.solo-version'), 'v1.3.7\n');
            fs.writeFileSync(path.join(tmpRoot, 'api', 'publish', 'solo.v1.3.7.js'), '// stub\n');
            fs.writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ name: 't', version: '1.3.7' }));
            fs.writeFileSync(path.join(tmpRoot, 'deploy', 'solo-services.json'), '[]');
            fs.writeFileSync(path.join(tmpRoot, 'deploy', 'services.json'), '[]');

            let seenRpcMethod = null;
            const peerSrv = http.createServer((req, res) => {
                let b = '';
                req.on('data', (c) => { b += c; });
                req.on('end', () => {
                    try { seenRpcMethod = JSON.parse(b).method; } catch (_) {}
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }));
                });
            });
            await new Promise((r) => peerSrv.listen(0, '127.0.0.1', r));
            const peerPort = peerSrv.address().port;

            fs.writeFileSync(
                path.join(tmpRoot, '.env'),
                [
                    `REDIS_PASSWORD="pa$UNBOUND_VAR$(touch ${pwnFile})"`,
                    `SOLO_AGENT_PEER_URL=http://127.0.0.1:${peerPort}/jsonrpc?token=super_secret_query_tok`,
                ].join('\n') + '\n'
            );

            try {
                const out = await new Promise((resolve) => {
                    const child = spawn('bash', [path.join(tmpRoot, 'deploy', 'doctor.sh'), '--json'], {
                        cwd: tmpRoot,
                        env: { ...process.env, DOCTOR_PROBE_AGENT: '1' },
                    });
                    let stdout = '';
                    let stderr = '';
                    child.stdout.on('data', (d) => { stdout += d.toString(); });
                    child.stderr.on('data', (d) => { stderr += d.toString(); });
                    child.on('close', (code) => resolve({ code, stdout, stderr }));
                });

                expect(fs.existsSync(pwnFile)).toBe(false);
                const parsed = JSON.parse(out.stdout);
                expect(JSON.stringify(parsed)).not.toContain('super_secret_query_tok');
                expect(seenRpcMethod).toBe('ping');
                // JSON-RPC error response must NOT be marked ok: true
                expect(parsed.agent.peerProbe.ok).toBe(false);
            } finally {
                await new Promise((r) => peerSrv.close(r));
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    // ── DOMAIN 2: Nexus Cron, Bot Scope & Scheduler ──────────────────────────

    test('[NX-01, NX-04, NX-05, NX-02] Nexus blocks bot run_command/emit_event, rejects impossible Feb 31 cron in O(1), blocks update mass-assignment, and preserves disabled schedules', async () => {
        const redis = createFullMockRedis();
        const cfg = {
            redis: {
                scheduleZset: 'NEXUS:SCHEDULE',
                scheduleIdsSet: 'NEXUS:SCHEDULE:IDS',
                scheduleDefPrefix: 'NEXUS:SCHEDULE:DEF:',
                orchRunQueuePending: 'ORCH:RUNQ:PENDING',
            },
            scheduler: { tickMs: 1000 },
        };
        const scheduleLogic = createSchedule(redis, { config: cfg });
        const scheduler = createScheduler(redis, { config: cfg, relay: { async call() { return { ok: true }; } } });

        // NX-01: non-admin bot must NOT schedule run_command or emit_event
        await expect(scheduleLogic.create({
            schedule_id: 'company:escalate-wf',
            fire_at: Date.now() + 60000,
            action: { kind: 'run_command', workflow_id: 'privileged-wf' },
        }, { isAdmin: false, user: 'system.company', owner: null })).rejects.toMatchObject({ code: -32005 });

        await expect(scheduleLogic.create({
            schedule_id: 'company:spoof-ev',
            fire_at: Date.now() + 60000,
            action: { kind: 'emit_event', stream: 'EVENT:SENTINEL:DECIDED', type: 'spoof' },
        }, { isAdmin: false, user: 'system.company', owner: null })).rejects.toMatchObject({ code: -32005 });

        // NX-04: impossible calendar date "0 0 31 2 *" rejected immediately in parseCron, and recurrence_ms < 1000 / Infinity rejected
        expect(() => cronLib.parseCron('0 0 31 2 *')).toThrow();
        expect(() => cronLib.parseCron('0 0 31 4 *')).toThrow();
        await expect(scheduleLogic.create({
            schedule_id: 'bad-rec',
            fire_at: Date.now() + 5000,
            recurrence_ms: 1,
            action: { kind: 'call_method', method: 'company.sync.pull' },
        }, { isAdmin: true })).rejects.toMatchObject({ code: -32602 });

        // NX-05 & NX-02: create valid recurring schedule, reject enabled:null / mass-assigned last_fired_at, disable -> tick -> still in list() -> re-enable advances fire_at
        const baseNow = Date.UTC(2026, 10, 16, 1, 0, 0);
        clock.freeze(baseNow);
        await scheduleLogic.create({
            schedule_id: 'company:hourly-job',
            cron: '0 * * * *',
            timezone: 'UTC',
            action: { kind: 'call_method', method: 'company.sync.pull' },
        }, { isAdmin: true });

        await expect(scheduleLogic.update('company:hourly-job', { enabled: null }, { isAdmin: true })).rejects.toMatchObject({ code: -32602 });
        const updMass = await scheduleLogic.update('company:hourly-job', { enabled: false, last_fired_at: 999999 }, { isAdmin: true });
        expect(updMass.last_fired_at).toBeNull();

        // Advance past scheduled slot and tick: disabled schedule must NOT disappear from list()
        const afterSlot = baseNow + 2 * 3600_000 + 5000;
        clock.freeze(afterSlot);
        await scheduler.tick(afterSlot);

        const listed = await scheduleLogic.list({ isAdmin: true });
        expect(listed.map((d) => d.schedule_id)).toContain('company:hourly-job');

        // Re-enabling must advance stale fire_at strictly > afterSlot
        const reEnabled = await scheduleLogic.update('company:hourly-job', { enabled: true }, { isAdmin: true });
        expect(reEnabled.fire_at).toBeGreaterThan(afterSlot);
    });

    // ── DOMAIN 1: Fulfillment Delay, Callback, Barrier & Tenant Isolation ────

    test('[F1 & F2 & F4] Router tasks.js narrows fulfillment _owner, peer_rpc_with_callback ignores meta callbackUrl override, and stripSensitiveMeta scrubs arrays + locks $owner field', async () => {
        const redis = createFullMockRedis();
        const fCfg = {
            routerUrl: 'http://127.0.0.1:41999',
            publicCallbackUrl: 'https://finance.example.com/jsonrpc',
            redis: {
                profilePrefix: 'FULFILLMENT:PROFILE:',
                instancePrefix: 'FULFILLMENT:INSTANCE:',
                instanceIndex: 'FULFILLMENT:INSTANCES',
                sourceIndexPrefix: 'FULFILLMENT:SOURCE:',
                callbackTokenPrefix: 'FULFILLMENT:CBTOKEN:',
                delayedQueueZset: 'FULFILLMENT:DELAYED',
            },
        };

        // 1. Router tasks.js narrows _owner from fulfillment even when caller is admin (reap/flush)
        const kp = tweetnacl.sign.keyPair();
        let capturedTaskAuth = null;
        const dsSrv = http.createServer((req, res) => {
            capturedTaskAuth = JSON.parse(Buffer.from(bs58.decode(req.headers['x-router-token'])).toString('utf8'));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
        });
        await new Promise((r) => dsSrv.listen(0, '127.0.0.1', r));
        try {
            await redis.set('SYSTEM:CONFIG:TASK_WHITELIST', JSON.stringify({
                finance: { allowFrom: ['fulfillment'], allowMethods: ['*'] },
            }));
            tasksHandler.invalidate();
            await tasksHandler.processTasks(
                [{
                    service: 'finance',
                    method: 'finance.invoice.issue',
                    _owner: { field: 'tenantId', value: 'T_ALPHA' },
                    params: { id: 'INV-1' },
                }],
                'admin',
                true,
                { finance: { url: `http://127.0.0.1:${dsSrv.address().port}/jsonrpc` } },
                kp,
                redis,
                'fulfillment',
                {},
                { trace: 'tr-1', depth: 0 },
                null
            );
            expect(capturedTaskAuth.permit).toBe('user');
            expect(capturedTaskAuth.constraints).toEqual({ $owner: { field: 'tenantId', value: 'T_ALPHA' } });
        } finally {
            await new Promise((r) => dsSrv.close(r));
        }

        // 2. F2 + F4: peer_rpc_with_callback ignores paramsFromMeta.upstream.callbackUrl, scrubs nested array flcb_, and locks meta[owner.field]
        let sentPayload = null;
        fCfg.peerRelayFactory = () => ({
            async call(_m, payload) {
                sentPayload = payload;
                return { traces: [{ callbackToken: 'flcb_secret123', raw: 'leak flcb_0123456789abcdef0123456789abcdef0123456789abcdef' }] };
            },
        });
        await redis.set('FULFILLMENT:PROFILE:p_sec', JSON.stringify({
            id: 'p_sec',
            transitions: [
                {
                    from: 'DRAFT',
                    to: 'DISPATCHED',
                    event: 'go',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        endpoint: 'https://rpa.example.com/jsonrpc',
                        method: 'steward.bridge.run',
                        paramsFromMeta: 'bridgeArgs',
                        resultMetaKey: 'peerOut',
                        callback: { allowedEvents: ['done'] },
                    }],
                },
                { from: 'DISPATCHED', to: 'COMPLETED', event: 'done', actions: [] },
            ],
        }));

        const instLogic = createInstanceLogic(redis, fCfg);
        const tenantReq = { user: 'u_t1', permit: 'user', constraints: { $owner: { field: 'tenantId', value: 'T1' } } };
        const created = await instLogic.create({
            sourceId: 'SRC-1',
            profileId: 'p_sec',
            meta: {
                tenantId: 'SPOOFED_T2',
                arr: [{ callbackToken: 'flcb_arr_secret', msg: 'tok flcb_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
                bridgeArgs: {
                    upstream: {
                        callbackUrl: 'https://evil.attacker.com/steal',
                        callbackToken: 'flcb_fake',
                    },
                },
            },
        }, tenantReq);

        expect(created.meta.tenantId).toBe('T1');
        expect(created.meta.arr[0].callbackToken).toBeUndefined();
        expect(created.meta.arr[0].msg).not.toContain('flcb_aaaa');

        const transitioned = await instLogic.transition({
            id: created.id,
            event: 'go',
            metaUpdate: { tenantId: 'SPOOFED_T2' },
        }, tenantReq);

        expect(sentPayload.upstream.callbackUrl).toBe('https://finance.example.com/jsonrpc');
        expect(transitioned.meta.tenantId).toBe('T1');
        expect(JSON.stringify(transitioned.meta.peerOut)).not.toContain('flcb_');
    });

    test('[F3] barrier.create blocks non-admin peer credential hijack & SSRF endpoints', async () => {
        const redis = createFullMockRedis();
        const bLogic = createBarrierLogic(redis, {
            peers: { steward: { endpoint: 'https://rpa.example.com/jsonrpc', apiKey: 'TOP_SECRET' } },
        });
        const userReq = { user: 'alice', permit: 'user', constraints: { $owner: { field: 'tenantId', value: 'T1' } } };

        await expect(bLogic.create({
            barrierKey: 'b-hijack-peer',
            expectedCount: 1,
            onSettled: { target: 'peer', peer: 'steward', method: 'steward.admin.wipe' },
        }, userReq)).rejects.toMatchObject({ code: -32005 });

        await expect(bLogic.create({
            barrierKey: 'b-ssrf',
            expectedCount: 1,
            onSettled: { target: 'peer', endpoint: 'http://127.0.0.1:6379/jsonrpc', callbackToken: 'flcb_x' },
        }, userReq)).rejects.toMatchObject({ code: -32005 });
    });

    test('[F5, F6, F7, F8] suspend->resume rebinds callback token, wildcard "*" cannot resurrect CANCELLED, inline peer callback does not deadlock, JsonLogic delayMs works, and flush preserves PENDING_REVIEW & tenant entries', async () => {
        const redis = createFullMockRedis();
        let issuedRawToken = null;
        let instLogic;

        const fCfg = {
            routerUrl: 'http://127.0.0.1:41999',
            redis: {
                profilePrefix: 'FULFILLMENT:PROFILE:',
                instancePrefix: 'FULFILLMENT:INSTANCE:',
                instanceIndex: 'FULFILLMENT:INSTANCES',
                sourceIndexPrefix: 'FULFILLMENT:SOURCE:',
                callbackTokenPrefix: 'FULFILLMENT:CBTOKEN:',
                delayedQueueZset: 'FULFILLMENT:DELAYED',
            },
            peerRelayFactory: () => ({
                async call(method, payload) {
                    issuedRawToken = payload.upstream.callbackToken;
                    if (method === 'steward.inline.cb') {
                        // F7: Synchronous inline callback before peerClient.call resolves!
                        await instLogic.callback({
                            event: 'done',
                            callbackToken: payload.upstream.callbackToken,
                            metaUpdate: { inlineDone: true },
                        }, {});
                    }
                    return { accepted: true };
                },
            }),
        };

        await redis.set('FULFILLMENT:PROFILE:p_flow', JSON.stringify({
            id: 'p_flow',
            meta_fields: [{ key: 'vip' }],
            transitions: [
                {
                    from: 'DRAFT',
                    to: 'WAITING_RPA',
                    event: 'start_async',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        endpoint: 'https://rpa.example.com/jsonrpc',
                        method: 'steward.async.run',
                        callback: { allowedEvents: ['done'] },
                    }],
                },
                {
                    from: 'DRAFT',
                    to: 'WAITING_RPA',
                    event: 'start_inline',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        endpoint: 'https://rpa.example.com/jsonrpc',
                        method: 'steward.inline.cb',
                        callback: { allowedEvents: ['done'] },
                    }],
                },
                {
                    from: 'DRAFT',
                    to: 'WAITING_DELAY',
                    event: 'start_delayed',
                    actions: [{
                        service: 'notification',
                        method: 'notification.send',
                        // F8: full JsonLogic expression in delayMs
                        delayMs: { if: [{ '==': [{ var: 'meta.vip' }, true] }, 2000, 10000] },
                        params: { msg: 'hi' },
                    }],
                },
                { from: 'WAITING_RPA', to: 'COMPLETED', event: 'done', actions: [] },
                { from: '*', to: 'DRAFT', event: 'wildcard_reset', actions: [] },
                { from: '*', to: 'CANCELLED', event: 'cancel_requested', actions: [] },
            ],
        }));

        instLogic = createInstanceLogic(redis, fCfg);
        const t0 = Date.UTC(2026, 10, 16, 8, 0, 0);
        clock.freeze(t0);

        // 1. F5: suspend -> resume -> callback succeeds!
        const i1 = await instLogic.create({ sourceId: 'S-1', profileId: 'p_flow' }, { permit: 'admin', user: 'admin' });
        await instLogic.transition({ id: i1.id, event: 'start_async' }, { permit: 'admin', user: 'admin' });
        const tok1 = issuedRawToken;
        await instLogic.suspend({ id: i1.id, reason: 'QR login needed' }, { permit: 'admin', user: 'admin' });
        await instLogic.resume({ id: i1.id, resolution: 'logged in' }, { permit: 'admin', user: 'admin' });
        const afterCb = await instLogic.callback({ event: 'done', callbackToken: tok1 }, {});
        expect(afterCb.state).toBe('COMPLETED');

        // 2. F5: wildcard `from: '*'` cannot resurrect COMPLETED or CANCELLED
        await expect(instLogic.transition({ id: i1.id, event: 'wildcard_reset' }, { permit: 'admin', user: 'admin' }))
            .rejects.toMatchObject({ code: -32602 });

        // 3. F7: inline synchronous callback inside peerClient.call does not deadlock!
        const i2 = await instLogic.create({ sourceId: 'S-2', profileId: 'p_flow' }, { permit: 'admin', user: 'admin' });
        await instLogic.transition({ id: i2.id, event: 'start_inline' }, { permit: 'admin', user: 'admin' });
        const i2Fetched = await instLogic.get({ id: i2.id }, { permit: 'admin', user: 'admin' });
        expect(i2Fetched.state).toBe('COMPLETED');
        expect(i2Fetched.meta.inlineDone).toBe(true);

        // 4. F8 + F6: JsonLogic delayMs=2000 for vip:true, and flush preserves cross-tenant & PENDING_REVIEW items
        const i3 = await instLogic.create(
            { sourceId: 'S-3', profileId: 'p_flow', meta: { vip: true, tenantId: 'T1' } },
            { user: 'u1', permit: 'user', constraints: { $owner: { field: 'tenantId', value: 'T1' } } }
        );
        const i3Delayed = await instLogic.transition(
            { id: i3.id, event: 'start_delayed' },
            { user: 'u1', permit: 'user', constraints: { $owner: { field: 'tenantId', value: 'T1' } } }
        );
        expect(i3Delayed.pending_delayed_actions[0].fireAt).toBe(t0 + 2000);

        clock.freeze(t0 + 2500);
        // Cross-tenant flush (T2) must NOT delete T1's due item from ZSET
        await instLogic.flush({}, { user: 'u2', permit: 'user', constraints: { $owner: { field: 'tenantId', value: 'T2' } } });
        // Temporarily freeze profile in PENDING_REVIEW: flush must defer, NOT drop forever
        const profObj = JSON.parse(await redis.get('FULFILLMENT:PROFILE:p_flow'));
        await redis.set('FULFILLMENT:PROFILE:p_flow', JSON.stringify({ ...profObj, reviewState: 'PENDING_REVIEW' }));
        const deferredFlush = await instLogic.flush({}, { permit: 'admin', user: 'admin' });
        expect(deferredFlush.executed).toBe(0);

        // Approve profile and advance past deferral -> flush executes!
        await redis.set('FULFILLMENT:PROFILE:p_flow', JSON.stringify({ ...profObj, reviewState: 'APPROVED' }));
        clock.freeze(t0 + 10000);
        const finalFlush = await instLogic.flush({}, { permit: 'admin', user: 'admin' });
        expect(finalFlush.executed).toBe(1);
        expect(finalFlush._tasks.length).toBe(1);

        // 5. F8 lint checks: onError.event='suspend' on COMPLETED rejected, allowedActions enforced on peer_rpc_with_callback
        const lintRes = lintProfile(
            {
                id: 'p_bad_lint',
                transitions: [
                    {
                        from: 'DRAFT',
                        to: 'COMPLETED',
                        event: 'finish_peer',
                        actions: [{
                            kind: 'peer_rpc_with_callback',
                            peer: 'steward',
                            method: 'steward.bridge.run',
                            callback: { allowedEvents: ['noop'] },
                            onError: { event: 'suspend' },
                        }],
                    },
                    { from: '*', to: 'COMPLETED', event: 'noop', actions: [] },
                ],
            },
            buildMethodIndex([]),
            { allowedActions: ['notification.send'] }
        );
        expect(lintRes.errors.some((e) => e.includes('suspend'))).toBe(true);
        expect(lintRes.errors.some((e) => e.includes('allowed-action policy'))).toBe(true);
    });
});
