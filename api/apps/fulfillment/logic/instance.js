/**
 * Fulfillment Instance Core State Machine (`api/apps/fulfillment/logic/instance.js`)
 *
 * Implements the core lifecycle record (`create` / `get` / `list` / `update`),
 * rule-selected state transitions (`advance` / `commitAdvanceLocked` / `transition` /
 * `cancel` / `hold` / `override`), and in-process `barrier_checkin`.
 *
 * Cohesive sub-domains live in sibling modules:
 *   - `./instance-helpers` : metadata sanitizers, `$owner` scope, locks & profile loaders
 *   - `./instance-peer`    : `peer_rpc_with_callback`, `token.issue`, and `callback`
 *   - `./instance-suspend` : `suspend`, `resume`, `assistPolicy`, and `reap`
 *   - `./instance-delayed` : `flush` and lane grant dispatch
 */

const crypto = require('crypto');
const jsonrpc = require('../../../library/jsonrpc');
const rules = require('./rules');
const { createLogger } = require('../../../library/logger');
const { walContext } = require('../../../library/entity');
const { throwIfAborted } = require('../../../library/abort');
const { optimisticUpdate } = require('../../../library/optimistic');
const { collectConditionMetaKeys } = require('./lint');
const { createLaneManager, isV18TerminalState } = require('./lanes');
const clock = require('../../../library/clock');

const {
    MAX_PENDING_CALLBACKS,
    MAX_BARRIER_CHECKIN_LOG,
    sensitiveFields,
    RESERVED_SUSPEND_REASON_CODES,
    isSafeMetaKey,
    resolveInstanceIdPrefix,
    resolveFullMethodName,
    resolveActionOnceKey,
    scrubMetaValue,
    stripSensitiveMeta,
    enforceOwnerMetaField,
    computeActionDelayMs,
    mintPeerTokenSpec,
    isAdmin,
    createInstanceContext,
} = require('./instance-helpers');
const { createInstancePeerHandlers } = require('./instance-peer');
const { createInstanceSuspendHandlers } = require('./instance-suspend');
const { createInstanceDelayedHandlers } = require('./instance-delayed');
const {
    createInstanceIndexManager,
    validateMetaFilter,
    validateProjectionMetaFields,
    projectInstance,
} = require('./instance-index');

const logger = createLogger('fulfillment:instance');

