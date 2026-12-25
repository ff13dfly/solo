/**
 * Fulfillment profile linter — transition, meta-source & graph validators
 * (`api/apps/fulfillment/logic/lint-rules.js`).
 *
 * Extracted from `lint.js` to keep profile static validation modular and readable.
 * Covers Rules 1–11 & 15:
 *   - Sourced `meta_fields` (`service.method` safety & `checkPickPath`)
 *   - `stateGuards` & `state_meta` consistency
 *   - Transition `condition` key-coupling & `actions[]` (`task`, `peer_rpc_with_callback`, `barrier_checkin`, `once`/`onceKey`, `delayMs`/`notBefore`/`timeoutMs`)
 *   - State-graph reachability from `DRAFT`, `allowedActions`, `taskWhitelist` egress, `stateTtls`, `evidence`, and state casing drift.
 */

const { checkPickPath } = require('../../../library/contract');
const clock = require('../../../library/clock');

const MAX_ACTION_DELAY_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_TASK_TIMEOUT_MS = 1000;
const MAX_TASK_TIMEOUT_MS = 120000;
const META_VAR_PREFIX = 'instance.meta.';
const ID_PREFIX_RE = /^FL(-[A-Z0-9]{2,6})?$/;
const ONCE_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_META_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SENSITIVE_META_KEY_RE = /^callback_?token$/i;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_EVIDENCE_KEYS = new Set(['requiredFields', 'rejectMasked', 'rejectLoopbackUrls', 'minRows', 'minBytes']);
const ALLOWED_STATE_GUARD_KEYS = new Set(['terminal', 'nonRepeatable']);
const ALLOWED_ON_ERROR_KEYS = new Set(['event', 'reasonCode', 'metaKey']);
const BARRIER_OUTCOMES = new Set(['DONE', 'FAILED', 'SKIPPED']);
const READ_ONLY_SOURCE_SUFFIXES = new Set(['get', 'list', 'query', 'search', 'count', 'resolve', 'info']);
const FORBIDDEN_SOURCE_SERVICES = new Set(['user', 'admin', 'administrator', 'setting', 'system']);
const METHOD_SEGMENT_RE = /^[a-z][a-z0-9_-]*$/i;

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

function addMetaKey(p, out) {
    if (typeof p === 'string' && p.startsWith(META_VAR_PREFIX)) {
        const key = p.slice(META_VAR_PREFIX.length).split('.')[0];
        if (key) out.add(key);
    }
}

function stringLeaves(v, acc = []) {
    if (typeof v === 'string') acc.push(v);
    else if (Array.isArray(v)) v.forEach((x) => stringLeaves(x, acc));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => stringLeaves(x, acc));
    return acc;
}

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

function lintSourcedMetaFields({ pname, metaFields, fieldKeys, methodIndex, checkMethodExistence, errors, warnings }) {
    for (const f of metaFields) {
        if (!f || !f.source) continue;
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
        for (const pv of metaVarsInCondition(s.params)) {
            if (!fieldKeys.has(pv)) {
                warnings.push(`${pname}: meta_field '${f.key}' source params reference instance.meta.${pv} with no declared meta_field — ensure '${pv}' is populated before this fetch`);
            }
        }
    }
}

function lintStateGuardsAndMeta({ pname, profile, graphStates, errors, warnings }) {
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
    return { stateGuards, customTerminals, nonRepeatableStates };
}

function lintTransitionConditionsAndActions({
    pname,
    transitions,
    metaFields,
    fieldKeys,
    methodIndex,
    checkMethodExistence,
    customTerminals,
    errors,
    warnings,
}) {
    for (const t of transitions) {
        if (!t) continue;
        const vars = metaVarsInCondition(t.condition);
        for (const v of vars) {
            if (!fieldKeys.has(v)) {
                warnings.push(`${pname}: transition '${t.event || '?'}' reads instance.meta.${v} with no declared meta_field — ensure '${v}' is supplied via metaUpdate/instance.update`);
                continue;
            }
            const mf = metaFields.find((f) => f && f.key === v);
            if (mf && !mf.source) {
                warnings.push(`${pname}: transition '${t.event || '?'}' reads instance.meta.${v}, but meta_field '${v}' has no source — its value must be supplied via metaUpdate/instance.update (not auto-fetched)`);
            }
        }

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
}

function lintGraphEgressTtlsAndEvidence({ pname, profile, transitions, fieldKeys, options, errors, warnings }) {
    // 5 — state-graph well-formedness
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

    // 6 — action policy (optional)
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

    // 7 — task egress (optional)
    const wl = options && options.taskWhitelist;
    if (wl && typeof wl === 'object') {
        const SOURCE = 'fulfillment';
        for (const t of transitions) {
            for (const a of (Array.isArray(t && t.actions) ? t.actions : [])) {
                if (!a || a.type === 'workflow' || a.kind === 'peer_rpc_with_callback' || a.type === 'peer_rpc_with_callback' || a.kind === 'barrier_checkin' || a.type === 'barrier_checkin') continue;
                if (typeof a.method !== 'string' || !a.method) continue;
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

    // 8 — stateTtls validation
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

    // 9a — transition.evidence schema + meta_fields coupling check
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

    return { reachable, allowSet, stateTtls };
}

module.exports = {
    MAX_ACTION_DELAY_MS,
    ID_PREFIX_RE,
    ALLOWED_ON_ERROR_KEYS,
    READ_ONLY_SOURCE_SUFFIXES,
    FORBIDDEN_SOURCE_SERVICES,
    hasOwn,
    isPlainObject,
    isSafeKeyName,
    normalizeIdPrefix,
    resolveFullMethodName,
    isSafeMetaSourceMethod,
    buildMethodIndex,
    metaVarsInCondition,
    collectConsumedTransientKeys,
    collectConditionMetaKeys,
    lintSourcedMetaFields,
    lintStateGuardsAndMeta,
    lintTransitionConditionsAndActions,
    lintGraphEgressTtlsAndEvidence,
};
