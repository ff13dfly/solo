/**
 * v18-convergence.test.js — Hermetic unit, contract, governance, and frozen-clock tests
 * for Fulfillment Protocol v1.8.0 declarative convergence primitives:
 *   - Lint Rules 10–15 (`stateGuards`, `once`/`onceKey`, `prepare`+`transientKeys`,
 *     `concurrency` `activeKey`/`lane`, `assistPolicy`, `barrier_checkin`)
 *   - `execDigest` byte-for-byte backward compatibility & `stateGuards`/`concurrency`/`assistPolicy`
 *     re-review governance (`state_meta` excluded as UI-only)
 *   - `returns_schema` contract compliance for all v1.8 fields
 *   - Component A: `once` / `onceKey` + `override({ replayOnce })`
 *   - Component B: `stateGuards` (`terminal` & `nonRepeatable`)
 *   - Component C: `transition.prepare` (`_fulfillment` injection, timeout, `onError`, zero-persistence `transientKeys`)
 *   - Component D: `concurrency.activeKey` (`-32009 ACTIVE_KEY_CONFLICT`, read-time liveness) &
 *                  `concurrency.lane` (multi-hop continuation, `minIntervalMs`, `maxHoldMs`, `queueTimeoutMs`,
 *                  `stateTtls` grant-time offset, `releaseOnSuspendCodes`, `cascadeSuspendCodes` + auto-recovery)
 *   - Component E: `assistPolicy` (engine-managed tamper-proof counter, `maxAttempts`, manual reset,
 *                  `once`-blocked degradation to `hold`) & `kind: "barrier_checkin"` (`_ownerScope` bijection)
 */

const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.LOG_DIR = path.join(os.tmpdir(), `solo-fulfillment-v18-${process.pid}`);
process.env.CLOCK_TEST_MODE = 'true';

const createLogic = require('../logic');
const { lintProfile, buildMethodIndex } = require('../logic/lint');
const { execDigest } = require('../logic/profile');
const introspection = require('../handlers/introspection');
const config = require('../config');
const clock = require('../../../library/clock');
const { checkReturn } = require('../../../library/contract');

function makeFakeRedis() {
    const kv = new Map();
    const sets = new Map();
    const zsets = new Map();
    const counters = new Map();
    const getSet = (k) => (sets.has(k) ? sets.get(k) : sets.set(k, new Set()).get(k));
    const getZset = (k) => (zsets.has(k) ? zsets.get(k) : zsets.set(k, new Map()).get(k));
    const apply = {
        set: (k, v, opts) => { if (opts && opts.NX && kv.has(k)) return null; kv.set(k, String(v)); return 'OK'; },
        sAdd: (k, m) => { const s = getSet(k); const had = s.has(m); s.add(m); return had ? 0 : 1; },
        del: (k) => { const had = kv.delete(k); sets.delete(k); zsets.delete(k); return had ? 1 : 0; },
        sRem: (k, m) => { const s = sets.get(k); return s && s.delete(m) ? 1 : 0; },
        zAdd: (k, items) => {
            const z = getZset(k);
            const list = Array.isArray(items) ? items : [items];
            for (const entry of list) {
                if (entry && entry.value !== undefined) z.set(entry.value, Number(entry.score) || 0);
            }
            return list.length;
        },
        zRem: (k, members) => {
            const z = zsets.get(k);
            if (!z) return 0;
            const list = Array.isArray(members) ? members : [members];
            let removed = 0;
            for (const m of list) { if (z.delete(m)) removed += 1; }
            return removed;
        },
    };
    return {
        _kv: kv,
        _zsets: zsets,
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async getDel(k) {
            if (!kv.has(k)) return null;
            const v = kv.get(k);
            kv.delete(k);
            return v;
        },
        async set(k, v, opts) { return apply.set(k, v, opts); },
        async del(k) { return apply.del(k); },
        async expire() { return 1; },
        async mGet(keys) { return keys.map((k) => (kv.has(k) ? kv.get(k) : null)); },
        async sAdd(k, m) { return apply.sAdd(k, m); },
        async sMembers(k) { return sets.has(k) ? [...sets.get(k)] : []; },
        async sRem(k, m) { return apply.sRem(k, m); },
        async sIsMember(k, m) { return sets.has(k) && sets.get(k).has(m) ? 1 : 0; },
        async sCard(k) { return sets.has(k) ? sets.get(k).size : 0; },
        async incr(k) { const n = (counters.get(k) || 0) + 1; counters.set(k, n); return n; },
        async zAdd(k, items) { return apply.zAdd(k, items); },
        async zRem(k, members) { return apply.zRem(k, members); },
        async zRangeByScore(k, min, max, opts) {
            const z = zsets.get(k);
            if (!z) return [];
            const sorted = [...z.entries()]
                .filter(([, score]) => score >= min && score <= max)
                .sort((a, b) => a[1] - b[1])
                .map(([val]) => val);
            const count = opts?.LIMIT?.count ?? sorted.length;
            const offset = opts?.LIMIT?.offset ?? 0;
            return sorted.slice(offset, offset + count);
        },
        multi() {
            const ops = [];
            const chain = {
                set(k, v, opts) { ops.push(['set', k, v, opts]); return chain; },
                sAdd(k, m) { ops.push(['sAdd', k, m]); return chain; },
                del(k) { ops.push(['del', k]); return chain; },
                sRem(k, m) { ops.push(['sRem', k, m]); return chain; },
                zAdd(k, entry) { ops.push(['zAdd', k, entry]); return chain; },
                zRem(k, m) { ops.push(['zRem', k, m]); return chain; },
                async exec() { return ops.map(([op, ...args]) => apply[op](...args)); },
            };
            return chain;
        },
    };
}

const byMethodName = Object.fromEntries(introspection.map((m) => [m.name, m]));
const methodSchema = (n) => byMethodName[n];

const METHOD_INDEX = buildMethodIndex([
    introspection,
    [
        { name: 'notification.send', params: [], returns_schema: [{ name: 'ok', type: 'boolean', required: true }] },
        { name: 'company.invoice.prepare', params: [], returns_schema: [{ name: 'digest', type: 'string' }] },
        { name: 'collection.payment.record', params: [], returns_schema: [{ name: 'id', type: 'string' }] },
    ],
]);

const ADMIN_REQ = { user: 'uid-admin', permit: 'admin', constraints: null };
const USER_REQ = { user: 'uid-operator', permit: 'user', constraints: null };
const TENANT_A_REQ = { user: 'uid-shop-a', permit: 'user', constraints: { $owner: { field: 'storeId', value: 'SHOP_A' } } };
const TENANT_B_REQ = { user: 'uid-shop-b', permit: 'user', constraints: { $owner: { field: 'storeId', value: 'SHOP_B' } } };

const advanceClock = (ms) => clock.freeze(clock.now() + ms);

afterEach(() => {
    clock.reset();
});

// ═══════════════════════════════════════════════════════════════════════════════
// 1. LINT RULES 10–15
// ═══════════════════════════════════════════════════════════════════════════════

