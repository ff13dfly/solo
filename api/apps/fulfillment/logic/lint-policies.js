/**
 * Fulfillment profile linter — v1.8 prepare, concurrency/lane, assistPolicy & state-casing validators
 * (`api/apps/fulfillment/logic/lint-policies.js`).
 *
 * Extracted from `lint.js` to keep profile policy validation cohesive (Rules 9b, 12, 13, 14).
 */

const {
    MAX_ACTION_DELAY_MS,
    ALLOWED_ON_ERROR_KEYS,
    hasOwn,
    isPlainObject,
    isSafeKeyName,
    resolveFullMethodName,
    collectConsumedTransientKeys,
} = require('./lint-rules');

const MAX_PREPARE_TIMEOUT_MS = 8000;
const MAX_LANE_CONCURRENT = 32;
const MAX_LANE_MIN_INTERVAL_MS = 3600000;
const MIN_ASSIST_DELAY_MS = 1000;
const MAX_ASSIST_DELAY_MS = 86400000;
const LANE_NAMESPACE_RE = /^[a-z][a-z0-9_]{0,63}$/;

const ALLOWED_CONCURRENCY_KEYS = new Set(['activeKey', 'activeRejectMessage', 'lane']);
const ALLOWED_LANE_KEYS = new Set([
    'namespace', 'scope', 'acquireOnStates', 'maxConcurrent', 'minIntervalMs',
    'maxHoldMs', 'queueTimeoutMs', 'onQueueTimeout', 'releaseOnSuspendCodes', 'cascadeSuspendCodes',
]);
const ALLOWED_ASSIST_POLICY_KEYS = new Set(['maxAutoResumes', 'resetOnManualResume', 'neverAutoResumeFromStates', 'rules']);
const ALLOWED_ASSIST_RULE_KEYS = new Set(['whenReasonCodeIn', 'condition', 'disposition', 'delayMs', 'resumeEvent', 'maxAttempts', 'resolution']);
const ALLOWED_PREPARE_KEYS = new Set(['service', 'method', 'params', 'timeoutMs', 'transientKeys', 'onError']);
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

function lintTransitionPrepare({
    pname,
    profile,
    transitions,
    methodIndex,
    checkMethodExistence,
    allowSet,
    stateTtls,
    customTerminals,
    reachable,
    errors,
}) {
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
            if (isPlainObject(t.evidence) && Array.isArray(t.evidence.requiredFields)) {
                for (const rf of t.evidence.requiredFields) {
                    if (typeof rf !== 'string') continue;
                    const head = rf.trim().split('.')[0];
                    if (transientSet.has(head)) {
                        errors.push(`${wherePrep}.transientKeys '${head}' conflicts with evidence.requiredFields '${rf}' — transient keys are stripped before persistence`);
                    }
                }
            }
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
}

function lintConcurrencyAndAssist({
    pname,
    profile,
    transitions,
    graphStates,
    customTerminals,
    nonRepeatableStates,
    reachable,
    errors,
}) {
    // 13 — profile.concurrency validation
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

    // 14 — profile.assistPolicy validation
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
}

function lintStateCaseDrift({ pname, transitions, stateTtls, stateGuards, errors, warnings }) {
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
}

module.exports = {
    lintTransitionPrepare,
    lintConcurrencyAndAssist,
    lintStateCaseDrift,
};
