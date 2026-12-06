/**
 * Fulfillment profile linter — proves a profile's state-machine conditions are fed by
 * data the source APIs actually return.
 *
 * The risk this closes (the reason it exists): a fulfillment PROFILE declares
 * `meta_fields[].source = { service, method, params?, pick }`. The operator portal
 * fetches `service.method`, reads `pick` (a dot-path) out of the response, and caches
 * it into `instance.meta[key]`. A transition's JsonLogic condition then branches on
 * `{ var: 'instance.meta.<key>' }`. JsonLogic treats a missing operand as null/falsy and
 * DOES NOT throw — so if `pick` names a field the source API never returns (drift, rename,
 * wrong field like collection.payment's `status` vs business `state`), the condition
 * silently mis-evaluates and the state machine takes the wrong branch. Nothing errors.
 *
 * This linter asserts, statically, against the cross-service introspection index:
 *   1. every sourced meta_field's `service.method` is a registered API method;
 *   2. its `pick`/`field` head segment is a declared return key of that method
 *      (verifiable only once the method declares a return contract — see library/contract);
 *   3. key-coupling: every transition-condition `instance.meta.<X>` is backed by a
 *      meta_field whose key is <X> (unbacked vars silently read undefined).
 *   4. action methods: every transition TASK action dispatches to a registered API method
 *      (a hallucinated/renamed action method fires a _task Router rejects at runtime).
 *   5. state-graph: the machine can leave the initial state DRAFT, and no transition fires
 *      from a state unreachable from DRAFT (a dead branch that can never run).
 *   6. action policy (opt-in via options.allowedActions): every TASK action is within the
 *      caller-supplied allow-list (mirrors the workflow H6 footprint pre-check) — lets an
 *      AI-submission lane reject out-of-policy profiles before activation.
 *   7. task egress (opt-in via options.taskWhitelist): every TASK action can actually pass
 *      the Router's `_tasks` whitelist. Rule 4 proves the method EXISTS; this proves the
 *      state machine is ALLOWED TO REACH IT — the two are unrelated gates, and the second
 *      one fails silently at runtime (see below).
 *
 * Pure, never throws. The caller supplies the introspection arrays (require()'d) — this
 * module does NO file I/O, so it is equally usable from a CI test or a dev script.
 */

const { checkPickPath } = require('../../../library/contract');
const clock = require('../../../library/clock');

const MAX_ACTION_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PREPARE_TIMEOUT_MS = 8000;
const MIN_TASK_TIMEOUT_MS = 1000;
const MAX_TASK_TIMEOUT_MS = 120000;
const MAX_LANE_CONCURRENT = 32;
const MAX_LANE_MIN_INTERVAL_MS = 3600000;
const MIN_ASSIST_DELAY_MS = 1000;
const MAX_ASSIST_DELAY_MS = 86400000;

const META_VAR_PREFIX = 'instance.meta.';
const ID_PREFIX_RE = /^FL(-[A-Z0-9]{2,6})?$/;
const ONCE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const LANE_NAMESPACE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_META_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SENSITIVE_META_KEY_RE = /^callback_?token$/i;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_EVIDENCE_KEYS = new Set(['requiredFields', 'rejectMasked', 'rejectLoopbackUrls', 'minRows', 'minBytes']);
const ALLOWED_STATE_GUARD_KEYS = new Set(['terminal', 'nonRepeatable']);
const ALLOWED_CONCURRENCY_KEYS = new Set(['activeKey', 'activeRejectMessage', 'lane']);
const ALLOWED_LANE_KEYS = new Set([
    'namespace', 'scope', 'acquireOnStates', 'maxConcurrent', 'minIntervalMs',
    'maxHoldMs', 'queueTimeoutMs', 'onQueueTimeout', 'releaseOnSuspendCodes', 'cascadeSuspendCodes',
]);
const ALLOWED_ASSIST_POLICY_KEYS = new Set(['maxAutoResumes', 'resetOnManualResume', 'neverAutoResumeFromStates', 'rules']);
const ALLOWED_ASSIST_RULE_KEYS = new Set(['whenReasonCodeIn', 'condition', 'disposition', 'delayMs', 'resumeEvent', 'maxAttempts', 'resolution']);
const ALLOWED_PREPARE_KEYS = new Set(['service', 'method', 'params', 'timeoutMs', 'transientKeys', 'onError']);
const ALLOWED_ON_ERROR_KEYS = new Set(['event', 'reasonCode', 'metaKey']);
const BARRIER_OUTCOMES = new Set(['DONE', 'FAILED', 'SKIPPED']);
const FORBIDDEN_PREPARE_METHODS = new Set([
    'fulfillment.instance.create',
    'fulfillment.instance.transition',
    'fulfillment.instance.cancel',
    'fulfillment.instance.hold',
    'fulfillment.instance.suspend',
    'fulfillment.instance.resume',
    'fulfillment.instance.override',
    'fulfillment.instance.update',
    'fulfillment.instance.callback',
    'fulfillment.instance.reap',
    'fulfillment.instance.flush',
    'fulfillment.instance.token.issue',
]);
const READ_ONLY_SOURCE_SUFFIXES = new Set(['get', 'list', 'query', 'search', 'count', 'resolve', 'info']);
const FORBIDDEN_SOURCE_SERVICES = new Set(['user', 'admin', 'administrator', 'setting', 'system']);
const hasOwn = (obj, k) => Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, k));
const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isSafeKeyName = (k) => typeof k === 'string'
    && SAFE_META_KEY_RE.test(k)
    && !PROTO_KEYS.has(k)
    && !k.startsWith('_')
    && !SENSITIVE_META_KEY_RE.test(k);

function normalizeIdPrefix(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed !== raw) return null;
    const candidate = (trimmed === 'FL' || trimmed.startsWith('FL-'))
        ? trimmed
        : `FL-${trimmed}`;
    return ID_PREFIX_RE.test(candidate) ? candidate : null;
}

function resolveFullMethodName(spec) {
    if (!spec || typeof spec !== 'object') return null;
    const rawMethod = typeof spec.method === 'string' ? spec.method.trim() : '';
    if (!rawMethod) return null;
    const rawService = typeof spec.service === 'string' ? spec.service.trim() : '';
    if (rawService && !rawMethod.startsWith(`${rawService}.`)) {
        return `${rawService}.${rawMethod}`;
    }
    return rawMethod;
}

const METHOD_SEGMENT_RE = /^[a-z][a-z0-9_-]*$/i;

function isSafeMetaSourceMethod(fullMethod) {
    if (typeof fullMethod !== 'string' || !fullMethod.trim()) return false;
    const trimmed = fullMethod.trim();
    if (trimmed !== fullMethod) return false;
    const parts = trimmed.split('.');
    if (parts.length < 2 || parts.length > 4) return false;
    if (!parts.every((seg) => METHOD_SEGMENT_RE.test(seg) && !PROTO_KEYS.has(seg))) return false;
    const svc = parts[0].toLowerCase();
    const action = parts[parts.length - 1].toLowerCase();
    if (FORBIDDEN_SOURCE_SERVICES.has(svc)) return false;
    if (!READ_ONLY_SOURCE_SUFFIXES.has(action)) return false;
    return true;
}

/** Build { 'service.method': methodDecl } from an array of introspection arrays. */
function buildMethodIndex(introspectionArrays = []) {
    const idx = Object.create(null);
    for (const arr of introspectionArrays) {
        if (!Array.isArray(arr)) continue;
        for (const m of arr) {
            if (m && typeof m.name === 'string' && m.name && !PROTO_KEYS.has(m.name)) idx[m.name] = m;
        }
    }
    return idx;
}