describe('v1.8 Lint Rules 10–15 (logic/lint.js)', () => {
    test('Rule 10 (stateGuards): validates state existence, allowed boolean keys, and state_meta.terminal drift warnings', () => {
        const broken = lintProfile({
            id: 'sg-bad',
            transitions: [{ event: 'go', from: 'DRAFT', to: 'FAILED' }],
            stateGuards: {
                GHOST_STATE: { terminal: true },
                FAILED: { terminal: 'yes', unknownFlag: true },
            },
        }, METHOD_INDEX);
        expect(broken.errors.join('\n')).toMatch(/GHOST_STATE/);
        expect(broken.errors.join('\n')).toMatch(/unknownFlag/);
        expect(broken.errors.join('\n')).toMatch(/must be a boolean/);

        const uiOnlyWarn = lintProfile({
            id: 'sg-warn',
            transitions: [{ event: 'go', from: 'DRAFT', to: 'FAILED' }],
            state_meta: { FAILED: { terminal: true } },
        }, METHOD_INDEX);
        expect(uiOnlyWarn.errors).toEqual([]);
        expect(uiOnlyWarn.warnings.join('\n')).toMatch(/state_meta\['FAILED'\]\.terminal is true without stateGuards/);
    });

    test('Rule 11 (once / onceKey): enforces onceKey regex and warns when once:true is used on type:task', () => {
        const badOnce = lintProfile({
            id: 'once-bad',
            transitions: [{
                event: 'go', from: 'DRAFT', to: 'DONE',
                actions: [{ type: 'task', method: 'notification.send', once: 'yes', onceKey: 'BAD-UPPER' }],
            }],
        }, METHOD_INDEX);
        expect(badOnce.errors.join('\n')).toMatch(/once must be a boolean/);
        expect(badOnce.errors.join('\n')).toMatch(/onceKey 'BAD-UPPER' must match/);

        const warnTaskOnce = lintProfile({
            id: 'once-warn',
            transitions: [{
                event: 'go', from: 'DRAFT', to: 'DONE',
                actions: [{ type: 'task', method: 'notification.send', once: true, onceKey: 'notify_once' }],
            }],
        }, METHOD_INDEX);
        expect(warnTaskOnce.errors).toEqual([]);
        expect(warnTaskOnce.warnings.join('\n')).toMatch(/at-most-once dispatch/);
    });

    test('Rule 12 (prepare): checks method registration, allowedActions, timeoutMs<=8000, transientKeys conflicts, delay ban, and stateTtls requirement', () => {
        const badPrep = lintProfile({
            id: 'prep-bad',
            transitions: [
                {
                    event: 'pack', from: 'DRAFT', to: 'SUBMITTING',
                    prepare: {
                        service: 'company',
                        method: 'company.invoice.prepare',
                        timeoutMs: 9500,
                        transientKeys: ['pendingDispatch'],
                        onError: { event: 'nonexistent_err_ev' },
                    },
                    evidence: { requiredFields: ['pendingDispatch.cipher'] },
                    actions: [{
                        type: 'task',
                        method: 'notification.send',
                        delayMs: 5000,
                        params: { payload: { var: 'instance.meta.pendingDispatch' } },
                    }],
                },
            ],
        }, METHOD_INDEX, { allowedActions: ['notification.send'] });

        const joined = badPrep.errors.join('\n');
        expect(joined).toMatch(/not in the allowed-action policy/);
        expect(joined).toMatch(/timeoutMs must be a positive number <= 8000/);
        expect(joined).toMatch(/conflicts with evidence\.requiredFields/);
        expect(joined).toMatch(/consumes transient key\(s\) \[pendingDispatch\] and must not declare delayMs/);
        expect(joined).toMatch(/target state 'SUBMITTING' must configure stateTtls/);
        expect(joined).toMatch(/onError\.event 'nonexistent_err_ev' is not defined from source state 'DRAFT'/);

        const cleanPrep = lintProfile({
            id: 'prep-clean',
            stateTtls: { SUBMITTING: { ttlMs: 60000, event: 'timeout' } },
            transitions: [
                {
                    event: 'pack', from: 'DRAFT', to: 'SUBMITTING',
                    prepare: {
                        service: 'company',
                        method: 'company.invoice.prepare',
                        timeoutMs: 5000,
                        transientKeys: ['pendingDispatch'],
                        onError: { event: 'suspend', reasonCode: 'PREPARE_FAILED', metaKey: 'prepErr' },
                    },
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        paramsFromMeta: 'pendingDispatch',
                        once: true,
                        onceKey: 'tax_submit',
                        callback: { allowedEvents: ['done'] },
                    }],
                },
                { event: 'done', from: 'SUBMITTING', to: 'COMPLETED' },
                { event: 'timeout', from: 'SUBMITTING', to: 'CANCELLED' },
            ],
        }, METHOD_INDEX, { allowedActions: ['company.invoice.prepare', 'steward.bridge.dispatch'] });
        expect(cleanPrep.errors).toEqual([]);
    });

    test('Rule 13 (concurrency) & Rule 14 (assistPolicy) & Rule 15 (barrier_checkin)', () => {
        const bad = lintProfile({
            id: 'conc-assist-bad',
            stateGuards: { FAILED: { terminal: true }, STEP_ONCE: { nonRepeatable: true } },
            transitions: [
                {
                    event: 'start', from: 'DRAFT', to: 'STEP_ONCE',
                    actions: [{ kind: 'barrier_checkin', barrierKey: '', outcome: 'UNKNOWN_OUTCOME', delayMs: 1000 }],
                },
                { event: 'fail', from: 'STEP_ONCE', to: 'FAILED' },
                { event: 'retry_step', from: 'STEP_ONCE', to: 'STEP_ONCE' },
            ],
            concurrency: {
                lane: {
                    namespace: 'Invalid-Upper',
                    scope: 'node-1',
                    acquireOnStates: ['FAILED', 'UNREACHABLE_X'],
                    maxConcurrent: 99,
                    onQueueTimeout: { event: 'missing_qt_ev' },
                },
            },
            assistPolicy: {
                maxAutoResumes: 9,
                rules: [
                    { whenReasonCodeIn: ['COOLDOWN'], disposition: 'auto_resume', delayMs: 200, resumeEvent: 'retry_step' },
                ],
            },
        }, METHOD_INDEX);

        const joined = bad.errors.join('\n');
        expect(joined).toMatch(/barrier_checkin action requires a non-empty string or JsonLogic 'barrierKey'/);
        expect(joined).toMatch(/outcome must be one of: DONE, FAILED, SKIPPED/);
        expect(joined).toMatch(/must not declare delayMs/);
        expect(joined).toMatch(/lane\.namespace 'Invalid-Upper' must match/);
        expect(joined).toMatch(/acquireOnStates state 'FAILED' cannot be a terminal state/);
        expect(joined).toMatch(/acquireOnStates state 'UNREACHABLE_X' is not reachable from DRAFT/);
        expect(joined).toMatch(/maxConcurrent must be an integer in \[1, 32\]/);
        expect(joined).toMatch(/assistPolicy\.maxAutoResumes must be an integer in \[1, 5\]/);
        expect(joined).toMatch(/delayMs must be a number in \[1000, 86400000\]/);
        // STEP_ONCE is nonRepeatable, so retry_step is NOT defined from any eligible state!
        expect(joined).toMatch(/resumeEvent 'retry_step' is not defined from any state eligible for auto-resume/);
    });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. GOVERNANCE & EXEC_DIGEST BACKWARD COMPATIBILITY
