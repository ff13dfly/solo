/**
 * profile-lint.test.js — the fulfillment profile linter (logic/lint.js)
 * resolving meta_fields[].source.pick against the REAL cross-service introspection index.
 *
 * This is the layer that directly serves the goal: a profile cannot silently feed a
 * state-machine condition from a field the source API does not return. Hermetic: builds
 * the method index by require()'ing every service's (data-only) introspection array.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
process.env.LOG_DIR = path.join(os.tmpdir(), `solo-profile-lint-${process.pid}`);

const { lintProfile, buildMethodIndex, metaVarsInCondition } = require('../logic/lint');

const API_ROOT = path.join(__dirname, '..', '..', '..'); // api/
function allIntrospections() {
    const arrs = [];
    for (const tier of ['core', 'apps']) {
        const tierDir = path.join(API_ROOT, tier);
        if (!fs.existsSync(tierDir)) continue;
        for (const svc of fs.readdirSync(tierDir)) {
            const f = path.join(tierDir, svc, 'handlers', 'introspection.js');
            if (fs.existsSync(f)) arrs.push(require(f));
        }
    }
    return arrs;
}

const methodIndex = buildMethodIndex(allIntrospections());

describe('method index', () => {
    test('includes the real fulfillment source target collection.payment.get', () => {
        expect(methodIndex['collection.payment.get']).toBeTruthy();
    });
});

describe('metaVarsInCondition', () => {
    test('extracts instance.meta.<key> first segments from nested JsonLogic', () => {
        const cond = { and: [{ '==': [{ var: 'instance.meta.payment_status' }, 'SUCCESS'] }, { '>=': [{ var: 'instance.meta.amount_received.cents' }, 0] }] };
        expect([...metaVarsInCondition(cond)].sort()).toEqual(['amount_received', 'payment_status']);
    });
    test('handles the {var:[path, default]} array-operand form', () => {
        expect([...metaVarsInCondition({ '==': [{ var: ['instance.meta.foo'] }, 1] })]).toEqual(['foo']);
    });
    test('handles the missing / missing_some bare-string var form (the "did it arrive?" gate)', () => {
        expect([...metaVarsInCondition({ missing: ['instance.meta.ghost'] })]).toEqual(['ghost']);
        expect([...metaVarsInCondition({ missing_some: [1, ['instance.meta.a', 'instance.meta.b']] })].sort()).toEqual(['a', 'b']);
    });
    test('does NOT treat a literal string operand of a normal op as a var', () => {
        // right-hand 'instance.meta.b' is a comparison VALUE, not a variable reference
        expect([...metaVarsInCondition({ '==': [{ var: 'instance.meta.a' }, 'instance.meta.b'] })]).toEqual(['a']);
    });
    test('ignores a malformed trailing-dot var (no empty-string key)', () => {
        expect([...metaVarsInCondition({ var: 'instance.meta.' })]).toEqual([]);
    });
});

describe('lintProfile — GOOD profile (sourced field picks a real return key)', () => {
    const good = {
        id: 'standard_trade',
        meta_fields: [
            { key: 'paidAmount', label: 'Paid', source: { service: 'collection', method: 'payment.get', params: { id: { var: 'instance.sourceId' } }, pick: 'amount' } },
            { key: 'dueAmount', label: 'Due' }, // supplied via metaUpdate, no source
        ],
        transitions: [
            { event: 'pay_confirmed', from: 'DRAFT', to: 'READY', condition: { '>=': [{ var: 'instance.meta.paidAmount' }, { var: 'instance.meta.dueAmount' }] } },
        ],
    };
    const r = lintProfile(good, methodIndex);
    test('no errors', () => expect(r.errors).toEqual([]));
    test('warns that dueAmount (no source) must come via metaUpdate', () => {
        expect(r.warnings.join('\n')).toMatch(/meta_field 'dueAmount' has no source/);
    });
});

describe('lintProfile — BAD profile (the silent-drift bugs this layer exists to catch)', () => {
    const bad = {
        id: 'broken_trade',
        meta_fields: [
            // picks a field collection.payment.get does NOT return (the status-vs-state trap, or a typo)
            { key: 'paidAmount', label: 'Paid', source: { service: 'collection', method: 'payment.get', pick: 'paid_amount' } },
            // points at a method that does not exist
            { key: 'shipped', label: 'Shipped', source: { service: 'collection', method: 'payment.ghost', pick: 'state' } },
            // uses the deprecated `field` alias (still resolves, but drift)
            { key: 'curr', label: 'Currency', source: { service: 'collection', method: 'payment.get', field: 'currency' } },
        ],
        transitions: [
            { event: 'go', from: 'A', to: 'B', condition: { '==': [{ var: 'instance.meta.unbacked' }, 1] } },
        ],
    };
    const r = lintProfile(bad, methodIndex);

    test('ERROR: pick path not in the source return contract', () => {
        expect(r.errors.join('\n')).toMatch(/picks 'paid_amount' from collection\.payment\.get but .* not a declared return key/);
    });
    test('ERROR: source method is not registered', () => {
        expect(r.errors.join('\n')).toMatch(/source method 'collection\.payment\.ghost' is not a registered API method/);
    });
    test('WARNING: deprecated source.field alias', () => {
        expect(r.warnings.join('\n')).toMatch(/uses deprecated source\.field/);
    });
    test('WARNING: condition reads an unbacked instance.meta var', () => {
        expect(r.warnings.join('\n')).toMatch(/reads instance\.meta\.unbacked with no declared meta_field/);
    });
    test('the valid `field`:currency pick is NOT an error (currency is a real return key)', () => {
        expect(r.errors.join('\n')).not.toMatch(/'curr'/);
    });
});

describe('lintProfile — hardening (silent-drift gaps closed after adversarial review)', () => {
    test('ERROR: nested pick into a SCALAR return field (state is a string)', () => {
        const p = { id: 'nested', meta_fields: [{ key: 'sc', source: { service: 'collection', method: 'payment.get', pick: 'state.code' } }] };
        expect(lintProfile(p, methodIndex).errors.join('\n')).toMatch(/picks 'state\.code'.*indexes into it/);
    });
    test('ERROR: a sourced meta_field with no key (would cache under instance.meta[undefined])', () => {
        const p = { id: 'nokey', meta_fields: [{ source: { service: 'collection', method: 'payment.get', pick: 'amount' } }] };
        expect(lintProfile(p, methodIndex).errors.join('\n')).toMatch(/sourced meta_field is missing its 'key'/);
    });
    test('WARNING: condition gates on missing(instance.meta.X) with no backing meta_field', () => {
        const p = { id: 'miss', meta_fields: [], transitions: [{ event: 'g', from: 'A', to: 'B', condition: { if: [{ missing: ['instance.meta.ghost_key'] }, false, true] } }] };
        expect(lintProfile(p, methodIndex).warnings.join('\n')).toMatch(/instance\.meta\.ghost_key with no declared meta_field/);
    });
    test('WARNING: source.params reference an unbacked instance.meta var (cross-instance pattern)', () => {
        const p = { id: 'pv', meta_fields: [{ key: 'procState', source: { service: 'collection', method: 'payment.get', params: { id: { var: 'instance.meta.procurement_instance_id' } }, pick: 'state' } }] };
        expect(lintProfile(p, methodIndex).warnings.join('\n')).toMatch(/source params reference instance\.meta\.procurement_instance_id with no declared meta_field/);
    });
    test('WARNING: both source.pick and source.field present (field is dead config)', () => {
        const p = { id: 'both', meta_fields: [{ key: 'a', source: { service: 'collection', method: 'payment.get', pick: 'amount', field: 'currency' } }] };
        expect(lintProfile(p, methodIndex).warnings.join('\n')).toMatch(/declares both source\.pick and source\.field/);
    });
});

describe('lintProfile — action methods (rule 4: a TASK action must dispatch to a real method)', () => {
    test('no error when a task action targets a registered method', () => {
        const p = { id: 'act-ok', transitions: [
            { event: 'pay', from: 'DRAFT', to: 'PAID', actions: [{ type: 'task', method: 'market.order.pay', params: { id: { var: 'instance.meta.orderId' } } }] },
        ] };
        expect(lintProfile(p, methodIndex).errors).toEqual([]);
    });
    test('ERROR: a task action targets a hallucinated/renamed method', () => {
        const p = { id: 'act-bad', transitions: [
            { event: 'pay', from: 'DRAFT', to: 'PAID', actions: [{ type: 'task', method: 'market.order.payy' }] },
        ] };
        expect(lintProfile(p, methodIndex).errors.join('\n')).toMatch(/action method 'market\.order\.payy' is not a registered API method/);
    });
    test('ERROR: a task action with no method', () => {
        const p = { id: 'act-nomethod', transitions: [{ event: 'go', from: 'A', to: 'B', actions: [{ type: 'task' }] }] };
        expect(lintProfile(p, methodIndex).errors.join('\n')).toMatch(/has a task action with no method/);
    });
    test('workflow-type actions are NOT method-checked (they target an orchestrator workflow id)', () => {
        const p = { id: 'act-wf', transitions: [{ event: 'go', from: 'DRAFT', to: 'B', actions: [{ type: 'workflow', method: 'some-workflow-id' }] }] };
        expect(lintProfile(p, methodIndex).errors).toEqual([]);
    });
    test('peer_rpc_with_callback actions validate peer, remote method format, and callback.allowedEvents without requiring local methodIndex or Router taskWhitelist', () => {
        const good = {
            id: 'act-peer-ok',
            meta_fields: [{ key: 'rpaDispatch', label: 'RPA Dispatch' }],
            transitions: [
                {
                    event: 'dispatch',
                    from: 'DRAFT',
                    to: 'EXECUTING',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        callback: { allowedEvents: ['rpa_done', 'rpa_failed'], ttlMs: 600000 },
                        paramsFromMeta: 'rpaDispatch',
                    }],
                },
                { event: 'rpa_done', from: 'EXECUTING', to: 'DONE' },
                { event: 'rpa_failed', from: 'EXECUTING', to: 'FAILED' },
            ],
        };
        const rGood = lintProfile(good, methodIndex, { taskWhitelist: {} });
        expect(rGood.errors).toEqual([]);

        const bad = {
            id: 'act-peer-bad',
            transitions: [
                {
                    event: 'dispatch',
                    from: 'DRAFT',
                    to: 'EXECUTING',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        peer: '',
                        method: 'Invalid_Method',
                        callback: { allowedEvents: [] },
                    }],
                },
            ],
        };
        const rBad = lintProfile(bad, methodIndex);
        expect(rBad.errors.join('\n')).toMatch(/missing a valid 'peer'/);
        expect(rBad.errors.join('\n')).toMatch(/invalid remote method/);
        expect(rBad.errors.join('\n')).toMatch(/allowedEvents/);

        const badOnError = {
            id: 'act-peer-bad-onerror',
            transitions: [
                {
                    event: 'dispatch',
                    from: 'DRAFT',
                    to: 'EXECUTING',
                    actions: [{
                        kind: 'peer_rpc_with_callback',
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        callback: { allowedEvents: ['rpa_done'] },
                        onError: { event: 'ghost_event', metaKey: 'callbackToken' },
                    }],
                },
                { event: 'rpa_done', from: 'EXECUTING', to: 'DONE' },
            ],
        };
        const rBadErr = lintProfile(badOnError, methodIndex);
        expect(rBadErr.errors.join('\n')).toMatch(/onError\.event 'ghost_event' is not defined/);
        expect(rBadErr.errors.join('\n')).toMatch(/onError\.metaKey/);
    });
    test('WARNING: action params reference an unbacked instance.meta var', () => {
        const p = { id: 'act-pv', transitions: [
            { event: 'pay', from: 'DRAFT', to: 'PAID', actions: [{ type: 'task', method: 'market.order.pay', params: { id: { var: 'instance.meta.orderId' } } }] },
        ] };
        expect(lintProfile(p, methodIndex).warnings.join('\n')).toMatch(/action 'market\.order\.pay' params reference instance\.meta\.orderId with no declared meta_field/);
    });
});

describe('lintProfile — state graph (rule 5: must leave DRAFT; no dead branches)', () => {
    test('clean: DRAFT→PAID→DONE reachable chain has no graph errors/warnings', () => {
        const p = { id: 'g-ok', transitions: [
            { event: 'pay', from: 'DRAFT', to: 'PAID' },
            { event: 'done', from: 'PAID', to: 'DONE' },
        ] };
        const r = lintProfile(p, methodIndex);
        expect(r.errors).toEqual([]);
        expect(r.warnings.join('\n')).not.toMatch(/unreachable/);
    });
    test('ERROR: no transition leaves the initial state DRAFT (instances stuck on create)', () => {
        const p = { id: 'g-stuck', transitions: [{ event: 'go', from: 'PENDING', to: 'READY' }] };
        expect(lintProfile(p, methodIndex).errors.join('\n')).toMatch(/no transition leaves the initial state DRAFT/);
    });
    test('WARNING: a state unreachable from DRAFT is a dead branch', () => {
        const p = { id: 'g-dead', transitions: [
            { event: 'pay', from: 'DRAFT', to: 'PAID' },
            { event: 'x', from: 'GHOST', to: 'DONE' },
        ] };
        const r = lintProfile(p, methodIndex);
        expect(r.errors).toEqual([]);                                   // the reachable part is fine
        expect(r.warnings.join('\n')).toMatch(/state 'GHOST' is unreachable from DRAFT/);
    });
    test('no transitions → no graph check (back-compat for meta-only fixtures)', () => {
        expect(lintProfile({ id: 'g-empty', meta_fields: [] }, methodIndex).errors).toEqual([]);
    });
});

describe('lintProfile — action policy (rule 6: opt-in allow-list, mirrors workflow H6)', () => {
    const p = { id: 'pol', transitions: [
        { event: 'pay', from: 'DRAFT', to: 'PAID', actions: [{ type: 'task', method: 'market.order.pay' }] },
        { event: 'hold', from: 'PAID', to: 'HELD', actions: [{ type: 'task', method: 'market.order.hold' }] },
    ] };
    test('no allow-list supplied → no policy check (back-compat)', () => {
        expect(lintProfile(p, methodIndex).errors).toEqual([]);
    });
    test('all actions within the allow-list → clean', () => {
        const r = lintProfile(p, methodIndex, { allowedActions: ['market.order.pay', 'market.order.hold'] });
        expect(r.errors).toEqual([]);
    });
    test('ERROR: an action outside the allow-list is rejected', () => {
        const r = lintProfile(p, methodIndex, { allowedActions: new Set(['market.order.pay']) });
        expect(r.errors.join('\n')).toMatch(/action 'market\.order\.hold' is not in the allowed-action policy/);
    });
});

// 2026-09-05 — docs/feedback/done/fulfillment-actions-have-no-business-egress.md §五.2.
// Rule 4 proves the method exists; this proves the state machine may REACH it. The gap
// between the two is where the reported failure lived: `transition` returned 200 with a
// clean history while the _task was dropped, because the Router checks its whitelist
// asynchronously AFTER the response was already sent.
describe('lintProfile — task egress (rule 7: can the action actually leave the state machine)', () => {
    // The framework default, verbatim from router/config.js — the whitelist a fresh
    // deployment actually runs with.
    const DEFAULT_WL = {
        notification: { allowFrom: ['fulfillment'], allowMethods: ['notification.send'] },
        gateway:      { allowFrom: ['fulfillment'], allowMethods: ['gateway.email.send', 'gateway.sms.send', 'gateway.webhook.send'] },
    };
    const notify = { event: 'notify', from: 'DRAFT', to: 'SENT', actions: [{ type: 'task', method: 'notification.send' }] };
    const pay    = { event: 'pay',    from: 'DRAFT', to: 'PAID', actions: [{ type: 'task', method: 'market.order.pay' }] };

    test('no whitelist supplied → no egress check (back-compat; an unreadable key must not block authoring)', () => {
        expect(lintProfile({ id: 'e0', transitions: [pay] }, methodIndex).errors).toEqual([]);
    });

    test('ERROR: the reported case — a real method the default whitelist cannot reach', () => {
        const r = lintProfile({ id: 'e1', transitions: [pay] }, methodIndex, { taskWhitelist: DEFAULT_WL });
        expect(r.errors.join('\n')).toMatch(/dispatches to service 'market', which is not in the Router task whitelist/);
    });

    test('an action the default whitelist DOES allow stays clean', () => {
        expect(lintProfile({ id: 'e2', transitions: [notify] }, methodIndex, { taskWhitelist: DEFAULT_WL }).errors).toEqual([]);
    });

    test('ERROR: target is whitelisted but fulfillment is not an allowed source', () => {
        const wl = { notification: { allowFrom: ['orchestrator'], allowMethods: ['notification.send'] } };
        expect(lintProfile({ id: 'e3', transitions: [notify] }, methodIndex, { taskWhitelist: wl }).errors.join('\n'))
            .toMatch(/does not allow 'fulfillment' as a source/);
    });

    test('ERROR: target + source allowed, but the METHOD is not in allowMethods', () => {
        const wl = { notification: { allowFrom: ['fulfillment'], allowMethods: ['notification.inbox.list'] } };
        expect(lintProfile({ id: 'e4', transitions: [notify] }, methodIndex, { taskWhitelist: wl }).errors.join('\n'))
            .toMatch(/is not in the Router task whitelist's allowMethods/);
    });

    test("both '*' wildcards are honored exactly as the Router honors them", () => {
        const wl = { market: { allowFrom: ['*'], allowMethods: ['*'] } };
        expect(lintProfile({ id: 'e5', transitions: [pay] }, methodIndex, { taskWhitelist: wl }).errors).toEqual([]);
    });

    test('an explicit action.service overrides the method namespace (same derivation as instance.js)', () => {
        const t = { event: 'go', from: 'DRAFT', to: 'X', actions: [{ type: 'task', service: 'notification', method: 'notification.send' }] };
        expect(lintProfile({ id: 'e6', transitions: [t] }, methodIndex, { taskWhitelist: DEFAULT_WL }).errors).toEqual([]);
    });

    test('workflow actions are out of scope (they run through orchestrator, not _tasks)', () => {
        const t = { event: 'go', from: 'DRAFT', to: 'X', actions: [{ type: 'workflow', workflow_id: 'wf-1' }] };
        expect(lintProfile({ id: 'e7', transitions: [t] }, methodIndex, { taskWhitelist: DEFAULT_WL }).errors).toEqual([]);
    });

    test('a malformed whitelist entry does not throw and does not wave the action through', () => {
        const wl = { market: { allowFrom: 'fulfillment', allowMethods: null } };   // wrong types
        const r = lintProfile({ id: 'e8', transitions: [pay] }, methodIndex, { taskWhitelist: wl });
        expect(r.errors.length).toBe(1);
    });
});

describe('lintProfile — stateTtls, evidence gates, and state case-drift (rules 8 & 9)', () => {
    test('rule 8: valid stateTtls pointing to a real transition from that state passes', () => {
        const r = lintProfile({
            id: 'ttl-ok',
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'DISPATCHED' },
                { event: 'timeout_exceeded', from: 'DISPATCHED', to: 'TIMED_OUT' },
            ],
            stateTtls: {
                DISPATCHED: { ttlMs: 1800000, event: 'timeout_exceeded' },
            },
        }, methodIndex);
        expect(r.errors).toEqual([]);
    });

    test('rule 8: stateTtls referencing an undefined transition or non-positive ttlMs errors', () => {
        const r1 = lintProfile({
            id: 'ttl-bad-ev',
            transitions: [{ event: 'start', from: 'DRAFT', to: 'DISPATCHED' }],
            stateTtls: { DISPATCHED: { ttlMs: 60000, event: 'no_such_timeout' } },
        }, methodIndex);
        expect(r1.errors.join('\n')).toMatch(/stateTtls\['DISPATCHED'\].*no_such_timeout/);

        const r2 = lintProfile({
            id: 'ttl-bad-ms',
            transitions: [
                { event: 'start', from: 'DRAFT', to: 'DISPATCHED' },
                { event: 'timeout_exceeded', from: 'DISPATCHED', to: 'TIMED_OUT' },
            ],
            stateTtls: { DISPATCHED: { ttlMs: 0, event: 'timeout_exceeded' } },
        }, methodIndex);
        expect(r2.errors.join('\n')).toMatch(/stateTtls\['DISPATCHED'\].*ttlMs/);
    });

    test('rule 9a: transition.evidence validates schema and warns on unbacked requiredFields', () => {
        const bad = lintProfile({
            id: 'ev-bad',
            transitions: [{ event: 'done', from: 'DRAFT', to: 'DONE', evidence: { minRows: -1 } }],
        }, methodIndex);
        expect(bad.errors.join('\n')).toMatch(/evidence.*minRows/);

        const warn = lintProfile({
            id: 'ev-warn',
            transitions: [{ event: 'done', from: 'DRAFT', to: 'DONE', evidence: { requiredFields: ['invoiceUrl'], rejectMasked: true } }],
        }, methodIndex);
        expect(warn.errors).toEqual([]);
        expect(warn.warnings.join('\n')).toMatch(/invoiceUrl.*meta_field/);
    });

    test('rule 9b: conflicting state casing (completed vs COMPLETED) is a hard error; lowercase state warns', () => {
        const split = lintProfile({
            id: 'case-split',
            transitions: [
                { event: 'a', from: 'DRAFT', to: 'COMPLETED' },
                { event: 'b', from: 'DRAFT', to: 'completed' },
            ],
        }, methodIndex);
        expect(split.errors.join('\n')).toMatch(/conflicting state casing.*COMPLETED/i);

        const lower = lintProfile({
            id: 'case-lower',
            transitions: [{ event: 'a', from: 'DRAFT', to: 'needs_assist' }],
        }, methodIndex);
        expect(lower.errors).toEqual([]);
        expect(lower.warnings.join('\n')).toMatch(/needs_assist.*UPPER_SNAKE_CASE/);
    });
});

describe('lintProfile — robustness', () => {
    test('empty / malformed profiles never throw', () => {
        expect(() => lintProfile(null, methodIndex)).not.toThrow();
        expect(() => lintProfile({}, methodIndex)).not.toThrow();
        const malformed = lintProfile({ meta_fields: 'nope', transitions: 5 }, methodIndex);
        expect(malformed.errors.length).toBeGreaterThan(0);
    });

    test('security run-3: prototype properties (toString/constructor) do not satisfy methodIndex or taskWhitelist, and unknown evidence keys are flagged', () => {
        const r = lintProfile({
            id: 'proto-check',
            meta_fields: [{ name: 'x', source: 'toString' }],
            transitions: [{
                event: 'go',
                from: 'DRAFT',
                to: 'DONE',
                actions: [{ service: 'constructor', method: 'toString' }],
                evidence: {
                    requiredFields: ['   '],
                    rejectMasked: 'yes',
                    unknownKey: true,
                    minRows: {},
                },
            }],
        }, methodIndex, { taskWhitelist: { notification: { allowFrom: ['*'], allowMethods: ['*'] } } });
        expect(r.errors.join('\n')).toMatch(/toString/);
        expect(r.errors.join('\n')).toMatch(/constructor/);
        expect(r.errors.join('\n')).toMatch(/unknownKey/);
        expect(r.errors.join('\n')).toMatch(/rejectMasked/);
        expect(r.errors.join('\n')).toMatch(/minRows/);
    });

    test('validates optional profile.idPrefix and task action timeoutMs', () => {
        const ok = lintProfile({
            id: 'pfx-ok',
            idPrefix: 'INV',
            transitions: [{
                event: 'go',
                from: 'DRAFT',
                to: 'COMPLETED',
                actions: [{ service: 'notification', method: 'notification.send', timeoutMs: 30000, params: {} }],
            }],
        }, methodIndex);
        expect(ok.errors).toEqual([]);

        const bad = lintProfile({
            id: 'pfx-bad',
            idPrefix: 'fl-bad-lower',
            transitions: [{
                event: 'go',
                from: 'DRAFT',
                to: 'COMPLETED',
                actions: [{ service: 'notification', method: 'notification.send', timeoutMs: 500, params: {} }],
            }],
        }, methodIndex);
        expect(bad.errors.join('\n')).toMatch(/idPrefix/);
        expect(bad.errors.join('\n')).toMatch(/timeoutMs/);

        const deadActionTimeout = lintProfile({
            id: 'pfx-dead-timeout',
            transitions: [{
                event: 'go',
                from: 'DRAFT',
                to: 'PROCESSING',
                actions: [
                    { kind: 'barrier_checkin', barrierKey: 'bk-1', timeoutMs: 10000 },
                    {
                        kind: 'peer_rpc_with_callback',
                        peer: 'steward',
                        method: 'steward.bridge.dispatch',
                        timeoutMs: 10000,
                        callback: { allowedEvents: ['done'] },
                    },
                ],
            }, {
                event: 'done',
                from: 'PROCESSING',
                to: 'COMPLETED',
            }],
        }, methodIndex);
        expect(deadActionTimeout.errors.filter((e) => /timeoutMs/.test(e))).toHaveLength(2);
    });
});