/** Add the meta-field <key> for a var path like 'instance.meta.<key>.<...>' (ignores empties). */
function addMetaKey(p, out) {
    if (typeof p === 'string' && p.startsWith(META_VAR_PREFIX)) {
        const key = p.slice(META_VAR_PREFIX.length).split('.')[0];
        if (key) out.add(key);
    }
}

/** Flatten all string leaves out of a (possibly nested array/object) value. */
function stringLeaves(v, acc = []) {
    if (typeof v === 'string') acc.push(v);
    else if (Array.isArray(v)) v.forEach((x) => stringLeaves(x, acc));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => stringLeaves(x, acc));
    return acc;
}

/**
 * Collect the meta-field keys a JsonLogic tree references via instance.meta.<key>.
 * Two reference forms exist in json-logic-js and BOTH are handled:
 *   - `{ var: 'instance.meta.<key>' }` (also the `{ var: ['instance.meta.<key>', default] }` array form)
 *   - `{ missing: ['instance.meta.<key>', ...] }` / `{ missing_some: [n, ['instance.meta.<key>', ...]] }`,
 *     where variable names are BARE STRINGS (NOT wrapped in `var`) — the idiomatic "did this
 *     sourced field actually arrive?" gate. Literal string operands of other ops are NOT
 *     collected (only var / missing operands name variables).
 */
function metaVarsInCondition(condition, out = new Set()) {
    if (!condition || typeof condition !== 'object') return out;
    if (Array.isArray(condition)) {
        condition.forEach((c) => metaVarsInCondition(c, out));
        return out;
    }
    for (const [op, val] of Object.entries(condition)) {
        if (op === 'var') {
            addMetaKey(Array.isArray(val) ? val[0] : val, out);
        } else if (op === 'missing' || op === 'missing_some') {
            stringLeaves(val).forEach((s) => addMetaKey(s, out));
        } else {
            metaVarsInCondition(val, out);
        }
    }
    return out;
}

function addTransientKeyRef(pathStr, transientSet, out) {
    if (typeof pathStr !== 'string' || transientSet.size === 0) return;
    if (pathStr === '' || pathStr === 'instance' || pathStr === 'instance.meta' || pathStr === 'meta') {
        for (const tk of transientSet) out.add(tk);
        return;
    }
    if (pathStr.startsWith('instance.meta.')) {
        const key = pathStr.slice('instance.meta.'.length).split('.')[0];
        if (key && transientSet.has(key)) out.add(key);
    } else if (pathStr.startsWith('meta.')) {
        const key = pathStr.slice('meta.'.length).split('.')[0];
        if (key && transientSet.has(key)) out.add(key);
    }
}

function collectConsumedTransientKeys(expr, transientSet, out = new Set()) {
    if (!expr || typeof expr !== 'object' || transientSet.size === 0) return out;
    if (Array.isArray(expr)) {
        expr.forEach((item) => collectConsumedTransientKeys(item, transientSet, out));
        return out;
    }
    for (const [op, val] of Object.entries(expr)) {
        if (op === 'var') {
            addTransientKeyRef(Array.isArray(val) ? val[0] : val, transientSet, out);
        } else if (op === 'missing' || op === 'missing_some') {
            stringLeaves(val).forEach((s) => addTransientKeyRef(s, transientSet, out));
        } else {
            collectConsumedTransientKeys(val, transientSet, out);
        }
    }
    return out;
}

function collectConditionMetaKeys(condition, out = new Set()) {
    if (!condition || typeof condition !== 'object') return out;
    const addKey = (p) => {
        if (typeof p !== 'string') return;
        if (p.startsWith('instance.meta.')) {
            const k = p.slice('instance.meta.'.length).split('.')[0];
            if (k) out.add(k);
        } else if (p.startsWith('meta.')) {
            const k = p.slice('meta.'.length).split('.')[0];
            if (k) out.add(k);
        }
    };
    if (Array.isArray(condition)) {
        condition.forEach((c) => collectConditionMetaKeys(c, out));
        return out;
    }
    for (const [op, val] of Object.entries(condition)) {
        if (op === 'var') {
            addKey(Array.isArray(val) ? val[0] : val);
        } else if (op === 'missing' || op === 'missing_some') {
            stringLeaves(val).forEach(addKey);
        } else {
            collectConditionMetaKeys(val, out);
        }
    }
    return out;
}

/**
 * Lint one fulfillment profile against a method index.
 * Returns { errors: string[], warnings: string[] }. Never throws.
 *   - errors  = will silently misbehave at runtime (broken source method / pick / unbacked var).
 *   - warnings = correctness-adjacent but tolerable (deprecated `field` alias, unverifiable
 *                nested pick, value populated only via metaUpdate rather than a source).
 */