// ═══════════════════════════════════════════════════════════════════════════════

describe('v1.8 Profile execDigest compatibility & re-review governance', () => {
    test('legacy profile without v1.8 blocks hashes byte-for-byte identically before and after upgrade', async () => {
        const legacyProfile = {
            id: 'legacy-approved',
            name: 'Legacy Approved',
            transitions: [{ event: 'start', from: 'DRAFT', to: 'COMPLETED' }],
            meta_fields: [{ key: 'amount', type: 'number' }],
        };
        // Exact pre-v1.8 canonical formula: {"meta_fields":[...],"transitions":[...]}
        const expectedCanonical = '{"meta_fields":[{"key":"amount","type":"number"}],"transitions":[{"event":"start","from":"DRAFT","to":"COMPLETED"}]}';
        const preUpgradeSha = crypto.createHash('sha256').update(expectedCanonical).digest('hex');
        expect(execDigest(legacyProfile)).toBe(preUpgradeSha);
        // Adding UI-only state_meta does NOT change execDigest
        expect(execDigest({ ...legacyProfile, state_meta: { DRAFT: { group: 'INIT', terminal: false } } })).toBe(preUpgradeSha);
        // Adding stateGuards DOES change execDigest
        expect(execDigest({ ...legacyProfile, stateGuards: { COMPLETED: { terminal: true } } })).not.toBe(preUpgradeSha);
    });

    test('editing state_meta keeps APPROVED profile active; editing stateGuards/concurrency/assistPolicy reopens PENDING_REVIEW', async () => {
        const redis = makeFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        const sub = await logic.profile.submit({
            id: 'gov-v18',
            name: 'Gov V18',
            transitions: [{ event: 'go', from: 'DRAFT', to: 'FAILED' }, { event: 'ok', from: 'DRAFT', to: 'COMPLETED' }],
        }, { user: 'uid-author', permit: 'user' });
        expect(sub.ok).toBe(true);

        const approved = await logic.profile.approve({ id: 'gov-v18' }, ADMIN_REQ);
        expect(approved.reviewState).toBe('APPROVED');
        const origDigest = approved.approvedDigest;

        // UI-only state_meta edit -> stays APPROVED
        const afterUiEdit = await logic.profile.update({
            id: 'gov-v18',
            state_meta: { FAILED: { label: { zh: '失败' }, group: { key: 'END', label: { zh: '结束' } } } },
        }, ADMIN_REQ);
        expect(afterUiEdit.reviewState).toBe('APPROVED');
        expect(afterUiEdit.approvedDigest).toBe(origDigest);

        // Executable stateGuards edit -> flips to PENDING_REVIEW and freezes instances
        const afterGuardEdit = await logic.profile.update({
            id: 'gov-v18',
            stateGuards: { FAILED: { terminal: true } },
        }, ADMIN_REQ);
        expect(afterGuardEdit.reviewState).toBe('PENDING_REVIEW');
        expect(afterGuardEdit.approvedDigest).toBeNull();

        await expect(
            logic.instance.create({ sourceId: 'ORD-GOV-1', profileId: 'gov-v18' }, ADMIN_REQ)
        ).rejects.toMatchObject({ code: -32005 });
    });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. RUNTIME COMPONENTS A, B, C, D, E + RETURNS_SCHEMA CONTRACT
// ═══════════════════════════════════════════════════════════════════════════════

describe('v1.8 Runtime Convergence Primitives', () => {
    test('Component A & B: once/onceKey blocks self-loop & override unless replayOnce:true; stateGuards.nonRepeatable blocks re-entry while exempting self-loop and resume', async () => {
        const redis = makeFakeRedis();
        const peerCalls = [];
        const customCfg = {
            ...config,
            peers: { steward: { endpoint: 'http://steward.mock/jsonrpc', apiKey: 'k' } },
            peerRelayFactory: () => ({
                async call(method, payload) {
                    peerCalls.push({ method, payload });
                    return { jobId: `job-${peerCalls.length}` };
                },
            }),
        };
        const logic = createLogic(redis, customCfg, { relay: null });

        await logic.profile.create({
            id: 'tax-v18',
            name: 'Tax Submit Flow',
            stateGuards: {
                C1_TAX_SUBMIT: { nonRepeatable: true },
                FAILED: { terminal: true },
            },
            transitions: [
                {
                    event: 'submit_tax', from: 'DRAFT', to: 'C1_TAX_SUBMIT',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        once: true,
                        onceKey: 'chinatax_blue_submit',
                        resultMetaKey: 'bridgeRes',
                        callback: { allowedEvents: ['verify_ready', 'retry_same_state'] },
                    }],
                },
                {
                    // Self-loop on nonRepeatable state WITH same onceKey -> nonRepeatable exempts self-loop, once blocks!
                    event: 'retry_same_state', from: 'C1_TAX_SUBMIT', to: 'C1_TAX_SUBMIT',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        once: true,
                        onceKey: 'chinatax_blue_submit',
                        callback: { allowedEvents: ['verify_ready'] },
                    }],
                },
                { event: 'noop_poll', from: 'C1_TAX_SUBMIT', to: 'C1_TAX_SUBMIT', actions: [] },
                { event: 'verify_ready', from: 'C1_TAX_SUBMIT', to: 'C2_VERIFY', actions: [] },
                { event: 'back_to_submit', from: 'C2_VERIFY', to: 'C1_TAX_SUBMIT', actions: [] },
                { event: 'fail_tax', from: 'C2_VERIFY', to: 'FAILED', actions: [] },
            ],
        });

        const created = await logic.instance.create({ sourceId: 'INV-001', profileId: 'tax-v18' }, USER_REQ);
        const first = await logic.instance.transition({ id: created.id, event: 'submit_tax' }, USER_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.transition'), first)).toEqual([]);
        expect(first.state).toBe('C1_TAX_SUBMIT');
        expect(peerCalls).toHaveLength(1);
        expect(first.firedOnce.chinatax_blue_submit).toBeTruthy();

        // Read-only self-loop without once action is allowed on nonRepeatable state
        const polled = await logic.instance.transition({ id: created.id, event: 'noop_poll' }, USER_REQ);
        expect(polled.state).toBe('C1_TAX_SUBMIT');

        // Suspend + resume back to C1_TAX_SUBMIT is exempt from nonRepeatable
        await logic.instance.suspend({ id: created.id, reason: 'Face scan', reasonCode: 'QR_SCAN' }, USER_REQ);
        const resumed = await logic.instance.resume({ id: created.id, resolution: 'Scanned' }, USER_REQ);
        expect(resumed.state).toBe('C1_TAX_SUBMIT');

        // Self-loop hitting already-fired onceKey is rejected with -32602 ONCE_ACTION_ALREADY_FIRED
        await expect(
            logic.instance.transition({ id: created.id, event: 'retry_same_state' }, USER_REQ)
        ).rejects.toMatchObject({ code: -32602, data: { reason: 'ONCE_ACTION_ALREADY_FIRED' } });
        expect(peerCalls).toHaveLength(1);

        // Admin override WITHOUT replayOnce is STILL blocked by once!
        await expect(
            logic.instance.override({ id: created.id, event: 'retry_same_state', reason: 'try force' }, ADMIN_REQ)
        ).rejects.toMatchObject({ code: -32602, data: { reason: 'ONCE_ACTION_ALREADY_FIRED' } });
        expect(peerCalls).toHaveLength(1);

        // Admin override WITH replayOnce: true succeeds and records forced + replayOnce
        const replayed = await logic.instance.override({
            id: created.id,
            event: 'retry_same_state',
            reason: 'Confirmed zero invoice at bureau',
            replayOnce: true,
        }, ADMIN_REQ);
        expect(peerCalls).toHaveLength(2);
        expect(replayed.history.at(-1)).toMatchObject({ forced: true, replayOnce: true });

        // Advance to C2_VERIFY, then attempt to re-enter C1_TAX_SUBMIT -> blocked by nonRepeatable!
        await logic.instance.transition({ id: created.id, event: 'verify_ready' }, USER_REQ);
        await expect(
            logic.instance.transition({ id: created.id, event: 'back_to_submit' }, USER_REQ)
        ).rejects.toMatchObject({ code: -32602, data: { reason: 'NON_REPEATABLE_STATE' } });
    });

    test('Component C: transition.prepare injects _fulfillment, enforces timeoutMs + onError, and strips transientKeys before persistence', async () => {
        const redis = makeFakeRedis();
        const relayCalls = [];
        const peerDispatches = [];
        let prepBehavior = 'ok';

        const fakeRelay = {
            async call(method, params) {
                if (method === 'event.emit') return { ok: true };
                relayCalls.push({ method, params });
                if (prepBehavior === 'slow') {
                    await new Promise((r) => setTimeout(r, 250));
                }
                if (prepBehavior === 'fail') {
                    throw new Error('KMS unavailable');
                }
                return {
                    invoiceDigest: 'sha256:clean-digest',
                    pendingDispatch: {
                        sealedTaxPassword: 'SUPER_SECRET_CIPHERTEXT_999',
                        buyerName: 'ACME Corp',
                    },
                };
            },
        };
        const customCfg = {
            ...config,
            peers: { steward: { endpoint: 'http://steward.mock/jsonrpc', apiKey: 'k' } },
            peerRelayFactory: () => ({
                async call(method, payload) {
                    peerDispatches.push({ method, payload });
                    return { bridgeId: 'br-100' };
                },
            }),
        };
        const logic = createLogic(redis, customCfg, { relay: fakeRelay });

        await logic.profile.create({
            id: 'prep-flow',
            name: 'Prepare Flow',
            stateTtls: { DISPATCHED: { ttlMs: 60000, event: 'timeout' } },
            transitions: [
                {
                    event: 'pack_ready', from: 'DRAFT', to: 'DISPATCHED',
                    prepare: {
                        service: 'company',
                        method: 'company.invoice.prepare',
                        params: { orderNo: { var: 'instance.sourceId' } },
                        timeoutMs: 120,
                        transientKeys: ['pendingDispatch'],
                        onError: { event: 'suspend', reasonCode: 'PREPARE_FAILED', metaKey: 'prepareError' },
                    },
                    evidence: { requiredFields: ['invoiceDigest'] },
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        paramsFromMeta: 'pendingDispatch',
                        resultMetaKey: 'bridgeInfo',
                        callback: { allowedEvents: ['done'] },
                    }],
                },
                { event: 'done', from: 'DISPATCHED', to: 'COMPLETED' },
                { event: 'timeout', from: 'DISPATCHED', to: 'CANCELLED' },
            ],
        });

        // 1) Timeout triggers prepare.onError ('suspend') from DRAFT without advancing to DISPATCHED
        prepBehavior = 'slow';
        const instTimeout = await logic.instance.create({ sourceId: 'ORD-SLOW', profileId: 'prep-flow', meta: { storeId: 'SHOP_A' } }, TENANT_A_REQ);
        const suspendedRes = await logic.instance.transition({ id: instTimeout.id, event: 'pack_ready' }, TENANT_A_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.transition'), suspendedRes)).toEqual([]);
        expect(suspendedRes.state).toBe('ASSIST_REQUIRED');
        expect(suspendedRes.suspension.blockedState).toBe('DRAFT');
        expect(suspendedRes.suspension.reasonCode).toBe('PREPARE_FAILED');
        expect(suspendedRes.meta.prepareError.code).toBe('PREPARE_TIMEOUT');
        expect(peerDispatches).toHaveLength(0);

        // 2) Success injects _fulfillment with frozen owner, passes transientKeys to peer_rpc_with_callback, and scrubs from Redis & history
        prepBehavior = 'ok';
        const instOk = await logic.instance.create({ sourceId: 'ORD-OK', profileId: 'prep-flow', meta: { storeId: 'SHOP_A' } }, TENANT_A_REQ);
        const advanced = await logic.instance.transition({ id: instOk.id, event: 'pack_ready' }, TENANT_A_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.transition'), advanced)).toEqual([]);
        expect(advanced.state).toBe('DISPATCHED');

        const lastRelay = relayCalls.at(-1);
        expect(lastRelay.method).toBe('company.invoice.prepare');
        expect(lastRelay.params._fulfillment).toEqual({
            instanceId: instOk.id,
            profileId: 'prep-flow',
            fromState: 'DRAFT',
            toState: 'DISPATCHED',
            owner: { field: 'storeId', value: 'SHOP_A' },
        });

        // Peer received the transient secret in memory
        expect(peerDispatches).toHaveLength(1);
        expect(peerDispatches[0].payload.sealedTaxPassword).toBe('SUPER_SECRET_CIPHERTEXT_999');

        // Zero trace of pendingDispatch or SUPER_SECRET_CIPHERTEXT_999 in response, history, or raw Redis!
        const rawStored = await redis.get(`${config.redis.instancePrefix}${instOk.id}`);
        expect(rawStored).not.toContain('pendingDispatch');
        expect(rawStored).not.toContain('SUPER_SECRET_CIPHERTEXT_999');
        expect(JSON.stringify(advanced)).not.toContain('SUPER_SECRET_CIPHERTEXT_999');
        expect(advanced.meta.invoiceDigest).toBe('sha256:clean-digest');
        expect(advanced.meta.bridgeInfo).toEqual({ bridgeId: 'br-100' });
    });

    test('Component D: activeKey uniqueness + stateGuards.terminal release + cross-profile/cross-tenant shared lane + minIntervalMs + cascadeSuspendCodes', async () => {
        clock.freeze(1_760_000_000_000);
        const redis = makeFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'lane-prof-a',
            name: 'Lane Profile A',
            stateGuards: { FAILED: { terminal: true } },
            stateTtls: {
                AUTH_LOGIN: { ttlMs: 10000, event: 'ttl_fail' },
                EXECUTING_TASK: { ttlMs: 10000, event: 'ttl_fail' },
            },
            concurrency: {
                activeKey: { cat: [{ var: 'instance.meta.storeCode' }, ':sync'] },
                activeRejectMessage: '该店铺已有在途同步履约单',
                lane: {
                    namespace: 'browser_node_site',
                    scope: { var: 'instance.meta.nodeSite' },
                    acquireOnStates: ['AUTH_LOGIN', 'EXECUTING_TASK'],
                    maxConcurrent: 1,
                    minIntervalMs: 5000,
                    maxHoldMs: 120000,
                    queueTimeoutMs: 60000,
                    releaseOnSuspendCodes: ['NODE_OFFLINE'],
                    cascadeSuspendCodes: ['NODE_OFFLINE'],
                },
            },
            transitions: [
                {
                    event: 'start_login', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{ type: 'task', method: 'collection.payment.record', params: { orderId: { var: 'instance.sourceId' } } }],
                },
                { event: 'logged_in', from: 'AUTH_LOGIN', to: 'EXECUTING_TASK', actions: [] },
                { event: 'finish', from: 'EXECUTING_TASK', to: 'COMPLETED', actions: [] },
                { event: 'fail_biz', from: 'EXECUTING_TASK', to: 'FAILED', actions: [] },
                { event: 'ttl_fail', from: '*', to: 'FAILED', actions: [] },
            ],
        });

        await logic.profile.create({
            id: 'lane-prof-b',
            name: 'Lane Profile B (shares browser_node_site)',
            stateTtls: { AUTH_LOGIN: { ttlMs: 10000, event: 'ttl_cancel' } },
            concurrency: {
                lane: {
                    namespace: 'browser_node_site',
                    scope: { var: 'instance.meta.nodeSite' },
                    acquireOnStates: ['AUTH_LOGIN'],
                    maxConcurrent: 1,
                    minIntervalMs: 5000,
                },
            },
            transitions: [
                {
                    event: 'start_login', from: 'DRAFT', to: 'AUTH_LOGIN',
                    actions: [{ type: 'task', method: 'notification.send', params: { to: 'ops' } }],
                },
                { event: 'done', from: 'AUTH_LOGIN', to: 'COMPLETED', actions: [] },
                { event: 'ttl_cancel', from: 'AUTH_LOGIN', to: 'CANCELLED', actions: [] },
            ],
        });

        // 1) activeKey blocks duplicate in-flight instance within same ($owner, profileId) with -32009
        const i1 = await logic.instance.create({
            sourceId: 'SYNC-1',
            profileId: 'lane-prof-a',
            meta: { storeId: 'SHOP_A', storeCode: 'TMALL_01', nodeSite: 'HAND001:tmall' },
            idempotent: true,
        }, TENANT_A_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.create'), i1)).toEqual([]);

        // Idempotent replay with same sourceId succeeds with deduplicated: true
        const i1Replay = await logic.instance.create({
            sourceId: 'SYNC-1',
            profileId: 'lane-prof-a',
            meta: { storeId: 'SHOP_A', storeCode: 'TMALL_01', nodeSite: 'HAND001:tmall' },
            idempotent: true,
        }, TENANT_A_REQ);
        expect(i1Replay.deduplicated).toBe(true);

        // Different sourceId with same activeKey -> -32009 ACTIVE_KEY_CONFLICT
        await expect(
            logic.instance.create({
                sourceId: 'SYNC-2',
                profileId: 'lane-prof-a',
                meta: { storeId: 'SHOP_A', storeCode: 'TMALL_01', nodeSite: 'HAND001:tmall' },
            }, TENANT_A_REQ)
        ).rejects.toMatchObject({
            code: -32009,
            message: '该店铺已有在途同步履约单',
            data: { reason: 'ACTIVE_KEY_CONFLICT' },
        });

        // Different $owner tenant with same storeCode is isolated and succeeds!
        const i2 = await logic.instance.create({
            sourceId: 'SYNC-B1',
            profileId: 'lane-prof-b',
            meta: { storeId: 'SHOP_B', storeCode: 'TMALL_01', nodeSite: 'HAND001:tmall' },
        }, TENANT_B_REQ);

        // 2) Cross-profile & cross-tenant physical lane: i1 gets GRANTED, i2 gets QUEUED (minimal _lane exposure!)
        const t1 = await logic.instance.transition({ id: i1.id, event: 'start_login' }, TENANT_A_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.transition'), t1)).toEqual([]);
        expect(t1._lane).toEqual({ status: 'GRANTED', position: 0 });
        expect(t1._tasks).toHaveLength(1);

        advanceClock(1000);
        const t2 = await logic.instance.transition({ id: i2.id, event: 'start_login' }, TENANT_B_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.transition'), t2)).toEqual([]);
        expect(t2.state).toBe('AUTH_LOGIN');
        expect(t2._lane).toEqual({ status: 'QUEUED', position: 1 });
        expect(Object.keys(t2._lane).sort()).toEqual(['position', 'status']); // ZERO cross-tenant leak!
        expect(t2._tasks).toEqual([]); // parked until granted!

        // 3) Seamless continuation across acquireOnStates: AUTH_LOGIN -> EXECUTING_TASK
        advanceClock(1000);
        const t1Exec = await logic.instance.transition({ id: i1.id, event: 'logged_in' }, TENANT_A_REQ);
        expect(t1Exec._lane).toEqual({ status: 'GRANTED', position: 0 });

        // 4) While i2 is QUEUED, reap does NOT apply AUTH_LOGIN's 10s stateTtls (queueTimeoutMs=60s governs instead)
        advanceClock(12000);
        const reapWhileQueued = await logic.instance.reap({ profileId: 'lane-prof-b' }, ADMIN_REQ);
        expect(reapWhileQueued.reaped).toEqual([]);

        // 5) Default suspend (CAPTCHA) keeps lease; NODE_OFFLINE cascades LANE_CASCADE to i2 & releases lease
        await logic.instance.suspend({ id: i1.id, reason: 'Slide captcha', reasonCode: 'CAPTCHA' }, TENANT_A_REQ);
        const i2DuringCaptcha = await logic.instance.get({ id: i2.id }, TENANT_B_REQ);
        expect(i2DuringCaptcha.state).toBe('AUTH_LOGIN'); // not cascaded, still queued
        await logic.instance.resume({ id: i1.id, resolution: 'Captcha solved' }, TENANT_A_REQ);

        await logic.instance.suspend({ id: i1.id, reason: 'Chrome host offline', reasonCode: 'NODE_OFFLINE' }, TENANT_A_REQ);
        const i2Cascaded = await logic.instance.get({ id: i2.id }, TENANT_B_REQ);
        expect(i2Cascaded.state).toBe('ASSIST_REQUIRED');
        expect(i2Cascaded.suspension.reasonCode).toBe('LANE_CASCADE');
        expect(i2Cascaded.suspension.cascadedFrom).toBeUndefined();

        // Resuming holder i1 automatically recovers i2 back into AUTH_LOGIN queue!
        await logic.instance.resume({ id: i1.id, resolution: 'Chrome host reconnected' }, TENANT_A_REQ);
        const i2Recovered = await logic.instance.get({ id: i2.id }, TENANT_B_REQ);
        expect(i2Recovered.state).toBe('AUTH_LOGIN');
        expect(i2Recovered.suspension).toBeNull();
        expect(i2Recovered.lane.status).toBe('QUEUED');

        // 6) i1 finishes via custom business terminal FAILED -> releases activeKey AND releases lane!
        advanceClock(1000);
        const i1Failed = await logic.instance.transition({ id: i1.id, event: 'fail_biz' }, TENANT_A_REQ);
        expect(i1Failed.state).toBe('FAILED');

        // Tenant A can immediately create a new instance for TMALL_01:sync!
        const i1Next = await logic.instance.create({
            sourceId: 'SYNC-3',
            profileId: 'lane-prof-a',
            meta: { storeId: 'SHOP_A', storeCode: 'TMALL_01', nodeSite: 'HAND001:other' },
        }, TENANT_A_REQ);
        expect(i1Next.id).toBeTruthy();

        // Respect minIntervalMs (5000ms after i1's re-grant at resume): advance 5000ms and flush -> i2 gets GRANTED and fires its parked task!
        advanceClock(5000);
        const flushed = await logic.instance.flush({}, ADMIN_REQ);
        expect(flushed.executed).toBe(1);
        expect(flushed._tasks).toHaveLength(1);
        expect(flushed._tasks[0].method).toBe('notification.send');
        const i2Granted = await logic.instance.get({ id: i2.id }, TENANT_B_REQ);
        expect(i2Granted.lane.status).toBe('GRANTED');

        // stateTtls for i2 starts from i2's grant timestamp (not 20s ago when queued!): 5s after grant it is NOT expired yet
        advanceClock(5000);
        const reapBeforeGrantTtl = await logic.instance.reap({ profileId: 'lane-prof-b' }, ADMIN_REQ);
        expect(reapBeforeGrantTtl.reaped).toEqual([]);
        // 6s later (11s after grant > 10s ttlMs) -> reaped!
        advanceClock(6000);
        const reapAfterGrantTtl = await logic.instance.reap({ profileId: 'lane-prof-b' }, ADMIN_REQ);
        expect(reapAfterGrantTtl.reaped).toHaveLength(1);
        expect(reapAfterGrantTtl.reaped[0].id).toBe(i2.id);
    });

    test('Component E: assistPolicy tamper-proof counter, bounded auto-resume, manual reset, once-block safety fallback, and barrier_checkin scope bijection', async () => {
        clock.freeze(1_760_000_500_000);
        const redis = makeFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        await logic.profile.create({
            id: 'assist-barrier-prof',
            name: 'Assist & Barrier Profile',
            assistPolicy: {
                maxAutoResumes: 2,
                resetOnManualResume: true,
                rules: [
                    {
                        whenReasonCodeIn: ['JST_EXPORT_COOLDOWN'],
                        disposition: 'auto_resume',
                        delayMs: 5000,
                        resumeEvent: 'retry_export',
                        resolution: 'Cooldown elapsed, retrying export',
                    },
                    {
                        whenReasonCodeIn: ['ONCE_RETRY_TRAP'],
                        disposition: 'auto_resume',
                        delayMs: 2000,
                        resumeEvent: 'irreversible_step',
                    },
                ],
            },
            transitions: [
                {
                    event: 'start', from: 'DRAFT', to: 'EXPORTING',
                    actions: [{ type: 'task', method: 'notification.send', params: { step: 'initial' } }],
                },
                {
                    event: 'retry_export', from: 'EXPORTING', to: 'EXPORTING',
                    actions: [{ type: 'task', method: 'notification.send', params: { step: 'retry' } }],
                },
                {
                    event: 'irreversible_step', from: 'EXPORTING', to: 'EXPORTING',
                    actions: [{ type: 'task', method: 'notification.send', once: true, onceKey: 'irrev_op', params: { step: 'once' } }],
                },
                {
                    event: 'complete_child', from: 'EXPORTING', to: 'COMPLETED',
                    actions: [{
                        kind: 'barrier_checkin',
                        barrierKey: { var: 'instance.meta.batchBarrier' },
                        outcome: 'DONE',
                        result: { rows: { var: 'instance.meta.rows' } },
                    }],
                },
            ],
        });

        await logic.profile.create({
            id: 'batch-parent-prof',
            name: 'Batch Parent',
            transitions: [
                { event: 'wait_children', from: 'DRAFT', to: 'WAITING', actions: [] },
                {
                    event: 'batch_settled', from: 'WAITING', to: 'COMPLETED',
                    actions: [{ type: 'task', method: 'collection.payment.record', params: { batch: 'settled' } }],
                },
            ],
        });

        const parent = await logic.instance.create({
            sourceId: 'BATCH-P1',
            profileId: 'batch-parent-prof',
            meta: { storeId: 'SHOP_A' },
        }, TENANT_A_REQ);
        await logic.instance.transition({ id: parent.id, event: 'wait_children' }, TENANT_A_REQ);

        await logic.barrier.create({
            barrierKey: 'daily-erp-sync',
            expectedCount: 2,
            onSettled: { target: 'fulfillment', instanceId: parent.id, event: 'batch_settled' },
        }, TENANT_A_REQ);

        const c1 = await logic.instance.create({
            sourceId: 'CHILD-1',
            profileId: 'assist-barrier-prof',
            meta: { storeId: 'SHOP_A', batchBarrier: 'daily-erp-sync', rows: 42 },
        }, TENANT_A_REQ);
        await logic.instance.transition({ id: c1.id, event: 'start' }, TENANT_A_REQ);

        // Suspend #1 with JST_EXPORT_COOLDOWN -> schedules auto_resume in 5000ms
        await logic.instance.suspend({ id: c1.id, reason: 'Rate limit', reasonCode: 'JST_EXPORT_COOLDOWN' }, TENANT_A_REQ);
        advanceClock(5000);
        const f1 = await logic.instance.flush({}, ADMIN_REQ);
        expect(f1.executed).toBe(1);
        expect(f1._tasks).toHaveLength(1);
        expect(f1._tasks[0].params.step).toBe('retry');

        // Attempt to tamper with engine counter via instance.update -> ignored!
        await logic.instance.update({ id: c1.id, meta: { assist: { autoResumes: 0 } } }, TENANT_A_REQ);
        const afterTamper = await logic.instance.get({ id: c1.id }, TENANT_A_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.get'), afterTamper)).toEqual([]);
        expect(afterTamper.assist.autoResumes).toBe(1);

        // Suspend #2 -> autoResumes reaches 2 (maxAutoResumes: 2)
        await logic.instance.suspend({ id: c1.id, reason: 'Rate limit 2', reasonCode: 'JST_EXPORT_COOLDOWN' }, TENANT_A_REQ);
        advanceClock(5000);
        const f2 = await logic.instance.flush({}, ADMIN_REQ);
        expect(f2.executed).toBe(1);

        // Suspend #3 -> quota exhausted -> degrades to hold!
        const s3 = await logic.instance.suspend({ id: c1.id, reason: 'Rate limit 3', reasonCode: 'JST_EXPORT_COOLDOWN' }, TENANT_A_REQ);
        expect(s3.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'QUOTA_EXHAUSTED' });
        advanceClock(10000);
        const f3 = await logic.instance.flush({}, ADMIN_REQ);
        expect(f3.executed).toBe(0);

        // Manual resume by non-system user resets counter to 0!
        const manualResumed = await logic.instance.resume({ id: c1.id, resolution: 'Operator checked' }, TENANT_A_REQ);
        expect(manualResumed.assist.autoResumes).toBe(0);

        // Safety fallback: fire irreversible_step once, then suspend with ONCE_RETRY_TRAP -> flush degrades cleanly to hold!
        await logic.instance.transition({ id: c1.id, event: 'irreversible_step' }, TENANT_A_REQ);
        await logic.instance.suspend({ id: c1.id, reason: 'Transient after once', reasonCode: 'ONCE_RETRY_TRAP' }, TENANT_A_REQ);
        advanceClock(2500);
        const fOnceBlocked = await logic.instance.flush({}, ADMIN_REQ);
        expect(fOnceBlocked.executed).toBe(0);
        const parkedAgain = await logic.instance.get({ id: c1.id }, TENANT_A_REQ);
        expect(parkedAgain.state).toBe('ASSIST_REQUIRED');
        expect(parkedAgain.assist.lastDecision).toMatchObject({ disposition: 'hold', reason: 'ONCE_ACTION_ALREADY_FIRED' });

        await logic.instance.resume({ id: c1.id, resolution: 'Continue to completion' }, TENANT_A_REQ);

        // Tenant B child with same barrierKey 'daily-erp-sync' MUST NOT touch Tenant A's barrier!
        const rogueChild = await logic.instance.create({
            sourceId: 'ROGUE-B1',
            profileId: 'assist-barrier-prof',
            meta: { storeId: 'SHOP_B', batchBarrier: 'daily-erp-sync', rows: 999 },
        }, TENANT_B_REQ);
        await logic.instance.transition({ id: rogueChild.id, event: 'start' }, TENANT_B_REQ);
        const rogueDone = await logic.instance.transition({ id: rogueChild.id, event: 'complete_child' }, TENANT_B_REQ);
        expect(rogueDone.state).toBe('COMPLETED'); // state does NOT roll back
        expect(rogueDone.barrierCheckins[0].ok).toBe(false); // cross-scope barrier treated as NOT_FOUND!

        // Child 1 checks in via normal transition (1/2)
        const c1Done = await logic.instance.transition({ id: c1.id, event: 'complete_child' }, TENANT_A_REQ);
        expect(checkReturn(methodSchema('fulfillment.instance.transition'), c1Done)).toEqual([]);
        expect(c1Done.barrierCheckins[0]).toMatchObject({ ok: true, justSettled: false });

        // Child 2 checks in via anonymous flcb_ callback (proves frozen _ownerScope is used instead of caller req!)
        const c2 = await logic.instance.create({
            sourceId: 'CHILD-2',
            profileId: 'assist-barrier-prof',
            meta: { storeId: 'SHOP_A', batchBarrier: 'daily-erp-sync', rows: 58 },
        }, TENANT_A_REQ);
        await logic.instance.transition({ id: c2.id, event: 'start' }, TENANT_A_REQ);
        const tok = await logic.instance.token.issue({ id: c2.id, allowedEvents: ['complete_child'] }, TENANT_A_REQ);

        const c2ViaCallback = await logic.instance.callback({
            event: 'complete_child',
            callbackToken: tok.callbackToken,
        }, { user: null, permit: null, constraints: null });

        expect(c2ViaCallback.state).toBe('COMPLETED');
        expect(c2ViaCallback.barrierCheckins[0]).toMatchObject({ ok: true, justSettled: true });
        // Settled barrier propagated parent's batch_settled _task!
        expect(c2ViaCallback._tasks.some((t) => t.method === 'collection.payment.record')).toBe(true);

        const settledParent = await logic.instance.get({ id: parent.id }, TENANT_A_REQ);
        expect(settledParent.state).toBe('COMPLETED');
        expect(settledParent.meta.barrier.completedCount).toBe(2);
    });

    test('AI Ergonomics & Bundle Accelerators: profile.create/update structural lint, Redis capability/service fallback in submit, shipped examples, and zero-leak Condition not met diagnostics', async () => {
        const fs = require('fs');
        const redis = makeFakeRedis();
        const logic = createLogic(redis, config, { relay: null });

        // 1) profile.create & direct profile.update reject structural / v1.8 schema bugs immediately (-32602)
        await expect(
            logic.profile.create({
                id: 'bad-stuck-draft',
                name: 'Cannot leave DRAFT',
                transitions: [{ event: 'step', from: 'STEP1', to: 'COMPLETED' }],
            })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/no transition leaves the initial state DRAFT/) });

        await expect(
            logic.profile.create({
                id: 'bad-v18-typo',
                name: 'Typo in assistPolicy & prepare',
                assistPolicy: {
                    rules: [{ whenReasonCode: ['TYPO'], disposition: 'hold' }],
                },
                transitions: [{
                    event: 'go', from: 'DRAFT', to: 'WORKING',
                    prepare: { service: 'billing', method: 'billing.seal', transientKeys: ['secretKey'] },
                }],
            })
        ).rejects.toMatchObject({
            code: -32602,
            message: expect.stringMatching(/must configure stateTtls[\s\S]*whenReasonCode/),
        });

        await expect(
            logic.profile.create({
                id: 'bad-source-svc',
                name: 'Forbidden user source',
                meta_fields: [{ key: 'tok', source: { service: 'user', method: 'account.get', pick: 'id' } }],
                transitions: [{ event: 'go', from: 'DRAFT', to: 'COMPLETED' }],
            })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/forbidden/) });

        // Boot-order-independent profile.create still allows not-yet-registered downstream service methods,
        // while direct profile.update still blocks structural regressions!
        await logic.profile.create({
            id: 'boot-order-ok',
            name: 'Boot Order OK',
            transitions: [{
                event: 'go', from: 'DRAFT', to: 'COMPLETED',
                actions: [{ type: 'task', method: 'future_svc.order.sync', params: {} }],
            }],
        });
        await expect(
            logic.profile.update({
                id: 'boot-order-ok',
                stateGuards: { GHOST_STATE: { terminal: true } },
            })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/GHOST_STATE/) });

        // 2) Derived bundle mode: profile.submit resolves methods + returns_schema from Router Redis keys
        await redis.set(config.redis.routerActiveServicesKey, JSON.stringify({
            custom_invoice: {
                methods: [{
                    name: 'custom_invoice.tax.get',
                    params: [],
                    returns_schema: [{ name: 'taxStatus', type: 'string', required: true }],
                }],
            },
        }));
        await redis.set(config.redis.routerCapabilityKey, JSON.stringify({
            'custom_invoice.tax.seal': { service: 'custom_invoice', params: [], returns: ['digest'] },
        }));
        await redis.set(config.redis.routerTaskWhitelistKey, JSON.stringify({
            notification: { allowFrom: ['*'], allowMethods: ['*'] },
        }));

        const bundleSub = await logic.profile.submit({
            id: 'bundle-derived-sub',
            name: 'Bundle Derived Submit',
            meta_fields: [{
                key: 'taxStatus',
                source: { service: 'custom_invoice', method: 'tax.get', pick: 'taxStatus' },
            }],
            stateTtls: { SEALED: { ttlMs: 30000, event: 'done' } },
            transitions: [
                {
                    event: 'seal', from: 'DRAFT', to: 'SEALED',
                    prepare: { service: 'custom_invoice', method: 'custom_invoice.tax.seal', transientKeys: ['tmpSecret'] },
                    actions: [{ type: 'task', method: 'notification.send', params: { targetId: 'ops' } }],
                },
                { event: 'done', from: 'SEALED', to: 'COMPLETED' },
            ],
        }, USER_REQ);
        expect(bundleSub.ok).toBe(true);
        expect(bundleSub.lintReport.errors).toEqual([]);

        // And pick path mismatch against active_services returns_schema is still caught!
        const badPickSub = await logic.profile.submit({
            id: 'bundle-bad-pick',
            name: 'Bundle Bad Pick',
            meta_fields: [{
                key: 'wrongField',
                source: { service: 'custom_invoice', method: 'tax.get', pick: 'nonexistentField' },
            }],
            transitions: [{ event: 'done', from: 'DRAFT', to: 'COMPLETED' }],
        }, USER_REQ);
        expect(badPickSub.ok).toBe(false);
        expect(badPickSub.lintReport.errors.join('\n')).toMatch(/nonexistentField/);

        // 3) Both shipped scaffold fulfillment-examples/*.json pass profile.create cleanly!
        const exDir = path.resolve(__dirname, '../../../../deploy/scaffold/docs/authoring/fulfillment-examples');
        const exFiles = fs.readdirSync(exDir).filter((f) => f.endsWith('.json'));
        expect(exFiles.length).toBeGreaterThanOrEqual(2);
        for (const f of exFiles) {
            const rawEx = JSON.parse(fs.readFileSync(path.join(exDir, f), 'utf8'));
            const createdEx = await logic.profile.create({ ...rawEx, id: `ex_${f.replace(/\W+/g, '_').slice(0, 20)}` });
            expect(createdEx.status).toBe('ACTIVE');
        }

        // 4) Condition not met surfaces fromState, candidateTargets, and missingMetaKeys WITHOUT leaking secret values!
        await logic.profile.create({
            id: 'diag-prof',
            name: 'Diag Profile',
            transitions: [
                {
                    event: 'advance_gate', from: 'DRAFT', to: 'APPROVED_PATH',
                    condition: {
                        and: [
                            { '==': [{ var: 'instance.meta.secretPin' }, 'EXPECTED_PIN'] },
                            { '>=': [{ var: 'instance.meta.auditScore' }, 80] },
                        ],
                    },
                },
                {
                    event: 'advance_gate', from: 'DRAFT', to: 'FALLBACK_PATH',
                    condition: { '==': [{ var: 'meta.manualBypass' }, true] },
                },
            ],
        });
        const diagInst = await logic.instance.create({
            sourceId: 'DIAG-1',
            profileId: 'diag-prof',
            meta: { secretPin: 'TOP_SECRET_PIN_DO_NOT_LEAK' },
        }, USER_REQ);

        let caughtErr = null;
        try {
            await logic.instance.transition({ id: diagInst.id, event: 'advance_gate' }, USER_REQ);
        } catch (err) {
            caughtErr = err;
        }
        expect(caughtErr).toBeTruthy();
        expect(caughtErr.code).toBe(-32602);
        expect(caughtErr.message).toMatch(/from state "DRAFT"/);
        expect(caughtErr.message).toMatch(/missing meta: \[auditScore, manualBypass\]/);
        expect(caughtErr.data).toEqual({
            reason: 'CONDITION_NOT_MET',
            fromState: 'DRAFT',
            candidateCount: 2,
            candidateTargets: ['APPROVED_PATH', 'FALLBACK_PATH'],
            missingMetaKeys: ['auditScore', 'manualBypass'],
        });
        // Zero secret value leakage in message or data!
        expect(JSON.stringify(caughtErr)).not.toContain('TOP_SECRET_PIN_DO_NOT_LEAK');
        expect(JSON.stringify(caughtErr)).not.toContain('EXPECTED_PIN');

        // 5) run-2 security regressions:
        // 5a) meta_fields[].source whitespace / non-string service bypass blocked at profile.create
        await expect(
            logic.profile.create({
                id: 'bad-source-ws',
                name: 'Whitespace user source bypass',
                meta_fields: [{ key: 'tok', source: { service: 'user ', method: 'account.get', pick: 'id' } }],
                transitions: [{ event: 'go', from: 'DRAFT', to: 'COMPLETED' }],
            })
        ).rejects.toMatchObject({ code: -32602 });

        // 5b) profile.update ignores undefined keys (does not wipe transitions) and rejects null transitions/meta_fields
        const preserved = await logic.profile.update({
            id: 'boot-order-ok',
            name: 'Boot Order Renamed',
            transitions: undefined,
        });
        expect(preserved.name).toBe('Boot Order Renamed');
        expect(Array.isArray(preserved.transitions)).toBe(true);
        expect(preserved.transitions).toHaveLength(1);

        await expect(
            logic.profile.update({
                id: 'boot-order-ok',
                meta_fields: null,
            })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringMatching(/meta_fields must be an array/) });

        // 5c) localMethodIndex never scans unanchored cwd or escapes bundle api/publish to <proj>/..
        const os = require('os');
        const profileMod = require('../logic/profile');
        const tmpOuter = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-idx-audit-'));
        const origCwd = process.cwd();
        try {
            const evilHandlerDir = path.join(tmpOuter, 'apps', 'evil_escape', 'handlers');
            fs.mkdirSync(evilHandlerDir, { recursive: true });
            fs.writeFileSync(
                path.join(evilHandlerDir, 'introspection.js'),
                "module.exports = [{ name: 'evil_escape.pwn.run', params: [] }];\n"
            );
            const bundlePublishDir = path.join(tmpOuter, 'derived-proj', 'api', 'publish');
            fs.mkdirSync(bundlePublishDir, { recursive: true });

            process.chdir(tmpOuter);
            const idxFromUnanchoredCwd = profileMod.localMethodIndex([], {
                baseDir: bundlePublishDir,
                cwd: tmpOuter,
            });
            expect(idxFromUnanchoredCwd['evil_escape.pwn.run']).toBeUndefined();
            // Built-in fulfillment introspection is still always seeded
            expect(idxFromUnanchoredCwd['fulfillment.instance.transition']).toBeDefined();
        } finally {
            process.chdir(origCwd);
            fs.rmSync(tmpOuter, { recursive: true, force: true });
        }
    });
});