module.exports = (redis, config, relay = null) => {
    const ctx = createInstanceContext({ redis, config, relay, logger });
    const {
        PREFIX,
        INDEX,
        DELAYED_ZSET,
        withInstanceLock,
        getInstanceKey,
        resolveOwner,
        matchesOwner,
        assertOwner,
        sourceIndexKey,
        emitTransitioned,
        buildLogicData,
        fetchMissingSourcedMeta,
        getInstance,
        loadProfile,
        assertActivatedProfile,
        callPrepareWithTimeout,
        storeCallbackTokenRecord,
        revokeCallbackTokenIds,
    } = ctx;

    let barrierLogic = null;
    const laneManager = createLaneManager({ redis, config, loadProfile, logger });
    const indexManager = createInstanceIndexManager({ redis, config, loadProfile, logger });
    const runtime = {};

    const peerHandlers = createInstancePeerHandlers({ redis, config, logger, ctx, runtime, indexManager });
    const suspendHandlers = createInstanceSuspendHandlers({ redis, config, logger, ctx, laneManager, runtime, indexManager });
    const delayedHandlers = createInstanceDelayedHandlers({ redis, logger, ctx, laneManager, runtime });

    async function executeBarrierCheckins(id, key, baseInstance, checkinSpecs, transitionId, req) {
        if (!Array.isArray(checkinSpecs) || checkinSpecs.length === 0) {
            return { updatedInstance: baseInstance, extraTasks: [] };
        }
        const extraTasks = [];
        const auditEntries = [];
        const frozenOwnerScope = (baseInstance._ownerScope && baseInstance._ownerScope.field)
            ? baseInstance._ownerScope
            : null;

        for (const spec of checkinSpecs) {
            if (!spec.barrierKey) {
                if (spec.skipIfEmpty) continue;
                auditEntries.push({
                    barrierKey: '',
                    itemId: spec.itemId,
                    outcome: spec.outcome,
                    ok: false,
                    error: 'barrierKey resolved to empty string with skipIfEmpty=false',
                    transitionId,
                    at: clock.now(),
                });
                continue;
            }
            if (!barrierLogic || typeof barrierLogic.checkinForInstance !== 'function') {
                auditEntries.push({
                    barrierKey: spec.barrierKey,
                    itemId: spec.itemId,
                    outcome: spec.outcome,
                    ok: false,
                    error: 'barrier logic unavailable',
                    transitionId,
                    at: clock.now(),
                });
                continue;
            }
            try {
                const res = await barrierLogic.checkinForInstance({
                    barrierKey: spec.barrierKey,
                    itemId: spec.itemId,
                    outcome: spec.outcome,
                    result: spec.result,
                    instanceOwnerScope: frozenOwnerScope,
                    actorUser: req?.user || 'system.fulfillment',
                });
                if (res && Array.isArray(res._tasks) && res._tasks.length > 0) {
                    extraTasks.push(...res._tasks);
                }
                auditEntries.push({
                    barrierKey: spec.barrierKey,
                    itemId: spec.itemId,
                    outcome: spec.outcome,
                    ok: true,
                    justSettled: Boolean(res && res.justSettled),
                    transitionId,
                    at: clock.now(),
                });
            } catch (err) {
                logger.warn(`Instance ${id} barrier_checkin (${spec.barrierKey}) failed: ${err.message}`);
                auditEntries.push({
                    barrierKey: spec.barrierKey,
                    itemId: spec.itemId,
                    outcome: spec.outcome,
                    ok: false,
                    error: scrubMetaValue(err.message || 'barrier_checkin failed'),
                    transitionId,
                    at: clock.now(),
                });
            }
        }

        if (auditEntries.length === 0) {
            return { updatedInstance: baseInstance, extraTasks };
        }

        const updatedInstance = await optimisticUpdate(redis, key, (cur) => ({
            ...cur,
            barrierCheckins: [
                ...(Array.isArray(cur.barrierCheckins) ? cur.barrierCheckins : []),
                ...auditEntries,
            ].slice(-MAX_BARRIER_CHECKIN_LOG),
        }));
        return { updatedInstance: updatedInstance || baseInstance, extraTasks };
    }

    async function advance(opts, req) {
        const id = opts && opts.id;
        const event = opts && opts.event;
        if (!id)    throw jsonrpc.MISSING_PARAM('id');
        if (!event) throw jsonrpc.MISSING_PARAM('event');
        const key = getInstanceKey(id);
        const committed = await withInstanceLock(key, () => commitAdvanceLocked(opts, req));
        if (committed && Array.isArray(committed.cascadedWaitersToResume) && committed.cascadedWaitersToResume.length > 0) {
            await suspendHandlers.recoverCascadedWaiters(committed.cascadedWaitersToResume, id);
        }
        if (committed && committed.alreadyFinalized) {
            return committed.result;
        }
        return peerHandlers.executePeerAndFinalize(committed);
    }

    async function commitAdvanceLocked({
        id,
        event,
        metaUpdate = {},
        skipCondition = false,
        forced = false,
        replayOnce = false,
        reason = null,
        expectedTransitionId = null,
        consumeCallbackId = null,
        _autoDepth = 0,
    }, req) {
        if (!id)    throw jsonrpc.MISSING_PARAM('id');
        if (!event) throw jsonrpc.MISSING_PARAM('event');

        const key = getInstanceKey(id);
        const safeMetaUpdate = stripSensitiveMeta(metaUpdate);

        // Steps 1 & 2 — Load instance + profile, check activation & integrity gate
        const initialInstance = await getInstance(id, req);
        const profile = await loadProfile(initialInstance.profileId);
        assertActivatedProfile(profile, initialInstance.profileId, 'transition');

        const initialTid = Array.isArray(initialInstance.history)
            ? initialInstance.history.at(-1)?.transition_id || null
            : null;
        if (expectedTransitionId !== undefined && expectedTransitionId !== null && initialTid !== expectedTransitionId) {
            throw jsonrpc.INVALID_PARAM(
                `Stale transition_id for instance ${id}: expected "${expectedTransitionId}", current is "${initialTid}"`
            );
        }

        // Step 3 — Auto-fetch any declared `profile.meta_fields[].source` values missing from instance.meta + metaUpdate
        const autoFetchedMeta = await fetchMissingSourcedMeta(profile, initialInstance, safeMetaUpdate, req);
        const effectiveMetaUpdate = { ...autoFetchedMeta, ...safeMetaUpdate };

        const selectRuleAndCheckGuards = (cur) => {
            assertOwner(cur, req);
            const curTid = Array.isArray(cur.history) ? cur.history.at(-1)?.transition_id || null : null;
            if (expectedTransitionId !== undefined && expectedTransitionId !== null && curTid !== expectedTransitionId) {
                throw jsonrpc.INVALID_PARAM(
                    `Stale transition_id for instance ${id}: expected "${expectedTransitionId}", current is "${curTid}"`
                );
            }
            const curFrom = cur.state;
            if (cur.suspension && !forced && event !== 'cancel_requested') {
                const ttlSpec = profile.stateTtls && profile.stateTtls[curFrom];
                if (!ttlSpec || ttlSpec.event !== event) {
                    throw jsonrpc.INVALID_PARAM(
                        `Instance ${id} is suspended in "${curFrom}" and must be resumed before transitioning (call fulfillment.instance.resume to continue or fulfillment.instance.cancel to terminate)`
                    );
                }
            }
            const instOwner = resolveOwner(req) || (cur._ownerScope && cur._ownerScope.field ? cur._ownerScope : null);
            const baseMergedMeta = enforceOwnerMetaField({ ...cur.meta, ...effectiveMetaUpdate }, instOwner, cur);
            const condLogicData = buildLogicData(cur, baseMergedMeta, req);

            let candidates = (profile.transitions || []).filter(
                (t) => t.event === event && (
                    t.from === curFrom
                    || (t.from === '*' && (forced || (curFrom !== 'CANCELLED' && curFrom !== 'COMPLETED')))
                )
            );
            if (candidates.length === 0 && cur.suspension && event === 'cancel_requested') {
                const blockedState = cur.suspension.blockedState;
                if (blockedState) {
                    candidates = (profile.transitions || []).filter(
                        (t) => t.event === 'cancel_requested' && t.from === blockedState
                    );
                }
                if (candidates.length === 0) {
                    candidates = [{ from: curFrom, to: 'CANCELLED', event: 'cancel_requested', actions: [] }];
                }
            }
            if (candidates.length === 0) {
                throw jsonrpc.INVALID_PARAM(
                    `Event "${event}" not defined from state "${curFrom}" in profile ${cur.profileId}`
                );
            }

            // Step 4 — Select rule via condition (WITHOUT prepare output, §2.2.2)
            const matchedRule = skipCondition
                ? candidates[0]
                : candidates.find((t) => rules.evaluateCondition(t.condition, condLogicData));
            if (!matchedRule) {
                const candidateTargets = Array.from(new Set(candidates.map((c) => c && c.to).filter(Boolean)));
                const referencedMeta = new Set();
                for (const c of candidates) {
                    if (c && c.condition) collectConditionMetaKeys(c.condition, referencedMeta);
                }
                const checkedKeys = Array.from(referencedMeta).slice(0, 16);
                const missingMetaKeys = checkedKeys.filter((k) => {
                    const v = baseMergedMeta && Object.prototype.hasOwnProperty.call(baseMergedMeta, k)
                        ? baseMergedMeta[k]
                        : undefined;
                    return v === undefined || v === null || v === '';
                });
                const metaDiag = missingMetaKeys.length > 0
                    ? `; missing meta: [${missingMetaKeys.join(', ')}]`
                    : (checkedKeys.length > 0 ? `; checked meta: [${checkedKeys.join(', ')}]` : '');
                throw jsonrpc.INVALID_PARAM(
                    `Condition not met for event "${event}" from state "${curFrom}" ` +
                    `(evaluated ${candidates.length} rule(s) -> [${candidateTargets.join(', ')}]${metaDiag})`,
                    {
                        reason: 'CONDITION_NOT_MET',
                        fromState: curFrom,
                        candidateCount: candidates.length,
                        candidateTargets,
                        missingMetaKeys,
                    }
                );
            }

            const targetSt = matchedRule.to;
            // Step 5a — stateGuards[to].nonRepeatable (§2.2.1)
            const isUnhold = event === 'hold_released'
                && cur.prevState === targetSt
                && Array.isArray(cur.history)
                && cur.history.at(-1)?.event === 'hold_requested';
            if (
                !forced
                && targetSt !== curFrom
                && !isUnhold
                && profile.stateGuards
                && profile.stateGuards[targetSt]
                && profile.stateGuards[targetSt].nonRepeatable === true
            ) {
                const enteredBefore = Array.isArray(cur.history) && cur.history.some((h) => h && h.state === targetSt);
                if (enteredBefore) {
                    throw jsonrpc.INVALID_PARAM(
                        `State "${targetSt}" is marked nonRepeatable in profile ${cur.profileId} and was already entered`,
                        { reason: 'NON_REPEATABLE_STATE' }
                    );
                }
            }

            // Step 5b — action-level `once` / `onceKey` check (§2.2)
            const onceKeys = [];
            const rActions = Array.isArray(matchedRule.actions) ? matchedRule.actions : [];
            rActions.forEach((act, idx) => {
                const ok = resolveActionOnceKey(matchedRule, act, idx);
                if (ok) onceKeys.push(ok);
            });
            if (!(forced && replayOnce === true) && onceKeys.length > 0 && cur.firedOnce && typeof cur.firedOnce === 'object') {
                for (const ok of onceKeys) {
                    if (Object.prototype.hasOwnProperty.call(cur.firedOnce, ok)) {
                        throw jsonrpc.INVALID_PARAM(
                            `Irreversible once-action "${ok}" has already fired on instance ${id}`,
                            { reason: 'ONCE_ACTION_ALREADY_FIRED' }
                        );
                    }
                }
            }

            return { matchedRule, baseMergedMeta, condLogicData, onceKeys, instOwner };
        };

        const preCheck = selectRuleAndCheckGuards(initialInstance);

        // Step 6 — Execute `transition.prepare` (if declared on selected rule, §2.2.2)
        let preparePersistentMeta = {};
        let prepareTransientMeta = {};
        const prepSpec = preCheck.matchedRule.prepare;
        if (prepSpec && typeof prepSpec === 'object' && !Array.isArray(prepSpec)) {
            const fullPrepMethod = resolveFullMethodName(prepSpec);
            const prepParams = prepSpec.params
                ? rules.resolveParams(prepSpec.params, preCheck.condLogicData)
                : {};
            const frozenOwner = (initialInstance._ownerScope && initialInstance._ownerScope.field)
                ? initialInstance._ownerScope
                : (preCheck.instOwner || null);
            const rpcParams = {
                ...prepParams,
                _fulfillment: {
                    instanceId: id,
                    profileId: initialInstance.profileId,
                    fromState: initialInstance.state,
                    toState: preCheck.matchedRule.to,
                    owner: frozenOwner,
                },
            };

            let prepResult = null;
            let prepErrorObj = null;
            try {
                if (!fullPrepMethod) {
                    const cfgErr = new Error('transition.prepare is missing a valid method');
                    cfgErr.code = 'PREPARE_INVALID_METHOD';
                    throw cfgErr;
                }
                const rawPrepRes = await callPrepareWithTimeout(prepSpec, fullPrepMethod, rpcParams, id, initialInstance.profileId);
                if (!rawPrepRes || typeof rawPrepRes !== 'object' || Array.isArray(rawPrepRes)) {
                    const shapeErr = new Error(`transition.prepare (${fullPrepMethod}) must return a plain JSON object`);
                    shapeErr.code = 'PREPARE_INVALID_RETURN';
                    throw shapeErr;
                }
                prepResult = rawPrepRes;
            } catch (err) {
                prepErrorObj = {
                    method: fullPrepMethod || null,
                    code: err.code || err.rpcCode || 'PREPARE_FAILED',
                    message: scrubMetaValue(err.message || 'transition.prepare failed'),
                    at: clock.now(),
                };
            }

            if (prepErrorObj) {
                const onError = (prepSpec.onError && typeof prepSpec.onError === 'object' && !Array.isArray(prepSpec.onError))
                    ? prepSpec.onError
                    : null;
                const errMetaPatch = (onError && isSafeMetaKey(onError.metaKey))
                    ? { [onError.metaKey]: prepErrorObj }
                    : {};
                if (onError && typeof onError.event === 'string' && onError.event.trim() && _autoDepth < 1) {
                    const errEv = onError.event.trim();
                    if (errEv === 'suspend') {
                        const rawRc = typeof onError.reasonCode === 'string' ? onError.reasonCode.trim() : '';
                        const safeRc = (!rawRc || RESERVED_SUSPEND_REASON_CODES.has(rawRc)) ? 'PREPARE_FAILED' : rawRc.slice(0, 64);
                        const suspendedInst = await suspendHandlers.suspendUnlocked({
                            id,
                            reason: prepErrorObj.message,
                            reasonCode: safeRc,
                            metaUpdate: { ...safeMetaUpdate, ...errMetaPatch },
                            expectedTransitionId: initialTid,
                        }, req);
                        return { alreadyFinalized: true, result: { ...suspendedInst, _tasks: [] } };
                    }
                    return commitAdvanceLocked({
                        id,
                        event: errEv,
                        metaUpdate: { ...safeMetaUpdate, ...errMetaPatch },
                        reason: prepErrorObj.message,
                        expectedTransitionId: initialTid,
                        _autoDepth: _autoDepth + 1,
                    }, req);
                }
                if (Object.keys(errMetaPatch).length > 0) {
                    await optimisticUpdate(redis, key, (cur) => {
                        const curTid = Array.isArray(cur.history) ? cur.history.at(-1)?.transition_id || null : null;
                        if (curTid !== initialTid) return cur;
                        return {
                            ...cur,
                            meta: enforceOwnerMetaField({ ...(cur.meta || {}), ...errMetaPatch }, preCheck.instOwner, cur),
                        };
                    }, {
                        onMulti: (multi, { before, next }) => {
                            indexManager.applySyncToMulti(multi, before, next, profile);
                        },
                    });
                }
                throw jsonrpc.INVALID_PARAM(
                    `Transition prepare (${fullPrepMethod || 'unknown'}) failed: ${prepErrorObj.message}`,
                    { reason: 'PREPARE_FAILED' }
                );
            }

            const transientSet = new Set(Array.isArray(prepSpec.transientKeys) ? prepSpec.transientKeys : []);
            for (const [k, v] of Object.entries(prepResult)) {
                if (!isSafeMetaKey(k)) continue;
                const cleanVal = scrubMetaValue(v, 0);
                if (transientSet.has(k)) {
                    prepareTransientMeta[k] = cleanVal;
                } else {
                    preparePersistentMeta[k] = cleanVal;
                }
            }
        }

        // Step 7 (pre-flight before lane acquisition) — Evidence Gate over mergedMeta + prepare output
        if (!skipCondition && preCheck.matchedRule.evidence) {
            const preEvidenceMeta = {
                ...preCheck.baseMergedMeta,
                ...preparePersistentMeta,
                ...prepareTransientMeta,
            };
            const ev = rules.evaluateEvidenceGate(preCheck.matchedRule.evidence, preEvidenceMeta);
            if (!ev.ok) {
                throw jsonrpc.INVALID_PARAM(
                    `Evidence gate failed for event "${event}": ${ev.violations.join('; ')}`
                );
            }
        }

        // Step 8 — Evaluate shared resource lane (`profile.concurrency.lane`) when target state is in `acquireOnStates`
        const targetStatePre = preCheck.matchedRule.to;
        const nextTidPre = `${id}-T${initialInstance.history.length + 1}`;
        const nowPre = clock.now();
        const pLaneCfg = profile.concurrency && profile.concurrency.lane;
        const targetInLaneAcquire = Boolean(
            pLaneCfg
            && Array.isArray(pLaneCfg.acquireOnStates)
            && pLaneCfg.acquireOnStates.includes(targetStatePre)
            && !isV18TerminalState(targetStatePre, profile)
        );
        let laneOutcome = null;
        if (targetInLaneAcquire) {
            const laneEvalLogicData = buildLogicData(
                initialInstance,
                { ...preCheck.baseMergedMeta, ...preparePersistentMeta },
                req
            );
            laneOutcome = await laneManager.acquireOrContinue({
                instanceId: id,
                profile,
                transitionId: nextTidPre,
                currentLane: initialInstance.lane || null,
                logicData: laneEvalLogicData,
                now: nowPre,
            });
        }

        let fromState;
        let toState;
        let transitionId;
        let transitionRule;
        let actionLogicData;
        let issuedPeerTokens = [];
        let immediateTasks = [];
        let pendingDelayedActions = [];
        let pendingLaneActions = [];
        let barrierCheckinSpecs = [];
        let staleDelayedMembers = [];
        let revokedByTerminalIds = [];
        let prevLaneKeysToRelease = [];

        let instance;
        try {
            // Step 9 — Atomic CAS Commit (`FULFILLMENT:INSTANCE:<id>` + secondary indexes in one MULTI)
            instance = await optimisticUpdate(redis, key, (current) => {
                issuedPeerTokens = [];
                immediateTasks = [];
                pendingDelayedActions = [];
                pendingLaneActions = [];
                barrierCheckinSpecs = [];
                revokedByTerminalIds = [];
                prevLaneKeysToRelease = [];
                staleDelayedMembers = [];

                if (Array.isArray(current.pending_delayed_actions)) {
                    for (const d of current.pending_delayed_actions) {
                        if (d && d.actionId) staleDelayedMembers.push(`${id}|${d.actionId}`);
                    }
                }
                if (current.lane && current.lane.laneKey) {
                    const prevTid = Array.isArray(current.history) ? current.history.at(-1)?.transition_id : null;
                    if (prevTid) {
                        staleDelayedMembers.push(`${id}|lane_wake:${prevTid}`, `${id}|lane_dispatch:${prevTid}`);
                    }
                }
                if (current.assist && current.assist.pendingResume && current.assist.pendingResume.transitionId) {
                    staleDelayedMembers.push(`${id}|assist_resume:${current.assist.pendingResume.transitionId}`);
                }

                const curTidNow = Array.isArray(current.history) ? current.history.at(-1)?.transition_id || null : null;
                if (curTidNow !== initialTid) {
                    throw jsonrpc.CONFLICT('Concurrent transition modified instance during advance; retry transition', { reason: 'CAS_CONFLICT' });
                }

                const verified = selectRuleAndCheckGuards(current);
                fromState = current.state;
                transitionRule = verified.matchedRule;
                const instOwner = verified.instOwner;

                const persistedMergedMeta = enforceOwnerMetaField(
                    { ...verified.baseMergedMeta, ...preparePersistentMeta },
                    instOwner,
                    current
                );
                const inMemoryActionMeta = { ...persistedMergedMeta, ...prepareTransientMeta };

                if (!skipCondition && transitionRule.evidence) {
                    const ev = rules.evaluateEvidenceGate(transitionRule.evidence, inMemoryActionMeta);
                    if (!ev.ok) {
                        throw jsonrpc.INVALID_PARAM(
                            `Evidence gate failed for event "${event}": ${ev.violations.join('; ')}`
                        );
                    }
                }

                const now = clock.now();
                toState = transitionRule.to;
                transitionId = `${id}-T${current.history.length + 1}`;
                actionLogicData = buildLogicData(current, inMemoryActionMeta, req);
                const persistedLogicData = buildLogicData(current, persistedMergedMeta, req);

                const prevPending = Array.isArray(current.pending_callbacks) ? current.pending_callbacks : [];
                const isBuiltInTerminal = toState === 'CANCELLED' || toState === 'COMPLETED';
                if (isBuiltInTerminal) {
                    revokedByTerminalIds = prevPending.map((cb) => cb && cb.tokenId).filter(Boolean);
                }
                const nextPending = isBuiltInTerminal
                    ? []
                    : prevPending.filter(
                        (cb) => cb && cb.tokenId !== consumeCallbackId && (!cb.expiresAt || cb.expiresAt > now)
                    );

                const isLaneQueued = Boolean(laneOutcome && laneOutcome.decision && laneOutcome.decision.status === 'QUEUED');
                const prevLaneSet = new Set();
                const nextLaneKey = (laneOutcome && laneOutcome.spec && laneOutcome.spec.laneKey) || null;
                if (current.lane && current.lane.laneKey && (!nextLaneKey || nextLaneKey !== current.lane.laneKey)) {
                    prevLaneSet.add(current.lane.laneKey);
                }
                if (current.suspension && current.suspension._cascadedLaneKey && (!nextLaneKey || nextLaneKey !== current.suspension._cascadedLaneKey)) {
                    prevLaneSet.add(current.suspension._cascadedLaneKey);
                }
                prevLaneKeysToRelease = Array.from(prevLaneSet);

                const ruleActions = Array.isArray(transitionRule.actions) ? transitionRule.actions : [];
                ruleActions.forEach((act, idx) => {
                    if (!act || act.type === 'workflow') return;
                    const isBarrierCheckin = act.kind === 'barrier_checkin' || act.type === 'barrier_checkin';
                    if (isBarrierCheckin) {
                        const rawBk = (act.barrierKey && typeof act.barrierKey === 'object')
                            ? rules.apply(act.barrierKey, persistedLogicData)
                            : act.barrierKey;
                        const resolvedBk = rawBk === undefined || rawBk === null ? '' : String(rawBk).trim();
                        const rawItemId = act.itemId !== undefined
                            ? ((act.itemId && typeof act.itemId === 'object') ? rules.apply(act.itemId, persistedLogicData) : act.itemId)
                            : id;
                        const resolvedItemId = rawItemId ? String(rawItemId).trim() : id;
                        const resolvedResult = act.result !== undefined
                            ? scrubMetaValue(rules.resolveParams(act.result, persistedLogicData), 0)
                            : null;
                        barrierCheckinSpecs.push({
                            barrierKey: resolvedBk,
                            itemId: resolvedItemId,
                            outcome: act.outcome || 'DONE',
                            result: resolvedResult,
                            skipIfEmpty: act.skipIfEmpty !== false,
                        });
                        return;
                    }

                    const isPeerCallback = act.kind === 'peer_rpc_with_callback' || act.type === 'peer_rpc_with_callback';
                    const effectiveDelayMs = computeActionDelayMs(act, persistedLogicData, now);
                    const actionId = `${transitionId}:A${idx}`;

                    const buildDeferredActionSpec = (fireAtVal) => {
                        if (isPeerCallback) {
                            const cbSpec = act.callback || {};
                            const rawAllowed = Array.isArray(cbSpec.allowedEvents) ? cbSpec.allowedEvents : [];
                            const cleanEvents = Array.from(new Set(rawAllowed.filter((e) => typeof e === 'string' && e.trim()).map((e) => e.trim())));
                            if (cleanEvents.length === 0) return null;
                            return {
                                actionId,
                                actionIndex: idx,
                                transitionId,
                                fireAt: fireAtVal,
                                createdAt: now,
                                kind: 'peer_rpc_with_callback',
                                peerSpec: {
                                    peer: act.peer || null,
                                    endpoint: act.endpoint || null,
                                    method: act.method,
                                    callbackUrl: act.callbackUrl || null,
                                    callback: { allowedEvents: cleanEvents, ...(cbSpec.ttlMs ? { ttlMs: cbSpec.ttlMs } : {}) },
                                    paramsFromMeta: act.paramsFromMeta || null,
                                    explicitParams: act.params ? rules.resolveParams(act.params, persistedLogicData) : {},
                                    resultMetaKey: act.resultMetaKey || null,
                                    onError: act.onError || null,
                                },
                            };
                        }
                        const resolvedParams = rules.resolveParams(act.params, persistedLogicData);
                        return {
                            actionId,
                            actionIndex: idx,
                            transitionId,
                            fireAt: fireAtVal,
                            createdAt: now,
                            kind: 'task',
                            taskSpec: {
                                service:       act.service || (act.method || '').split('.')[0],
                                method:        act.method,
                                transition_id: transitionId,
                                fulfillmentId: id,
                                profileId:     current.profileId,
                                ...(typeof act.timeoutMs === 'number' && Number.isFinite(act.timeoutMs) && act.timeoutMs > 0
                                    ? { timeoutMs: Math.trunc(act.timeoutMs) }
                                    : {}),
                                ...(instOwner ? { _owner: instOwner } : {}),
                                params: { ...resolvedParams, idempotency_key: actionId },
                            },
                        };
                    };

                    if (effectiveDelayMs > 0) {
                        const spec = buildDeferredActionSpec(now + effectiveDelayMs);
                        if (spec) pendingDelayedActions.push(spec);
                        return;
                    }

                    if (isLaneQueued) {
                        const parked = buildDeferredActionSpec(now);
                        if (parked) pendingLaneActions.push(parked);
                        return;
                    }

                    if (isPeerCallback) {
                        const minted = mintPeerTokenSpec(id, current.profileId, transitionId, act, idx, instOwner, req?.user, now);
                        if (!minted) return;
                        nextPending.push(minted.pendingEntry);
                        issuedPeerTokens.push(minted);
                    } else {
                        const resolvedParams = rules.resolveParams(act.params, actionLogicData);
                        immediateTasks.push({
                            service:       act.service || (act.method || '').split('.')[0],
                            method:        act.method,
                            transition_id: transitionId,
                            fulfillmentId: id,
                            profileId:     current.profileId,
                            ...(typeof act.timeoutMs === 'number' && Number.isFinite(act.timeoutMs) && act.timeoutMs > 0
                                ? { timeoutMs: Math.trunc(act.timeoutMs) }
                                : {}),
                            ...(instOwner ? { _owner: instOwner } : {}),
                            params: { ...resolvedParams, idempotency_key: actionId },
                        });
                    }
                });

                let nextFiredOnce = current.firedOnce;
                if (verified.onceKeys.length > 0) {
                    nextFiredOnce = { ...(current.firedOnce || {}) };
                    for (const ok of verified.onceKeys) {
                        nextFiredOnce[ok] = { transitionId, event, at: now };
                    }
                }

                const nextLaneState = (laneOutcome && laneOutcome.decision)
                    ? laneOutcome.decision.laneState
                    : null;

                const next = {
                    ...current,
                    prevState:         fromState,
                    state:             toState,
                    stateChangedAt:    now,
                    meta:              persistedMergedMeta,
                    pending_callbacks: nextPending.slice(-MAX_PENDING_CALLBACKS),
                    ...(nextFiredOnce ? { firedOnce: nextFiredOnce } : {}),
                    ...(pendingDelayedActions.length > 0 || current.pending_delayed_actions
                        ? { pending_delayed_actions: pendingDelayedActions }
                        : {}),
                    ...(pendingLaneActions.length > 0 || current.pending_lane_actions
                        ? { pending_lane_actions: pendingLaneActions }
                        : {}),
                    ...(current.suspension ? { suspension: null } : {}),
                    history:           [...current.history],
                };
                if (nextLaneState) {
                    next.lane = nextLaneState;
                } else if (next.lane !== undefined) {
                    delete next.lane;
                }
                if (next.assist && next.assist.pendingResume) {
                    const { pendingResume: _dropPr, ...restAssist } = next.assist;
                    next.assist = restAssist;
                }
                if (next.lastDelayedAction) delete next.lastDelayedAction;

                const persistedMetaUpdateSnap = { ...effectiveMetaUpdate, ...preparePersistentMeta };
                const entry = { state: toState, event, transition_id: transitionId, user: req?.user || null, trace: walContext.getStore()?.trace || null, stamp: now };
                if (Object.keys(persistedMetaUpdateSnap).length) entry.meta_update = persistedMetaUpdateSnap;
                if (forced) entry.forced = true;
                if (forced && replayOnce) entry.replayOnce = true;
                if (reason) entry.reason = reason;
                next.history.push(entry);

                return next;
            }, {
                onMulti: (multi, { before, next }) => {
                    indexManager.applySyncToMulti(multi, before, next, profile);
                },
            });
        } catch (casErr) {
            if (laneOutcome && laneOutcome.spec && laneOutcome.decision && !laneOutcome.decision.continued) {
                await laneManager.releaseOrPumpLane(laneOutcome.spec.laneKey, { releaseInstanceId: id }).catch(() => {});
            }
            throw casErr;
        }

        // Step 10 — Post-commit cleanup, activeKey / lane release, in-process barrier_checkin, and event broadcast
        if (revokedByTerminalIds.length > 0) {
            await revokeCallbackTokenIds(revokedByTerminalIds).catch(() => {});
        }
        if (staleDelayedMembers.length > 0 && typeof redis.zRem === 'function') {
            await redis.zRem(DELAYED_ZSET, staleDelayedMembers).catch(() => {});
        }
        if (pendingDelayedActions.length > 0 && typeof redis.zAdd === 'function') {
            await redis.zAdd(
                DELAYED_ZSET,
                pendingDelayedActions.map((d) => ({ score: d.fireAt, value: `${id}|${d.actionId}` }))
            );
        }
        for (const minted of issuedPeerTokens) {
            await storeCallbackTokenRecord(minted.tokenHash, minted.tokenRecord, minted.safeTtl);
        }

        const cascadedWaitersToResume = [];
        for (const lk of prevLaneKeysToRelease) {
            const pumpOut = await laneManager.releaseOrPumpLane(lk, {
                releaseInstanceId: id,
                now: instance.stateChangedAt,
            }).catch((e) => {
                logger.warn(`releaseOrPumpLane(${id}) failed: ${e.message}`);
                return null;
            });
            if (pumpOut && Array.isArray(pumpOut.cascadedWaitersToResume) && pumpOut.cascadedWaitersToResume.length > 0) {
                cascadedWaitersToResume.push(...pumpOut.cascadedWaitersToResume);
            }
        }
        if (isV18TerminalState(toState, profile)) {
            await laneManager.releaseActiveKeyIfHeld(instance);
        }

        if (barrierCheckinSpecs.length > 0) {
            const bcOut = await executeBarrierCheckins(id, key, instance, barrierCheckinSpecs, transitionId, req);
            instance = bcOut.updatedInstance;
            if (bcOut.extraTasks.length > 0) {
                immediateTasks.push(...bcOut.extraTasks);
            }
        }

        emitTransitioned({
            id,
            profileId:    instance.profileId,
            sourceId:     instance.sourceId,
            fromState,
            toState,
            event,
            transitionId,
            user:         req?.user || null,
            stamp:        instance.stateChangedAt,
        });

        return {
            id,
            key,
            baseInstance: instance,
            fromState,
            toState,
            transitionId,
            forced,
            logicData: actionLogicData,
            transientActionMeta: prepareTransientMeta,
            clientLane: (laneOutcome && laneOutcome.decision) ? laneOutcome.decision.clientLane : null,
            cascadedWaitersToResume,
            issuedPeerTokens,
            initialTasks: immediateTasks,
            req,
            _autoDepth,
        };
    }

    Object.assign(runtime, {
        advance,
        commitAdvanceLocked,
        executePeerAndFinalize: peerHandlers.executePeerAndFinalize,
        suspendUnlocked: suspendHandlers.suspendUnlocked,
        resumeInternal: suspendHandlers.resumeInternal,
        recoverCascadedWaiters: suspendHandlers.recoverCascadedWaiters,
        evaluateAssistPolicy: suspendHandlers.evaluateAssistPolicy,
    });

    const api = {
        async create(params = {}, req) {
            const { sourceId, profileId, idPrefix, meta = {}, idempotent = false } = params;
            if (!sourceId)  throw jsonrpc.MISSING_PARAM('sourceId');
            if (!profileId) throw jsonrpc.MISSING_PARAM('profileId');

            const profile = await loadProfile(profileId);
            assertActivatedProfile(profile, profileId, 'be created');
            const resolvedPrefix = resolveInstanceIdPrefix(idPrefix, profile, config);

            const owner = resolveOwner(req);
            let ownerVal = owner && owner.field ? owner.value : undefined;
            if (owner && owner.field && Array.isArray(owner.values)) {
                const clean = owner.values.filter((v) => v !== undefined && v !== null && v !== '');
                if (clean.length === 1) {
                    ownerVal = clean[0];
                } else {
                    const supplied = params[owner.field] !== undefined
                        ? params[owner.field]
                        : (meta && meta[owner.field]);
                    if (supplied === undefined || supplied === null || supplied === '') {
                        throw jsonrpc.INVALID_PARAM(`Missing required scope field "${owner.field}" in params or meta (permitted values: ${clean.join(', ')})`);
                    }
                    if (!clean.includes(supplied)) {
                        throw jsonrpc.FORBIDDEN(`Value "${supplied}" for "${owner.field}" is outside caller's permitted scope`);
                    }
                    ownerVal = supplied;
                }
            }
            const srcKey = sourceIndexKey(owner, profileId, sourceId, ownerVal);

            return withInstanceLock(srcKey, async () => {
                if (idempotent) {
                    const existingId = await redis.get(srcKey);
                    if (existingId) {
                        const raw = await redis.get(getInstanceKey(existingId));
                        if (raw) {
                            const existing = JSON.parse(raw);
                            assertOwner(existing, req);
                            return { ...existing, deduplicated: true };
                        }
                    }
                    const allIds = await redis.sMembers(INDEX); // SAFE: bounded — one index entry per fulfillment instance
                    if (allIds && allIds.length > 0) {
                        const rows = await redis.mGet(allIds.map((x) => `${PREFIX}${x}`));
                        const match = rows
                            .filter(Boolean)
                            .map((r) => JSON.parse(r))
                            .find((i) => {
                                if (i.profileId !== profileId || i.sourceId !== sourceId) return false;
                                if (owner && owner.field) {
                                    const recVal = i[owner.field] !== undefined ? i[owner.field] : i.meta?.[owner.field];
                                    return recVal === ownerVal;
                                }
                                return matchesOwner(owner, i);
                            });
                        if (match) {
                            await redis.set(srcKey, match.id);
                            return { ...match, deduplicated: true };
                        }
                    }
                }

                const now = clock.now();
                const date = new Date(now).toISOString().slice(0, 10).replace(/-/g, '');
                const seqKey = resolvedPrefix === 'FL'
                    ? `FULFILLMENT:SEQ:${date}`
                    : `FULFILLMENT:SEQ:${resolvedPrefix}:${date}`;
                let baseSuffix;
                if (typeof redis.incr === 'function') {
                    const seq = await redis.incr(seqKey);
                    if (seq === 1 && typeof redis.expire === 'function') {
                        await redis.expire(seqKey, 172800).catch(() => {});
                    }
                    baseSuffix = String(seq).padStart(4, '0');
                } else {
                    baseSuffix = String(Math.floor(Math.random() * 9000 + 1000));
                }
                let instanceId = `${resolvedPrefix}-${date}-${baseSuffix}`;
                const safeMeta = stripSensitiveMeta(meta);
                if (owner && owner.field && ownerVal !== undefined && Object.prototype.hasOwnProperty.call(safeMeta, owner.field)) {
                    safeMeta[owner.field] = ownerVal;
                }

                const protoDraft = {
                    id: instanceId,
                    sourceId,
                    profileId,
                    state: 'DRAFT',
                    meta: safeMeta,
                };
                const frozenActiveKey = laneManager.evaluateActiveKeySpec(
                    profile,
                    protoDraft,
                    buildLogicData(protoDraft, safeMeta, req),
                    owner,
                    ownerVal
                );

                const buildInstance = (idVal) => ({
                    id:                idVal,
                    sourceId,
                    profileId,
                    state:             'DRAFT',
                    prevState:         null,
                    stateChangedAt:    now,
                    createdAt:         now,
                    createdBy:         req?.user || null,
                    ...(owner && owner.field ? { [owner.field]: ownerVal, _ownerScope: { field: owner.field, value: ownerVal } } : {}),
                    ...(frozenActiveKey ? { activeKey: frozenActiveKey } : {}),
                    meta:              safeMeta,
                    pending_callbacks: [],
                    history: [{
                        state: 'DRAFT',
                        event: null,
                        transition_id: `${idVal}-T0`,
                        reason: 'CREATED',
                        user: req?.user || null,
                        stamp: now,
                    }],
                });

                let instance = buildInstance(instanceId);
                let created = false;
                for (let attempt = 0; attempt < 10; attempt++) {
                    const ok = await redis.set(getInstanceKey(instanceId), JSON.stringify(instance), { NX: true });
                    if (ok) {
                        created = true;
                        break;
                    }
                    const randTail = crypto.randomBytes(2).toString('hex').toUpperCase();
                    instanceId = `${resolvedPrefix}-${date}-${baseSuffix}${randTail}`;
                    instance = buildInstance(instanceId);
                }
                if (!created) {
                    throw jsonrpc.INTERNAL_ERROR('Failed to allocate unique fulfillment instance ID after 10 attempts');
                }

                if (idempotent) {
                    const claimed = await redis.set(srcKey, instanceId, { NX: true });
                    if (!claimed) {
                        const winnerId = await redis.get(srcKey);
                        if (winnerId && winnerId !== instanceId) {
                            await redis.del(getInstanceKey(instanceId));
                            const winnerRaw = await redis.get(getInstanceKey(winnerId));
                            if (winnerRaw) return { ...JSON.parse(winnerRaw), deduplicated: true };
                        }
                    }
                }

                if (frozenActiveKey) {
                    try {
                        await laneManager.claimActiveKey(frozenActiveKey, instanceId, profile);
                    } catch (akErr) {
                        await redis.del(getInstanceKey(instanceId));
                        if (idempotent) {
                            const curSrc = await redis.get(srcKey);
                            if (curSrc === instanceId) await redis.del(srcKey);
                        }
                        throw akErr;
                    }
                }

                await indexManager.indexCreatedInstance(instance, profile);
                if (!idempotent) {
                    await redis.set(srcKey, instanceId, { NX: true });
                }

                logger.info(`Instance created: ${instanceId} (profile: ${profileId})`);
                return instance;
            });
        },

        async get({ id } = {}, req) {
            return getInstance(id, req);
        },

        async list({
            state,
            sourceId,
            profileId,
            stateChangedBefore,
            activeOnly = false,
            metaFilter = null,
            includeHistory = true,
            metaFields = null,
            limit = 50,
            offset = 0,
        } = {}, req) {
            let safeLimit = 50;
            if (limit !== undefined && limit !== null) {
                const nLim = Number(limit);
                if (!Number.isFinite(nLim) || nLim < 0) {
                    throw jsonrpc.INVALID_PARAM(`Invalid limit: ${limit}`);
                }
                safeLimit = Math.min(Math.floor(nLim), 1000);
            }
            let safeOffset = 0;
            if (offset !== undefined && offset !== null) {
                const nOff = Number(offset);
                if (!Number.isFinite(nOff) || nOff < 0) {
                    throw jsonrpc.INVALID_PARAM(`Invalid offset: ${offset}`);
                }
                safeOffset = Math.floor(nOff);
            }
            const parsedMetaFilter = validateMetaFilter(metaFilter);
            const parsedMetaFields = validateProjectionMetaFields(metaFields);
            const wantActiveOnly = activeOnly === true;
            const wantHistory = includeHistory !== false;
            // Pure read: stop between chunks once the caller (Router forward timeout) is gone.
            const signal = (req && req.signal) || null;
            throwIfAborted(signal);

            const owner = resolveOwner(req);
            if (owner && !owner.field) {
                throw jsonrpc.FORBIDDEN('Invalid $owner row-isolation constraint');
            }

            let profile = null;
            if (profileId) {
                profile = await loadProfile(profileId).catch(() => null);
            }

            const hasOwnerScope = Boolean(owner && owner.field);
            const hasPostFilters = hasOwnerScope
                || Boolean(sourceId)
                || Number.isFinite(stateChangedBefore);

            const plan = await indexManager.planListQuery({
                state,
                profileId,
                activeOnly: wantActiveOnly,
                parsedMetaFilter,
                profile,
                hasPostFilters,
                limit: safeLimit,
                offset: safeOffset,
                signal,
            });

            const projOpts = { includeHistory: wantHistory, metaFields: parsedMetaFields };

            if (plan.mode === 'empty') {
                return { items: [], total: 0 };
            }

            if (plan.mode === 'direct_paged') {
                const rawItems = await indexManager.readInstancesChunked(plan.ids, { signal });
                return {
                    items: rawItems.map((inst) => projectInstance(inst, projOpts)),
                    total: plan.total,
                };
            }

            let candidateIds;
            let alreadyOrdered = false;
            if (plan.mode === 'candidate_ids') {
                candidateIds = plan.ids;
                alreadyOrdered = true;
            } else {
                candidateIds = await redis.sMembers(INDEX); // SAFE: fallback before initial reindex
            }
            if (!candidateIds || candidateIds.length === 0) return { items: [], total: 0 };

            let items = await indexManager.readInstancesChunked(candidateIds, { signal });
            if (hasOwnerScope) items = items.filter((i) => matchesOwner(owner, i));
            if (state && (plan.mode === 'legacy_scan' || plan.needsStateFilter)) {
                items = items.filter((i) => i.state === state);
            }
            if (sourceId) items = items.filter((i) => i.sourceId === sourceId);
            if (profileId && plan.mode === 'legacy_scan') {
                items = items.filter((i) => i.profileId === profileId);
            }
            if (Number.isFinite(stateChangedBefore)) {
                items = items.filter((i) => i.stateChangedAt <= stateChangedBefore);
            }
            if (wantActiveOnly && (plan.mode === 'legacy_scan' || plan.needsActiveFilter)) {
                const profCache = new Map();
                if (profileId && profile) profCache.set(profileId, profile);
                const filteredActive = [];
                for (const inst of items) {
                    let p = profCache.get(inst.profileId);
                    if (p === undefined) {
                        p = await loadProfile(inst.profileId).catch(() => null);
                        profCache.set(inst.profileId, p);
                    }
                    if (!isV18TerminalState(inst.state, p)) filteredActive.push(inst);
                }
                items = filteredActive;
            }
            if (plan.unindexedMetaFilter && plan.unindexedMetaFilter.length > 0) {
                items = items.filter((inst) => {
                    const m = (inst && inst.meta && typeof inst.meta === 'object') ? inst.meta : {};
                    return plan.unindexedMetaFilter.every(([k, expectedVal]) => m[k] === expectedVal);
                });
            }
            if (!alreadyOrdered) {
                items.sort((a, b) => b.createdAt - a.createdAt);
            }

            const total = items.length;
            const sliced = safeLimit > 0 ? items.slice(safeOffset, safeOffset + safeLimit) : [];
            return {
                items: sliced.map((inst) => projectInstance(inst, projOpts)),
                total,
            };
        },

        async reindex({ profileId = null, chunkSize } = {}, req) {
            const isSystemFulfillment = req?.user === 'system.fulfillment' && !(req?.constraints && req.constraints.$owner);
            if (!isAdmin(req) && !isSystemFulfillment) {
                throw jsonrpc.FORBIDDEN('reindex requires admin or system.fulfillment permit');
            }
            return indexManager.reindex({ profileId, chunkSize });
        },

        async transition({ id, event, metaUpdate, meta, expectedTransitionId }, req) {
            return advance({ id, event, metaUpdate: metaUpdate ?? meta ?? {}, skipCondition: false, expectedTransitionId }, req);
        },

        async cancel({ id, reason, notifyCustomer = false, metaUpdate, meta, expectedTransitionId = null } = {}, req) {
            if (!reason) throw jsonrpc.MISSING_PARAM('reason');
            const extraMeta = stripSensitiveMeta(metaUpdate ?? meta ?? {});
            return advance({
                id,
                event: 'cancel_requested',
                metaUpdate: { ...extraMeta, cancel_reason: reason, notify_customer: !!notifyCustomer },
                expectedTransitionId,
            }, req);
        },

        async hold({ id, reason, expectedResume = null }, req) {
            if (!reason) throw jsonrpc.MISSING_PARAM('reason');
            return advance({
                id,
                event: 'hold_requested',
                metaUpdate: { hold_reason: reason, expected_resume: expectedResume },
            }, req);
        },

        suspend: suspendHandlers.suspend,
        resume: suspendHandlers.resume,
        reap: suspendHandlers.reap,
        flush: delayedHandlers.flush,
        token: peerHandlers.token,
        callback: peerHandlers.callback,

        async override({ id, event, reason, replayOnce = false } = {}, req) {
            if (!isAdmin(req)) throw jsonrpc.FORBIDDEN('override requires admin permit');
            if (!reason)       throw jsonrpc.MISSING_PARAM('reason');
            return advance({ id, event, skipCondition: true, forced: true, replayOnce: Boolean(replayOnce), reason }, req);
        },

        async update({ id, meta, expectedTransitionId } = {}, req) {
            const key = getInstanceKey(id);

            return withInstanceLock(key, async () => {
                const existingInst = await getInstance(id, req);
                const profile = existingInst && existingInst.profileId
                    ? await loadProfile(existingInst.profileId).catch(() => null)
                    : null;

                const updated = await optimisticUpdate(redis, key, (current) => {
                    assertOwner(current, req);
                    if (expectedTransitionId !== undefined && expectedTransitionId !== null) {
                        const currentTransitionId = current.history.at(-1)?.transition_id || null;
                        if (currentTransitionId !== expectedTransitionId) {
                            throw jsonrpc.INVALID_PARAM(
                                `Stale transition_id for instance ${id}: expected "${expectedTransitionId}", current is "${currentTransitionId}"`
                            );
                        }
                    }

                    const next = { ...current, updatedBy: req?.user || null, updatedAt: clock.now() };
                    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
                        next.meta = enforceOwnerMetaField({ ...current.meta, ...stripSensitiveMeta(meta) }, resolveOwner(req), current);
                    }
                    return next;
                }, {
                    onMulti: (multi, { before, next }) => {
                        indexManager.applySyncToMulti(multi, before, next, profile);
                    },
                });

                logger.info(`Instance updated: ${id}`);
                return updated;
            });
        },
    };

    Object.defineProperty(api, 'setBarrierLogic', {
        value(b) { barrierLogic = b; },
        enumerable: false,
    });
    Object.defineProperty(api, 'onProfileIndexFieldsChanged', {
        value: indexManager.onProfileIndexFieldsChanged,
        enumerable: false,
    });

    return api;
};