function lintProfile(profile, methodIndex = {}, options = {}) {
    const errors = [];
    const warnings = [];
    const checkMethodExistence = !(options && options.checkMethodExistence === false);
    const pname = (profile && (profile.name || profile.id)) ? (profile.id || profile.name) : '(profile)';
    if (profile && profile.meta_fields !== undefined && !Array.isArray(profile.meta_fields)) {
        errors.push(`${pname}: meta_fields must be an array`);
    }
    if (profile && profile.transitions !== undefined && !Array.isArray(profile.transitions)) {
        errors.push(`${pname}: transitions must be an array`);
    }
    if (profile && profile.idPrefix !== undefined && profile.idPrefix !== null) {
        if (!normalizeIdPrefix(profile.idPrefix)) {
            errors.push(`${pname}: idPrefix '${String(profile.idPrefix)}' is invalid — must be 'FL', a 2-6 char uppercase alphanumeric code (e.g. 'INV'), or 'FL-<CODE>'`);
        }
    }
    const metaFields = Array.isArray(profile && profile.meta_fields) ? profile.meta_fields : [];
    const fieldKeys = new Set(metaFields.map((f) => f && f.key).filter(Boolean));

    // 1 + 2 — sourced meta_fields: real method, and pick path present in its return contract.
    for (const f of metaFields) {
        if (!f || !f.source) continue;
        // A sourced field with no key caches its fetched value under instance.meta[undefined]
        // (InstanceDetailModal does resolved[f.key]=value) — it can never feed a condition.
        if (typeof f.key !== 'string' || !f.key) {
            errors.push(`${pname}: a sourced meta_field is missing its 'key' — the fetched value can never be read by any condition`);
            continue;
        }
        const s = f.source;
        const svcRaw = typeof s.service === 'string' ? s.service.trim() : '';
        const methRaw = typeof s.method === 'string' ? s.method.trim() : '';
        if (!svcRaw || !methRaw) {
            errors.push(`${pname}: meta_field '${f.key}' has an incomplete source (missing service/method)`);
            continue;
        }
        if (svcRaw !== s.service || methRaw !== s.method) {
            errors.push(`${pname}: meta_field '${f.key}' source service/method must not contain leading or trailing whitespace`);
            continue;
        }
        const methodName = `${svcRaw}.${methRaw}`;
        const method = hasOwn(methodIndex, methodName) ? methodIndex[methodName] : null;
        if (checkMethodExistence && !method) {
            errors.push(`${pname}: meta_field '${f.key}' source method '${methodName}' is not a registered API method`);
            continue;
        }
        if (!isSafeMetaSourceMethod(methodName)) {
            errors.push(
                `${pname}: meta_field '${f.key}' source method '${methodName}' is forbidden or not a read-only query method ` +
                `(allowed suffixes: ${Array.from(READ_ONLY_SOURCE_SUFFIXES).join(', ')}; forbidden services: ${Array.from(FORBIDDEN_SOURCE_SERVICES).join(', ')})`
            );
            continue;
        }
        // Response path: runtime reads `pick` with `field` as a legacy alias (InstanceDetailModal).
        const pick = s.pick != null ? s.pick : s.field;
        if (s.pick == null && s.field != null) {
            warnings.push(`${pname}: meta_field '${f.key}' uses deprecated source.field — rename to source.pick`);
        } else if (s.pick != null && s.field != null) {
            warnings.push(`${pname}: meta_field '${f.key}' declares both source.pick and source.field — field is ignored (dead config)`);
        }
        if (!pick) {
            errors.push(`${pname}: meta_field '${f.key}' source '${methodName}' has no pick/field path`);
            continue;
        }
        if (checkMethodExistence && method) {
            const verdict = checkPickPath(method, pick);
            if (verdict.status === 'missing') {
                errors.push(`${pname}: meta_field '${f.key}' picks '${pick}' from ${methodName} but ${verdict.reason}`);
            } else if (verdict.status === 'unverifiable') {
                warnings.push(`${pname}: meta_field '${f.key}' picks '${pick}' from ${methodName} — ${verdict.reason}`);
            }
        }
        // source.params can reference OTHER cached meta fields (the cross-instance pattern,
        // e.g. params:{ id:{var:'instance.meta.procurement_instance_id'} }). An unbacked param
        // var resolves to undefined → the source RPC is called with a bad key → wrong fetch.
        for (const pv of metaVarsInCondition(s.params)) {
            if (!fieldKeys.has(pv)) {
                warnings.push(`${pname}: meta_field '${f.key}' source params reference instance.meta.${pv} with no declared meta_field — ensure '${pv}' is populated before this fetch`);
            }
        }
    }

    // 3 — key-coupling: condition vars instance.meta.<X> must be backed by a meta_field.
    const transitions = Array.isArray(profile && profile.transitions) ? profile.transitions : [];

    // Known states in the transition graph (plus built-in initial/terminal states)
    const graphStates = new Set(['DRAFT', 'COMPLETED', 'CANCELLED']);
    for (const t of transitions) {
        if (t && typeof t.from === 'string' && t.from && t.from !== '*') graphStates.add(t.from);
        if (t && typeof t.to === 'string' && t.to) graphStates.add(t.to);
    }

    // 10 — profile.stateGuards validation (hoisted before Rule 4 so customTerminals feed onError checks)
    const stateGuards = profile && profile.stateGuards;
    const stateMeta = isPlainObject(profile && profile.state_meta) ? profile.state_meta : null;
    const customTerminals = new Set();
    const nonRepeatableStates = new Set();
    if (stateGuards !== undefined && stateGuards !== null) {
        if (!isPlainObject(stateGuards)) {
            errors.push(`${pname}: stateGuards must be an object mapping state names to { terminal?, nonRepeatable? }`);
        } else {
            for (const [st, spec] of Object.entries(stateGuards)) {
                if (!graphStates.has(st)) {
                    errors.push(`${pname}: stateGuards['${st}'] references state '${st}', which does not exist in transitions`);
                }
                if (!isPlainObject(spec)) {
                    errors.push(`${pname}: stateGuards['${st}'] must be an object { terminal?, nonRepeatable? }`);
                    continue;
                }
                for (const k of Object.keys(spec)) {
                    if (!ALLOWED_STATE_GUARD_KEYS.has(k)) {
                        errors.push(`${pname}: stateGuards['${st}'] has unknown property '${k}' (allowed: terminal, nonRepeatable)`);
                    }
                }
                if (spec.terminal !== undefined) {
                    if (typeof spec.terminal !== 'boolean') {
                        errors.push(`${pname}: stateGuards['${st}'].terminal must be a boolean`);
                    } else if (spec.terminal === true) {
                        customTerminals.add(st);
                    }
                }
                if (spec.nonRepeatable !== undefined) {
                    if (typeof spec.nonRepeatable !== 'boolean') {
                        errors.push(`${pname}: stateGuards['${st}'].nonRepeatable must be a boolean`);
                    } else if (spec.nonRepeatable === true) {
                        nonRepeatableStates.add(st);
                    }
                }
                if (stateMeta && isPlainObject(stateMeta[st]) && stateMeta[st].terminal !== undefined) {
                    if (Boolean(stateMeta[st].terminal) !== Boolean(spec.terminal)) {
                        warnings.push(`${pname}: stateGuards['${st}'].terminal (${Boolean(spec.terminal)}) disagrees with state_meta['${st}'].terminal (${Boolean(stateMeta[st].terminal)})`);
                    }
                }
            }
        }
    }
    if (stateMeta) {
        for (const [st, sm] of Object.entries(stateMeta)) {
            if (!isPlainObject(sm) || sm.terminal !== true) continue;
            if (st === 'COMPLETED' || st === 'CANCELLED') continue;
            if (!isPlainObject(stateGuards) || !isPlainObject(stateGuards[st]) || stateGuards[st].terminal !== true) {
                warnings.push(`${pname}: state_meta['${st}'].terminal is true without stateGuards['${st}'].terminal — state_meta is UI-only and does not release activeKey/lane or halt assistPolicy`);
            }
        }
    }

    for (const t of transitions) {
        if (!t) continue;
        const vars = metaVarsInCondition(t.condition);
        for (const v of vars) {
            if (!fieldKeys.has(v)) {
                // Legitimate pattern: value supplied via metaUpdate/instance.update at transition
                // time (no declared meta_field). Can't statically prove it's populated → warn.
                warnings.push(`${pname}: transition '${t.event || '?'}' reads instance.meta.${v} with no declared meta_field — ensure '${v}' is supplied via metaUpdate/instance.update`);
                continue;
            }
            const mf = metaFields.find((f) => f && f.key === v);
            if (mf && !mf.source) {
                warnings.push(`${pname}: transition '${t.event || '?'}' reads instance.meta.${v}, but meta_field '${v}' has no source — its value must be supplied via metaUpdate/instance.update (not auto-fetched)`);
            }
        }

        // 4 — action methods: every TASK action must dispatch to a registered API method.
        //     A hallucinated/renamed method (the classic LLM-generation mistake) fires a
        //     _task that Router rejects at runtime — caught here BEFORE activation instead.
        //     Workflow actions target an orchestrator workflow id (not an introspection
        //     method), so they're out of scope. Action params' instance.meta.<X> vars warn
        //     if unbacked — the _task would otherwise fire with an undefined argument.
        const actions = Array.isArray(t.actions) ? t.actions : [];
        const ruleTransientSet = new Set(
            (isPlainObject(t.prepare) && Array.isArray(t.prepare.transientKeys))
                ? t.prepare.transientKeys.filter((k) => typeof k === 'string')
                : []
        );
        for (const a of actions) {
            if (!a || a.type === 'workflow') continue;
            const isPeerCallback = a.kind === 'peer_rpc_with_callback' || a.type === 'peer_rpc_with_callback';
            const isBarrierCheckin = a.kind === 'barrier_checkin' || a.type === 'barrier_checkin';

            // 15 — barrier_checkin action validation
            if (isBarrierCheckin) {
                const whereBc = `${pname}: transition '${t.event || '?'}' barrier_checkin action`;
                const hasStringBk = typeof a.barrierKey === 'string' && a.barrierKey.trim().length > 0;
                const hasLogicBk = isPlainObject(a.barrierKey) && Object.keys(a.barrierKey).length > 0;
                if (!hasStringBk && !hasLogicBk) {
                    errors.push(`${whereBc} requires a non-empty string or JsonLogic 'barrierKey'`);
                } else if (hasLogicBk) {
                    for (const bv of metaVarsInCondition(a.barrierKey)) {
                        if (!fieldKeys.has(bv) && !ruleTransientSet.has(bv)) {
                            warnings.push(`${whereBc} barrierKey references instance.meta.${bv} with no declared meta_field`);
                        }
                    }
                }
                if (a.outcome !== undefined) {
                    if (typeof a.outcome !== 'string' || !BARRIER_OUTCOMES.has(a.outcome)) {
                        errors.push(`${whereBc} outcome must be one of: ${Array.from(BARRIER_OUTCOMES).join(', ')}`);
                    }
                }
                if (a.itemId !== undefined) {
                    const okItem = (typeof a.itemId === 'string' && a.itemId.trim().length > 0) || isPlainObject(a.itemId);
                    if (!okItem) errors.push(`${whereBc} itemId must be a non-empty string or JsonLogic object`);
                }
                if (a.skipIfEmpty !== undefined && typeof a.skipIfEmpty !== 'boolean') {
                    errors.push(`${whereBc} skipIfEmpty must be a boolean`);
                }
                if (a.delayMs !== undefined || a.notBefore !== undefined) {
                    errors.push(`${whereBc} executes in-process post-commit and must not declare delayMs or notBefore`);
                }
                if (a.timeoutMs !== undefined) {
                    errors.push(`${whereBc} executes in-process post-commit and must not declare Router _tasks timeoutMs`);
                }
                if (a.once !== undefined || a.onceKey !== undefined) {
                    errors.push(`${whereBc} is inherently idempotent per (barrierKey, itemId) and does not use once/onceKey`);
                }
                if (a.result !== undefined && isPlainObject(a.result)) {
                    for (const rv of metaVarsInCondition(a.result)) {
                        if (!fieldKeys.has(rv) && !ruleTransientSet.has(rv)) {
                            warnings.push(`${whereBc} result references instance.meta.${rv} with no declared meta_field`);
                        }
                    }
                }
                continue;
            }

            if (typeof a.method !== 'string' || !a.method) {
                errors.push(`${pname}: transition '${t.event || '?'}' has a task action with no method`);
                continue;
            }

            // 11 — once / onceKey irreversible side-effect lock validation
            if (a.once !== undefined) {
                if (typeof a.once !== 'boolean') {
                    errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' once must be a boolean`);
                } else if (a.once === true && !isPeerCallback) {
                    warnings.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' sets once: true on type 'task' — _tasks is at-most-once dispatch; prefer peer_rpc_with_callback for irreversible external writes`);
                }
            }
            if (a.onceKey !== undefined) {
                if (typeof a.onceKey !== 'string' || !ONCE_KEY_RE.test(a.onceKey)) {
                    errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' onceKey '${String(a.onceKey)}' must match ${ONCE_KEY_RE}`);
                } else if (a.once !== true) {
                    warnings.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' declares onceKey '${a.onceKey}' without once: true — onceKey has no effect`);
                }
            }

            if (a.delayMs !== undefined) {
                if (typeof a.delayMs === 'number') {
                    if (!Number.isFinite(a.delayMs) || !Number.isInteger(a.delayMs) || a.delayMs < 0 || a.delayMs > MAX_ACTION_DELAY_MS) {
                        errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' delayMs must be an integer in [0, ${MAX_ACTION_DELAY_MS}]`);
                    }
                } else if (a.delayMs && typeof a.delayMs === 'object' && !Array.isArray(a.delayMs)) {
                    for (const dv of metaVarsInCondition(a.delayMs)) {
                        if (!fieldKeys.has(dv)) {
                            warnings.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' delayMs references instance.meta.${dv} with no declared meta_field`);
                        }
                    }
                } else {
                    errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' delayMs must be a non-negative integer or JsonLogic object`);
                }
            }
            if (a.notBefore !== undefined) {
                if (typeof a.notBefore === 'number') {
                    if (!Number.isFinite(a.notBefore) || a.notBefore <= 0) {
                        errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' notBefore must be a positive timestamp`);
                    }
                } else if (typeof a.notBefore === 'string') {
                    if (clock.toMsOr(a.notBefore, null) === null) {
                        errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' notBefore '${a.notBefore}' is not a valid timestamp`);
                    }
                } else if (a.notBefore && typeof a.notBefore === 'object' && !Array.isArray(a.notBefore)) {
                    for (const nv of metaVarsInCondition(a.notBefore)) {
                        if (!fieldKeys.has(nv)) {
                            warnings.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' notBefore references instance.meta.${nv} with no declared meta_field`);
                        }
                    }
                } else {
                    errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' notBefore must be a timestamp or JsonLogic object`);
                }
            }
            if (!isPeerCallback && a.timeoutMs !== undefined) {
                if (!Number.isInteger(a.timeoutMs) || a.timeoutMs < MIN_TASK_TIMEOUT_MS || a.timeoutMs > MAX_TASK_TIMEOUT_MS) {
                    errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' timeoutMs must be an integer in [${MIN_TASK_TIMEOUT_MS}, ${MAX_TASK_TIMEOUT_MS}]`);
                }
            }
            if (isPeerCallback) {
                if (a.timeoutMs !== undefined) {
                    errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' does not use Router _tasks timeoutMs`);
                }
                if ((!a.peer || typeof a.peer !== 'string' || !a.peer.trim()) && (!a.endpoint || typeof a.endpoint !== 'string' || !a.endpoint.trim())) {
                    errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' is missing a valid 'peer' or 'endpoint'`);
                }
                if (!/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){1,3}$/.test(a.method)) {
                    errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action has invalid remote method '${a.method}'`);
                }
                const cbEvents = a.callback && Array.isArray(a.callback.allowedEvents) ? a.callback.allowedEvents : [];
                if (cbEvents.length === 0) {
                    errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' must declare non-empty callback.allowedEvents`);
                } else {
                    for (const evName of cbEvents) {
                        if (!transitions.some((tr) => tr && tr.event === evName && (tr.from === t.to || tr.from === '*'))) {
                            errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback callback event '${evName}' is not defined from target state '${t.to}'`);
                        }
                    }
                }
                if (a.paramsFromMeta && typeof a.paramsFromMeta === 'string' && !fieldKeys.has(a.paramsFromMeta) && !ruleTransientSet.has(a.paramsFromMeta)) {
                    warnings.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback '${a.method}' reads paramsFromMeta '${a.paramsFromMeta}' with no declared meta_field — ensure it is populated in instance.meta`);
                }
                if (a.callbackUrl !== undefined) {
                    if (typeof a.callbackUrl !== 'string' || !/^https?:\/\/\S+$/i.test(a.callbackUrl.trim())) {
                        errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' callbackUrl must be a valid http(s) URL`);
                    }
                }
                if (a.resultMetaKey !== undefined) {
                    if (!isSafeKeyName(a.resultMetaKey)) {
                        errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' has invalid resultMetaKey '${String(a.resultMetaKey)}'`);
                    }
                }
                if (a.onError !== undefined) {
                    if (!a.onError || typeof a.onError !== 'object' || Array.isArray(a.onError)) {
                        errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' onError must be an object`);
                    } else {
                        for (const k of Object.keys(a.onError)) {
                            if (!ALLOWED_ON_ERROR_KEYS.has(k)) {
                                errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' onError has unknown property '${k}' (allowed: ${Array.from(ALLOWED_ON_ERROR_KEYS).join(', ')})`);
                            }
                        }
                        if (a.onError.event !== undefined) {
                            const errEv = a.onError.event;
                            if (typeof errEv !== 'string' || !errEv.trim()) {
                                errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' onError.event must be a non-empty string`);
                            } else if (errEv === 'suspend' && (t.to === 'COMPLETED' || t.to === 'CANCELLED' || customTerminals.has(t.to))) {
                                errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' cannot use onError.event 'suspend' when target state is terminal '${t.to}'`);
                            } else if (errEv !== 'suspend' && !transitions.some((tr) => tr && tr.event === errEv && (tr.from === t.to || tr.from === '*'))) {
                                errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' onError.event '${errEv}' is not defined from target state '${t.to}'`);
                            }
                        }
                        if (a.onError.metaKey !== undefined) {
                            if (!isSafeKeyName(a.onError.metaKey)) {
                                errors.push(`${pname}: transition '${t.event || '?'}' peer_rpc_with_callback action '${a.method}' has invalid or reserved onError.metaKey '${String(a.onError.metaKey)}'`);
                            }
                        }
                    }
                }
                continue;
            }
            if (checkMethodExistence && !hasOwn(methodIndex, a.method)) {
                errors.push(`${pname}: transition '${t.event || '?'}' action method '${a.method}' is not a registered API method`);
            }
            for (const pv of metaVarsInCondition(a.params)) {
                if (!fieldKeys.has(pv) && !ruleTransientSet.has(pv)) {
                    warnings.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' params reference instance.meta.${pv} with no declared meta_field — ensure '${pv}' is supplied before this transition`);
                }
            }
        }
    }

    // 5 — state-graph well-formedness. Instances are created in the system-initial state
    //     DRAFT (entities.js), so the machine must be able to LEAVE DRAFT, and a transition
    //     firing from a state unreachable from DRAFT can never run (a dead branch — a
    //     generated profile's most common structural mistake after method wiring).
    const reachable = new Set();
    if (transitions.length) {
        const INITIAL = 'DRAFT';
        if (!transitions.some((t) => t && t.from === INITIAL)) {
            errors.push(`${pname}: no transition leaves the initial state ${INITIAL} — every instance is stuck on create`);
        }
        reachable.add(INITIAL);
        for (let grew = true; grew;) {
            grew = false;
            for (const t of transitions) {
                if (t && t.from != null && (reachable.has(t.from) || t.from === '*') && t.to != null && !reachable.has(t.to)) {
                    reachable.add(t.to);
                    grew = true;
                }
            }
        }
        const deadFrom = new Set();
        for (const t of transitions) {
            if (t && t.from != null && t.from !== INITIAL && t.from !== '*' && !reachable.has(t.from) && !deadFrom.has(t.from)) {
                deadFrom.add(t.from);
                warnings.push(`${pname}: state '${t.from}' is unreachable from ${INITIAL} — its transitions are dead branches`);
            }
        }
    }

    // 6 — action policy (optional). When the caller supplies an allow-list (e.g. the
    //     submitter's permitted methods — mirrors the workflow H6 footprint pre-check), every
    //     TASK action method must be within it, so an AI-submission lane can reject an
    //     out-of-policy profile BEFORE activation. No allow-list ⇒ no check (back-compat).
    const allow = options && options.allowedActions;
    const allowSet = allow ? (allow instanceof Set ? allow : new Set(Array.isArray(allow) ? allow : [])) : null;
    if (allowSet) {
        for (const t of transitions) {
            for (const a of (Array.isArray(t && t.actions) ? t.actions : [])) {
                if (!a || a.type === 'workflow' || a.kind === 'barrier_checkin' || a.type === 'barrier_checkin') continue;
                if (typeof a.method === 'string' && a.method && !allowSet.has(a.method)) {
                    errors.push(`${pname}: transition '${t.event || '?'}' action '${a.method}' is not in the allowed-action policy`);
                }
            }
        }
    }

    // 7 — task egress (optional). The Router dispatches a transition's `_tasks` ONLY to
    //     targets in its task whitelist, and the default whitelist ships with exactly two
    //     entries (notification, gateway). Everything else is dropped — **after** the
    //     transition already returned 200 with a clean history, with only a console.warn
    //     on the server. So "the state machine drives a business action" fails silently
    //     on the very first attempt, and the caller cannot even see what was dispatched
    //     (the Router deletes `_tasks` from the response before sending it).
    //     Moving that into an activation-time error is the whole point of this rule.
    //     Mirrors handlers/tasks.js dispatchOne EXACTLY, including both '*' wildcards —
    //     drift here would either wave through a task the Router drops, or block a
    //     profile that actually works. No whitelist supplied ⇒ no check (back-compat,
    //     and the caller cannot always read it — see profile.js).
    //     (docs/feedback/done/fulfillment-actions-have-no-business-egress.md §五.2)
    const wl = options && options.taskWhitelist;
    if (wl && typeof wl === 'object') {
        const SOURCE = 'fulfillment';   // _tasks are dispatched with sourceService = this service
        for (const t of transitions) {
            for (const a of (Array.isArray(t && t.actions) ? t.actions : [])) {
                if (!a || a.type === 'workflow' || a.kind === 'peer_rpc_with_callback' || a.type === 'peer_rpc_with_callback' || a.kind === 'barrier_checkin' || a.type === 'barrier_checkin') continue;
                if (typeof a.method !== 'string' || !a.method) continue;   // rule 4 already errored
                // Same derivation the runtime uses (instance.js): explicit service, else the
                // method's namespace.
                const target = a.service || a.method.split('.')[0];
                const where = `${pname}: transition '${t.event || '?'}' action '${a.method}'`;
                const rule = hasOwn(wl, target) ? wl[target] : null;
                if (!rule) {
                    errors.push(`${where} dispatches to service '${target}', which is not in the Router task whitelist — the _task is dropped at runtime AFTER the transition returns 200 (silently). Add it via setting.task.update (read-modify-write: setting.task.get replaces the WHOLE map).`);
                    continue;
                }
                const allowFrom = Array.isArray(rule.allowFrom) ? rule.allowFrom : [];
                if (!allowFrom.includes('*') && !allowFrom.includes(SOURCE)) {
                    errors.push(`${where} targets '${target}', but the Router task whitelist does not allow '${SOURCE}' as a source for it (allowFrom: ${JSON.stringify(allowFrom)}) — the _task is dropped silently at runtime.`);
                    continue;
                }
                const allowMethods = Array.isArray(rule.allowMethods) ? rule.allowMethods : [];
                if (!allowMethods.includes('*') && !allowMethods.includes(a.method)) {
                    errors.push(`${where} is not in the Router task whitelist's allowMethods for '${target}' (${JSON.stringify(allowMethods)}) — the _task is dropped silently at runtime.`);
                }
            }
        }
    }

    // 8 — stateTtls validation: every state key in profile.stateTtls must declare a positive
    //     ttlMs and an event that actually exists as an outgoing transition from that state.
    const stateTtls = profile && profile.stateTtls;
    if (stateTtls !== undefined && stateTtls !== null) {
        if (typeof stateTtls !== 'object' || Array.isArray(stateTtls)) {
            errors.push(`${pname}: stateTtls must be an object mapping state names to { ttlMs, event, reason? }`);
        } else {
            for (const [st, spec] of Object.entries(stateTtls)) {
                if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
                    errors.push(`${pname}: stateTtls['${st}'] must be an object { ttlMs, event }`);
                    continue;
                }
                if (typeof spec.ttlMs !== 'number' || !Number.isFinite(spec.ttlMs) || spec.ttlMs <= 0) {
                    errors.push(`${pname}: stateTtls['${st}'].ttlMs must be a positive number (epoch ms duration)`);
                }
                if (typeof spec.event !== 'string' || !spec.event) {
                    errors.push(`${pname}: stateTtls['${st}'].event must be a non-empty transition event string`);
                } else if (!transitions.some((t) => t && (t.from === st || t.from === '*') && t.event === spec.event)) {
                    errors.push(`${pname}: stateTtls['${st}'] fires event '${spec.event}', which is not defined from state '${st}' in transitions`);
                }
            }
        }
    }

    // 9a — transition.evidence schema + meta_fields coupling check.
    for (const t of transitions) {
        if (!t || t.evidence === undefined || t.evidence === null) continue;
        const ev = t.evidence;
        const where = `${pname}: transition '${t.event || '?'}' evidence`;
        if (typeof ev !== 'object' || Array.isArray(ev)) {
            errors.push(`${where} must be an object`);
            continue;
        }
        for (const k of Object.keys(ev)) {
            if (!ALLOWED_EVIDENCE_KEYS.has(k)) {
                errors.push(`${where} has unknown property '${k}' (allowed: ${Array.from(ALLOWED_EVIDENCE_KEYS).join(', ')})`);
            }
        }
        for (const boolKey of ['rejectMasked', 'rejectLoopbackUrls']) {
            if (ev[boolKey] !== undefined && typeof ev[boolKey] !== 'boolean') {
                errors.push(`${where}.${boolKey} must be a boolean`);
            }
        }
        if (ev.requiredFields !== undefined) {
            if (!Array.isArray(ev.requiredFields) || ev.requiredFields.some((f) => typeof f !== 'string' || !f.trim())) {
                errors.push(`${where}.requiredFields must be an array of non-empty field paths`);
            } else {
                for (const f of ev.requiredFields) {
                    const head = f.trim().split('.')[0];
                    if (head && !fieldKeys.has(head)) {
                        warnings.push(`${where} requires '${f}' with no declared meta_field '${head}' — ensure it is supplied via metaUpdate`);
                    }
                }
            }
        }
        for (const numKey of ['minRows', 'minBytes']) {
            if (ev[numKey] === undefined || ev[numKey] === null) continue;
            const v = ev[numKey];
            if (typeof v === 'number') {
                if (!Number.isFinite(v) || v <= 0) errors.push(`${where}.${numKey} must be a positive number`);
            } else if (typeof v === 'object' && !Array.isArray(v)) {
                const entries = Object.entries(v);
                if (entries.length === 0) {
                    errors.push(`${where}.${numKey} map must not be empty`);
                }
                for (const [k, min] of entries) {
                    if (typeof min !== 'number' || !Number.isFinite(min) || min <= 0) {
                        errors.push(`${where}.${numKey}['${k}'] must be a positive number`);
                    }
                }
            } else {
                errors.push(`${where}.${numKey} must be a positive number or field→number map`);
            }
        }
    }

    // 12 — transition.prepare validation (v1.8 rule-selected pre-execution & transientKeys)
    const laneAcquireStatesSet = new Set(
        isPlainObject(profile && profile.concurrency)
        && isPlainObject(profile.concurrency.lane)
        && Array.isArray(profile.concurrency.lane.acquireOnStates)
            ? profile.concurrency.lane.acquireOnStates.filter((s) => typeof s === 'string')
            : []
    );
    for (const t of transitions) {
        if (!t || t.prepare === undefined || t.prepare === null) continue;
        const prep = t.prepare;
        const wherePrep = `${pname}: transition '${t.event || '?'}' prepare`;
        if (!isPlainObject(prep)) {
            errors.push(`${wherePrep} must be an object`);
            continue;
        }
        for (const k of Object.keys(prep)) {
            if (!ALLOWED_PREPARE_KEYS.has(k)) {
                errors.push(`${wherePrep} has unknown property '${k}' (allowed: ${Array.from(ALLOWED_PREPARE_KEYS).join(', ')})`);
            }
        }
        const fullPrepMethod = resolveFullMethodName(prep);
        if (!fullPrepMethod) {
            errors.push(`${wherePrep} requires a valid 'method' (and optional 'service')`);
        } else {
            if (FORBIDDEN_PREPARE_METHODS.has(fullPrepMethod)) {
                errors.push(`${wherePrep} cannot invoke '${fullPrepMethod}' inside transition lock (self-reentrant deadlock risk)`);
            } else if (checkMethodExistence && !hasOwn(methodIndex, fullPrepMethod)) {
                errors.push(`${wherePrep} method '${fullPrepMethod}' is not a registered API method`);
            }
            if (allowSet && !allowSet.has(fullPrepMethod)) {
                errors.push(`${wherePrep} method '${fullPrepMethod}' is not in the allowed-action policy`);
            }
        }
        if (prep.timeoutMs !== undefined) {
            if (typeof prep.timeoutMs !== 'number' || !Number.isFinite(prep.timeoutMs) || prep.timeoutMs <= 0 || prep.timeoutMs > MAX_PREPARE_TIMEOUT_MS) {
                errors.push(`${wherePrep}.timeoutMs must be a positive number <= ${MAX_PREPARE_TIMEOUT_MS}`);
            }
        }
        if (prep.params !== undefined && !isPlainObject(prep.params)) {
            errors.push(`${wherePrep}.params must be an object`);
        }
        const transientSet = new Set();
        if (prep.transientKeys !== undefined) {
            if (!Array.isArray(prep.transientKeys)) {
                errors.push(`${wherePrep}.transientKeys must be an array of safe key names`);
            } else {
                for (const tk of prep.transientKeys) {
                    if (!isSafeKeyName(tk)) {
                        errors.push(`${wherePrep}.transientKeys contains invalid or reserved key '${String(tk)}'`);
                    } else {
                        transientSet.add(tk);
                    }
                }
            }
        }
        if (transientSet.size > 0) {
            // Must not overlap evidence.requiredFields on the same transition
            if (isPlainObject(t.evidence) && Array.isArray(t.evidence.requiredFields)) {
                for (const rf of t.evidence.requiredFields) {
                    if (typeof rf !== 'string') continue;
                    const head = rf.trim().split('.')[0];
                    if (transientSet.has(head)) {
                        errors.push(`${wherePrep}.transientKeys '${head}' conflicts with evidence.requiredFields '${rf}' — transient keys are stripped before persistence`);
                    }
                }
            }
            // Actions consuming transientKeys must NOT persist (barrier_checkin), delay (delayMs/notBefore), or park on a shared lane
            const ruleActions = Array.isArray(t.actions) ? t.actions : [];
            for (const a of ruleActions) {
                if (!a || typeof a !== 'object') continue;
                const isBarrierCheckin = a.kind === 'barrier_checkin' || a.type === 'barrier_checkin';
                const consumed = new Set();
                if (typeof a.paramsFromMeta === 'string' && transientSet.has(a.paramsFromMeta)) {
                    consumed.add(a.paramsFromMeta);
                }
                collectConsumedTransientKeys(a.params, transientSet, consumed);
                collectConsumedTransientKeys(a.barrierKey, transientSet, consumed);
                collectConsumedTransientKeys(a.itemId, transientSet, consumed);
                collectConsumedTransientKeys(a.result, transientSet, consumed);
                if (consumed.size > 0) {
                    const consumedList = Array.from(consumed).join(', ');
                    if (isBarrierCheckin) {
                        errors.push(
                            `${wherePrep}: action 'barrier_checkin' consumes transient key(s) [${consumedList}] — barrier check-in payloads are persisted to Redis and parent meta`
                        );
                    } else {
                        const hasDelay = (a.delayMs !== undefined && a.delayMs !== 0) || a.notBefore !== undefined;
                        if (hasDelay) {
                            errors.push(
                                `${wherePrep}: action '${a.method || a.kind || 'action'}' consumes transient key(s) [${consumedList}] and must not declare delayMs or notBefore`
                            );
                        }
                        if (laneAcquireStatesSet.has(t.to)) {
                            errors.push(
                                `${wherePrep}: action '${a.method || a.kind || 'action'}' consumes transient key(s) [${consumedList}] on lane-acquired target state '${t.to}' — queued lane hops strip transient keys before dispatch`
                            );
                        }
                    }
                }
            }
            // Target state must declare stateTtls as crash-recovery safety net
            if (!isPlainObject(stateTtls) || !isPlainObject(stateTtls[t.to])) {
                errors.push(`${wherePrep} declares transientKeys, so target state '${t.to}' must configure stateTtls as a crash-recovery safety net`);
            }
        }
        if (prep.onError !== undefined) {
            if (!isPlainObject(prep.onError)) {
                errors.push(`${wherePrep}.onError must be an object`);
            } else {
                for (const k of Object.keys(prep.onError)) {
                    if (!ALLOWED_ON_ERROR_KEYS.has(k)) {
                        errors.push(`${wherePrep}.onError has unknown property '${k}' (allowed: ${Array.from(ALLOWED_ON_ERROR_KEYS).join(', ')})`);
                    }
                }
                if (prep.onError.metaKey !== undefined && !isSafeKeyName(prep.onError.metaKey)) {
                    errors.push(`${wherePrep}.onError has invalid or reserved metaKey '${String(prep.onError.metaKey)}'`);
                }
                if (prep.onError.reasonCode !== undefined && (typeof prep.onError.reasonCode !== 'string' || !prep.onError.reasonCode.trim() || prep.onError.reasonCode.length > 64)) {
                    errors.push(`${wherePrep}.onError.reasonCode must be a non-empty string (<= 64 chars)`);
                }
                if (prep.onError.event !== undefined) {
                    const errEv = prep.onError.event;
                    if (typeof errEv !== 'string' || !errEv.trim()) {
                        errors.push(`${wherePrep}.onError.event must be a non-empty string`);
                    } else if (errEv === 'suspend') {
                        if (t.from === 'COMPLETED' || t.from === 'CANCELLED' || customTerminals.has(t.from)) {
                            errors.push(`${wherePrep}.onError.event cannot be 'suspend' from terminal state '${t.from}'`);
                        }
                    } else if (t.from === '*') {
                        for (const st of reachable) {
                            if (st === 'COMPLETED' || st === 'CANCELLED' || customTerminals.has(st)) continue;
                            if (!transitions.some((tr) => tr && tr.event === errEv && (tr.from === st || tr.from === '*'))) {
                                errors.push(`${wherePrep}.onError.event '${errEv}' is not defined from reachable state '${st}' (transition uses wildcard from '*')`);
                            }
                        }
                    } else if (!transitions.some((tr) => tr && tr.event === errEv && (tr.from === t.from || tr.from === '*'))) {
                        errors.push(`${wherePrep}.onError.event '${errEv}' is not defined from source state '${t.from}'`);
                    }
                }
            }
        }
    }

    // 13 — profile.concurrency validation (v1.8 activeKey & cross-profile shared resource lane)
    const concurrency = profile && profile.concurrency;
    if (concurrency !== undefined && concurrency !== null) {
        const whereConc = `${pname}: concurrency`;
        if (!isPlainObject(concurrency)) {
            errors.push(`${whereConc} must be an object`);
        } else {
            for (const k of Object.keys(concurrency)) {
                if (!ALLOWED_CONCURRENCY_KEYS.has(k)) {
                    errors.push(`${whereConc} has unknown property '${k}' (allowed: ${Array.from(ALLOWED_CONCURRENCY_KEYS).join(', ')})`);
                }
            }
            if (concurrency.activeKey !== undefined) {
                const okAk = (typeof concurrency.activeKey === 'string' && concurrency.activeKey.trim().length > 0)
                    || (isPlainObject(concurrency.activeKey) && Object.keys(concurrency.activeKey).length > 0);
                if (!okAk) {
                    errors.push(`${whereConc}.activeKey must be a non-empty string or JsonLogic object`);
                }
            }
            if (concurrency.activeRejectMessage !== undefined && (typeof concurrency.activeRejectMessage !== 'string' || !concurrency.activeRejectMessage.trim())) {
                errors.push(`${whereConc}.activeRejectMessage must be a non-empty string`);
            }
            if (concurrency.lane !== undefined && concurrency.lane !== null) {
                const lane = concurrency.lane;
                const whereLane = `${whereConc}.lane`;
                if (!isPlainObject(lane)) {
                    errors.push(`${whereLane} must be an object`);
                } else {
                    for (const k of Object.keys(lane)) {
                        if (!ALLOWED_LANE_KEYS.has(k)) {
                            errors.push(`${whereLane} has unknown property '${k}' (allowed: ${Array.from(ALLOWED_LANE_KEYS).join(', ')})`);
                        }
                    }
                    if (typeof lane.namespace !== 'string' || !LANE_NAMESPACE_RE.test(lane.namespace)) {
                        errors.push(`${whereLane}.namespace '${String(lane.namespace || '')}' must match ${LANE_NAMESPACE_RE}`);
                    }
                    const okScope = (typeof lane.scope === 'string' && lane.scope.trim().length > 0)
                        || (isPlainObject(lane.scope) && Object.keys(lane.scope).length > 0);
                    if (!okScope) {
                        errors.push(`${whereLane}.scope must be a non-empty string or JsonLogic object`);
                    }
                    if (!Array.isArray(lane.acquireOnStates) || lane.acquireOnStates.length === 0 || lane.acquireOnStates.some((s) => typeof s !== 'string' || !s.trim())) {
                        errors.push(`${whereLane}.acquireOnStates must be a non-empty array of state names`);
                    } else {
                        for (const st of lane.acquireOnStates) {
                            const isTerm = st === 'COMPLETED' || st === 'CANCELLED' || customTerminals.has(st);
                            if (isTerm) {
                                errors.push(`${whereLane}.acquireOnStates state '${st}' cannot be a terminal state`);
                            } else if (!reachable.has(st)) {
                                errors.push(`${whereLane}.acquireOnStates state '${st}' is not reachable from DRAFT`);
                            }
                        }
                    }
                    if (lane.maxConcurrent !== undefined) {
                        if (!Number.isInteger(lane.maxConcurrent) || lane.maxConcurrent < 1 || lane.maxConcurrent > MAX_LANE_CONCURRENT) {
                            errors.push(`${whereLane}.maxConcurrent must be an integer in [1, ${MAX_LANE_CONCURRENT}]`);
                        }
                    }
                    if (lane.minIntervalMs !== undefined) {
                        if (typeof lane.minIntervalMs !== 'number' || !Number.isFinite(lane.minIntervalMs) || lane.minIntervalMs < 0 || lane.minIntervalMs > MAX_LANE_MIN_INTERVAL_MS) {
                            errors.push(`${whereLane}.minIntervalMs must be a number in [0, ${MAX_LANE_MIN_INTERVAL_MS}]`);
                        }
                    }
                    for (const durKey of ['maxHoldMs', 'queueTimeoutMs']) {
                        if (lane[durKey] !== undefined) {
                            if (typeof lane[durKey] !== 'number' || !Number.isFinite(lane[durKey]) || lane[durKey] <= 0 || lane[durKey] > MAX_ACTION_DELAY_MS) {
                                errors.push(`${whereLane}.${durKey} must be a positive number <= ${MAX_ACTION_DELAY_MS}`);
                            }
                        }
                    }
                    for (const codeListKey of ['releaseOnSuspendCodes', 'cascadeSuspendCodes']) {
                        if (lane[codeListKey] !== undefined) {
                            if (!Array.isArray(lane[codeListKey]) || lane[codeListKey].some((c) => typeof c !== 'string' || !c.trim())) {
                                errors.push(`${whereLane}.${codeListKey} must be an array of non-empty reasonCode strings`);
                            }
                        }
                    }
                    if (lane.onQueueTimeout !== undefined) {
                        if (!isPlainObject(lane.onQueueTimeout)) {
                            errors.push(`${whereLane}.onQueueTimeout must be an object`);
                        } else if (lane.onQueueTimeout.event !== undefined) {
                            const qtEv = lane.onQueueTimeout.event;
                            if (typeof qtEv !== 'string' || !qtEv.trim()) {
                                errors.push(`${whereLane}.onQueueTimeout.event must be a non-empty string`);
                            } else if (qtEv !== 'suspend' && Array.isArray(lane.acquireOnStates)) {
                                for (const st of lane.acquireOnStates) {
                                    if (typeof st !== 'string') continue;
                                    if (!transitions.some((tr) => tr && tr.event === qtEv && (tr.from === st || tr.from === '*'))) {
                                        errors.push(`${whereLane}.onQueueTimeout.event '${qtEv}' is not defined from acquireOnStates state '${st}'`);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 14 — profile.assistPolicy validation (v1.8 deterministic triage & bounded auto-resume)
    const assistPolicy = profile && profile.assistPolicy;
    if (assistPolicy !== undefined && assistPolicy !== null) {
        const whereAp = `${pname}: assistPolicy`;
        if (!isPlainObject(assistPolicy)) {
            errors.push(`${whereAp} must be an object`);
        } else {
            for (const k of Object.keys(assistPolicy)) {
                if (!ALLOWED_ASSIST_POLICY_KEYS.has(k)) {
                    errors.push(`${whereAp} has unknown property '${k}' (allowed: ${Array.from(ALLOWED_ASSIST_POLICY_KEYS).join(', ')})`);
                }
            }
            let effMaxAuto = 2;
            if (assistPolicy.maxAutoResumes !== undefined) {
                if (!Number.isInteger(assistPolicy.maxAutoResumes) || assistPolicy.maxAutoResumes < 1 || assistPolicy.maxAutoResumes > 5) {
                    errors.push(`${whereAp}.maxAutoResumes must be an integer in [1, 5]`);
                } else {
                    effMaxAuto = assistPolicy.maxAutoResumes;
                }
            }
            if (assistPolicy.resetOnManualResume !== undefined && typeof assistPolicy.resetOnManualResume !== 'boolean') {
                errors.push(`${whereAp}.resetOnManualResume must be a boolean`);
            }
            const forbiddenAutoStates = new Set(['COMPLETED', 'CANCELLED', ...customTerminals, ...nonRepeatableStates]);
            if (assistPolicy.neverAutoResumeFromStates !== undefined) {
                if (!Array.isArray(assistPolicy.neverAutoResumeFromStates) || assistPolicy.neverAutoResumeFromStates.some((s) => typeof s !== 'string' || !s.trim())) {
                    errors.push(`${whereAp}.neverAutoResumeFromStates must be an array of state names`);
                } else {
                    for (const st of assistPolicy.neverAutoResumeFromStates) {
                        if (!graphStates.has(st)) {
                            errors.push(`${whereAp}.neverAutoResumeFromStates references unknown state '${st}'`);
                        }
                        forbiddenAutoStates.add(st);
                    }
                }
            }
            if (!Array.isArray(assistPolicy.rules)) {
                errors.push(`${whereAp}.rules must be an array`);
            } else {
                const eligibleStates = Array.from(graphStates).filter((st) => !forbiddenAutoStates.has(st));
                assistPolicy.rules.forEach((rule, idx) => {
                    const whereRule = `${whereAp}.rules[${idx}]`;
                    if (!isPlainObject(rule)) {
                        errors.push(`${whereRule} must be an object`);
                        return;
                    }
                    for (const k of Object.keys(rule)) {
                        if (!ALLOWED_ASSIST_RULE_KEYS.has(k)) {
                            errors.push(`${whereRule} has unknown property '${k}' (allowed: ${Array.from(ALLOWED_ASSIST_RULE_KEYS).join(', ')})`);
                        }
                    }
                    const hasCodes = Array.isArray(rule.whenReasonCodeIn) && rule.whenReasonCodeIn.length > 0 && rule.whenReasonCodeIn.every((c) => typeof c === 'string' && c.trim());
                    const hasCond = isPlainObject(rule.condition) && Object.keys(rule.condition).length > 0;
                    if (!hasCodes && !hasCond) {
                        errors.push(`${whereRule} must declare a non-empty whenReasonCodeIn array or JsonLogic condition`);
                    }
                    if (rule.disposition !== 'auto_resume' && rule.disposition !== 'hold') {
                        errors.push(`${whereRule}.disposition must be 'auto_resume' or 'hold'`);
                        return;
                    }
                    if (rule.disposition === 'auto_resume') {
                        if (typeof rule.delayMs !== 'number' || !Number.isFinite(rule.delayMs) || rule.delayMs < MIN_ASSIST_DELAY_MS || rule.delayMs > MAX_ASSIST_DELAY_MS) {
                            errors.push(`${whereRule}.delayMs must be a number in [${MIN_ASSIST_DELAY_MS}, ${MAX_ASSIST_DELAY_MS}]`);
                        }
                        if (rule.maxAttempts !== undefined) {
                            if (!Number.isInteger(rule.maxAttempts) || rule.maxAttempts < 1 || rule.maxAttempts > effMaxAuto) {
                                errors.push(`${whereRule}.maxAttempts must be an integer in [1, ${effMaxAuto}]`);
                            }
                        }
                        if (rule.resolution !== undefined && typeof rule.resolution !== 'string') {
                            errors.push(`${whereRule}.resolution must be a string`);
                        }
                        if (typeof rule.resumeEvent !== 'string' || !rule.resumeEvent.trim()) {
                            errors.push(`${whereRule}.resumeEvent is required for disposition 'auto_resume'`);
                        } else {
                            const rev = rule.resumeEvent.trim();
                            const definedFromEligible = eligibleStates.some((st) =>
                                transitions.some((tr) => tr && tr.event === rev && (tr.from === st || tr.from === '*'))
                            );
                            if (!definedFromEligible) {
                                errors.push(`${whereRule}.resumeEvent '${rev}' is not defined from any state eligible for auto-resume`);
                            }
                        }
                    }
                });
            }
        }
    }

    // 9b — state case-drift guard: prevents split terminal states (e.g. 'completed' vs 'COMPLETED')
    //     observed in live multi-agent RPA profiles (2026-11-07 audit).
    const allStates = new Set();
    for (const t of transitions) {
        if (t && typeof t.from === 'string' && t.from && t.from !== '*') allStates.add(t.from);
        if (t && typeof t.to === 'string' && t.to) allStates.add(t.to);
    }
    if (stateTtls && typeof stateTtls === 'object' && !Array.isArray(stateTtls)) {
        for (const st of Object.keys(stateTtls)) {
            if (st) allStates.add(st);
        }
    }
    if (isPlainObject(stateGuards)) {
        for (const st of Object.keys(stateGuards)) {
            if (st) allStates.add(st);
        }
    }
    const byUpper = new Map();
    for (const s of allStates) {
        const up = s.toUpperCase();
        if (!byUpper.has(up)) byUpper.set(up, []);
        byUpper.get(up).push(s);
        if (/[a-z]/.test(s)) {
            warnings.push(`${pname}: state '${s}' contains lowercase characters — SOLO convention is UPPER_SNAKE_CASE (e.g. '${up}')`);
        }
    }
    for (const [up, variants] of byUpper.entries()) {
        if (variants.length > 1) {
            errors.push(`${pname}: conflicting state casing for '${up}': [${variants.join(', ')}] — state machine will split into divergent states`);
        }
    }

    return { errors, warnings };
}

module.exports = {
    lintProfile,
    buildMethodIndex,
    metaVarsInCondition,
    collectConditionMetaKeys,
    isSafeMetaSourceMethod,
    normalizeIdPrefix,
    ID_PREFIX_RE,
    READ_ONLY_SOURCE_SUFFIXES,
    FORBIDDEN_SOURCE_SERVICES,
};
