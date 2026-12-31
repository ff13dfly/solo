/**
 * Fulfillment Orthogonal Breakpoint Stack (`suspend` / `resume` / `assistPolicy`) & TTL Reaper
 * (`api/apps/fulfillment/logic/instance-suspend.js`)
 *
 * Extracted from `instance.js`:
 *   - `evaluateAssistPolicy`: deterministic suspension triage & bounded auto-resume scheduling;
 *   - `suspendUnlocked` / `suspend`: orthogonal `ASSIST_REQUIRED` parking, lane release/cascade;
 *   - `resumeInternal` / `resume` / `recoverCascadedWaiters`: resumption, `flcb_` rebinding, lane reconciliation;
 *   - `reap`: `stateTtls`, `lane.maxHoldMs`, and `lane.queueTimeoutMs` sweeps.
 */

const jsonrpc = require('../../../library/jsonrpc');
const rules = require('./rules');
const { walContext } = require('../../../library/entity');
const { optimisticUpdate } = require('../../../library/optimistic');
const { isV18TerminalState } = require('./lanes');
const clock = require('../../../library/clock');
const {
    DEFAULT_CALLBACK_TTL_MS,
    STATE_NAME_RE,
    RESERVED_SUSPEND_REASON_CODES,
    stripSensitiveMeta,
    sameOwnerScope,
    enforceOwnerMetaField,
} = require('./instance-helpers');

function createInstanceSuspendHandlers({ redis, config, logger, ctx, laneManager, runtime, indexManager }) {
    const {
        PREFIX,
        INDEX,
        CBTOKEN_PREF,
        DELAYED_ZSET,
        withInstanceLock,
        getInstanceKey,
        getInstance,
        loadProfile,
        assertActivatedProfile,
        resolveOwner,
        matchesOwner,
        assertOwner,
        buildLogicData,
        emitTransitioned,
    } = ctx;

    function evaluateAssistPolicy(profile, instance, suspension, now) {
        const ap = profile && profile.assistPolicy;
        if (!ap || typeof ap !== 'object' || !Array.isArray(ap.rules) || !suspension) return null;
        if (suspension.reasonCode === 'LANE_CASCADE' || suspension.reasonCode === 'ASSIST_ONCE_BLOCKED') {
            return null;
        }
        const blocked = suspension.blockedState;
        const sg = (profile.stateGuards && typeof profile.stateGuards === 'object') ? profile.stateGuards : {};
        const forbiddenStates = new Set([
            'COMPLETED',
            'CANCELLED',
            ...(Array.isArray(ap.neverAutoResumeFromStates) ? ap.neverAutoResumeFromStates : []),
        ]);
        for (const [st, spec] of Object.entries(sg)) {
            if (spec && (spec.terminal === true || spec.nonRepeatable === true)) {
                forbiddenStates.add(st);
            }
        }
        if (forbiddenStates.has(blocked)) {
            return { disposition: 'hold', reason: 'FORBIDDEN_STATE', state: blocked, at: now };
        }

        const evalCtx = { instance, suspension, meta: instance.meta || {}, now };
        let matchedRule = null;
        let matchedIdx = -1;
        for (let i = 0; i < ap.rules.length; i++) {
            const r = ap.rules[i];
            if (!r || typeof r !== 'object') continue;
            const hasCodes = Array.isArray(r.whenReasonCodeIn) && r.whenReasonCodeIn.length > 0;
            const hasCond = Boolean(r.condition && typeof r.condition === 'object' && !Array.isArray(r.condition));
            if (!hasCodes && !hasCond) continue;
            if (hasCodes && !r.whenReasonCodeIn.includes(suspension.reasonCode)) continue;
            if (hasCond && !rules.evaluateCondition(r.condition, evalCtx)) continue;
            matchedRule = r;
            matchedIdx = i;
            break;
        }

        if (!matchedRule || matchedRule.disposition !== 'auto_resume') {
            return {
                disposition: 'hold',
                reason: matchedRule ? 'RULE_HOLD' : 'DEFAULT_HOLD',
                ruleIndex: matchedIdx >= 0 ? matchedIdx : null,
                at: now,
            };
        }

        const curAssist = (instance && instance.assist && typeof instance.assist === 'object')
            ? instance.assist
            : { autoResumes: 0, byRule: {} };
        const maxAuto = Number.isInteger(ap.maxAutoResumes) ? Math.max(1, Math.min(ap.maxAutoResumes, 5)) : 2;
        const ruleMax = Number.isInteger(matchedRule.maxAttempts) ? Math.max(1, Math.min(matchedRule.maxAttempts, maxAuto)) : maxAuto;
        const totalUsed = Number(curAssist.autoResumes) || 0;
        const ruleUsed = Number((curAssist.byRule && curAssist.byRule[String(matchedIdx)]) || 0);

        if (totalUsed >= maxAuto || ruleUsed >= ruleMax) {
            return {
                disposition: 'hold',
                reason: 'QUOTA_EXHAUSTED',
                ruleIndex: matchedIdx,
                at: now,
            };
        }

        const delayMs = Math.max(1000, Math.min(Math.trunc(Number(matchedRule.delayMs) || 1000), 86400000));
        return {
            disposition: 'auto_resume',
            ruleIndex: matchedIdx,
            delayMs,
            resumeEvent: String(matchedRule.resumeEvent || '').trim(),
            resolution: matchedRule.resolution || `auto-resumed by assistPolicy rule #${matchedIdx}`,
            maxAutoResumes: maxAuto,
            ruleMaxAttempts: ruleMax,
            at: now,
        };
    }

    async function suspendUnlocked({
        id,
        reason,
        reasonCode = 'MANUAL_INTERVENTION',
        suspendState = 'ASSIST_REQUIRED',
        checkpoint = null,
        aiSuggestion = null,
        metaUpdate,
        meta,
        expectedTransitionId = null,
        _cascadeHolderId = null,
        _exposeCascadedFrom = false,
    } = {}, req) {
        if (!id)     throw jsonrpc.MISSING_PARAM('id');
        if (!reason) throw jsonrpc.MISSING_PARAM('reason');
        const targetState = suspendState || 'ASSIST_REQUIRED';
        if (typeof targetState !== 'string' || !STATE_NAME_RE.test(targetState)) {
            throw jsonrpc.INVALID_PARAM(`suspendState must match ${STATE_NAME_RE}`);
        }
        const rawMeta = metaUpdate ?? meta ?? {};
        const safeMetaUpdate = stripSensitiveMeta(rawMeta);
        const key = getInstanceKey(id);

        const initialInstance = await getInstance(id, req);
        const profile = await loadProfile(initialInstance.profileId);
        assertActivatedProfile(profile, initialInstance.profileId, 'suspend');
        const profileTransitions = Array.isArray(profile && profile.transitions) ? profile.transitions : [];
        const businessStates = new Set();
        for (const t of profileTransitions) {
            if (t && t.from) businessStates.add(t.from);
            if (t && t.to) businessStates.add(t.to);
        }
        if (targetState !== 'ASSIST_REQUIRED' && businessStates.has(targetState)) {
            throw jsonrpc.INVALID_PARAM(
                `suspendState "${targetState}" collides with a declared business state in profile ${initialInstance.profileId}`
            );
        }

        let fromState;
        let transitionId;
        let staleSuspendDelayedMembers = [];
        let preSuspendSnapshot = null;

        let instance = await optimisticUpdate(redis, key, (current) => {
            preSuspendSnapshot = current;
            staleSuspendDelayedMembers = [];
            if (Array.isArray(current.pending_delayed_actions)) {
                for (const d of current.pending_delayed_actions) {
                    if (d && d.actionId) staleSuspendDelayedMembers.push(`${id}|${d.actionId}`);
                }
            }
            const prevTid = Array.isArray(current.history) ? current.history.at(-1)?.transition_id : null;
            if (prevTid && current.lane) {
                staleSuspendDelayedMembers.push(`${id}|lane_wake:${prevTid}`, `${id}|lane_dispatch:${prevTid}`);
            }
            if (current.assist && current.assist.pendingResume && current.assist.pendingResume.transitionId) {
                staleSuspendDelayedMembers.push(`${id}|assist_resume:${current.assist.pendingResume.transitionId}`);
            }

            assertOwner(current, req);
            const lastEntry = Array.isArray(current.history) ? current.history.at(-1) : null;
            if (expectedTransitionId !== undefined && expectedTransitionId !== null) {
                const currentTransitionId = lastEntry?.transition_id || null;
                if (currentTransitionId !== expectedTransitionId) {
                    throw jsonrpc.INVALID_PARAM(
                        `Stale transition_id for instance ${id}: expected "${expectedTransitionId}", current is "${currentTransitionId}"`
                    );
                }
            }
            if (isV18TerminalState(current.state, profile)) {
                throw jsonrpc.INVALID_PARAM(`Instance ${id} is in terminal state ${current.state} and cannot be suspended`);
            }
            if (profileTransitions.length > 0 && !profileTransitions.some((t) => t && (t.from === current.state || t.from === '*'))) {
                throw jsonrpc.INVALID_PARAM(`Instance ${id} is in terminal state ${current.state} (no outgoing transitions) and cannot be suspended`);
            }
            if (current.suspension || current.state === targetState) {
                throw jsonrpc.INVALID_PARAM(`Instance ${id} is already suspended in ${current.state}`);
            }
            if (lastEntry && lastEntry.event === 'hold_requested') {
                throw jsonrpc.INVALID_PARAM(`Instance ${id} is currently on hold (${current.state}) and must be resumed before suspending`);
            }

            const now = clock.now();
            fromState = current.state;
            transitionId = `${id}-T${current.history.length + 1}`;
            const mergedMeta = enforceOwnerMetaField({ ...current.meta, ...safeMetaUpdate }, resolveOwner(req), current);
            const isCascade = reasonCode === 'LANE_CASCADE' && Boolean(_cascadeHolderId);
            const parkedLaneActions = (isCascade && Array.isArray(current.pending_lane_actions) && current.pending_lane_actions.length > 0)
                ? current.pending_lane_actions
                : undefined;

            const suspension = {
                blockedState: fromState,
                suspendState: targetState,
                reasonCode:   reasonCode || 'MANUAL_INTERVENTION',
                reason,
                checkpoint:   (checkpoint && typeof checkpoint === 'object' && !Array.isArray(checkpoint)) ? checkpoint : null,
                aiSuggestion: aiSuggestion || null,
                suspendedAt:  now,
                suspendedBy:  req?.user || null,
                transitionId,
                ...(isCascade && _exposeCascadedFrom ? { cascadedFrom: _cascadeHolderId } : {}),
                ...(parkedLaneActions ? { _parkedLaneActions: parkedLaneActions } : {}),
            };

            const entry = {
                state:         targetState,
                event:         'suspend',
                transition_id: transitionId,
                reason,
                reason_code:   suspension.reasonCode,
                user:          req?.user || null,
                trace:         walContext.getStore()?.trace || null,
                stamp:         now,
            };
            if (suspension.checkpoint) entry.checkpoint = suspension.checkpoint;
            if (Object.keys(safeMetaUpdate).length) entry.meta_update = safeMetaUpdate;

            return {
                ...current,
                prevState:      fromState,
                state:          targetState,
                stateChangedAt: now,
                suspension,
                ...(current.pending_delayed_actions ? { pending_delayed_actions: [] } : {}),
                ...(current.pending_lane_actions ? { pending_lane_actions: [] } : {}),
                meta:           mergedMeta,
                history:        [...current.history, entry],
            };
        }, indexManager ? {
            onMulti: (multi, { before, next }) => {
                indexManager.applySyncToMulti(multi, before, next, profile);
            },
        } : {});

        if (staleSuspendDelayedMembers.length > 0 && typeof redis.zRem === 'function') {
            await redis.zRem(DELAYED_ZSET, staleSuspendDelayedMembers).catch(() => {});
        }

        let laneSuspendedResult = { released: false, waitersToCascade: [], laneKey: null };
        if (preSuspendSnapshot && preSuspendSnapshot.lane) {
            laneSuspendedResult = await laneManager.onInstanceSuspended({
                instance: { ...instance, lane: preSuspendSnapshot.lane },
                profile,
                reasonCode: instance.suspension.reasonCode,
                cascadeHolderId: _cascadeHolderId,
                now: instance.stateChangedAt,
            });
            if (laneSuspendedResult.released || laneSuspendedResult.waitersToCascade.length > 0) {
                instance = await optimisticUpdate(redis, key, (cur) => {
                    const next = { ...cur };
                    if (laneSuspendedResult.released) {
                        delete next.lane;
                    }
                    if (laneSuspendedResult.waitersToCascade.length > 0 && next.suspension && laneSuspendedResult.laneKey) {
                        next.suspension = { ...next.suspension, _cascadedLaneKey: laneSuspendedResult.laneKey };
                    }
                    return next;
                }) || instance;
            }
        }

        const assistDecision = evaluateAssistPolicy(profile, instance, instance.suspension, instance.stateChangedAt);
        if (assistDecision) {
            const fireAt = assistDecision.disposition === 'auto_resume'
                ? (instance.stateChangedAt + assistDecision.delayMs)
                : null;
            instance = await optimisticUpdate(redis, key, (cur) => {
                if (!cur.suspension || cur.suspension.transitionId !== transitionId) return cur;
                const prevAssist = (cur.assist && typeof cur.assist === 'object') ? cur.assist : { autoResumes: 0, byRule: {} };
                return {
                    ...cur,
                    assist: {
                        autoResumes: Number(prevAssist.autoResumes) || 0,
                        byRule: { ...(prevAssist.byRule || {}) },
                        lastDecision: assistDecision,
                        ...(fireAt ? {
                            pendingResume: {
                                transitionId,
                                fireAt,
                                ruleIndex: assistDecision.ruleIndex,
                                resumeEvent: assistDecision.resumeEvent,
                                resolution: assistDecision.resolution,
                                maxAutoResumes: assistDecision.maxAutoResumes,
                                ruleMaxAttempts: assistDecision.ruleMaxAttempts,
                            },
                        } : {}),
                    },
                };
            }) || instance;

            if (fireAt && typeof redis.zAdd === 'function') {
                await redis.zAdd(DELAYED_ZSET, [{ score: fireAt, value: `${id}|assist_resume:${transitionId}` }]);
            }
        }

        emitTransitioned({
            id,
            profileId:    instance.profileId,
            sourceId:     instance.sourceId,
            fromState,
            toState:      targetState,
            event:        'suspend',
            transitionId,
            user:         req?.user || null,
            stamp:        instance.stateChangedAt,
        });

        logger.info(`Instance ${id}: ${fromState} → ${targetState} (suspend:${reasonCode}, ${transitionId})`);

        if (laneSuspendedResult.waitersToCascade.length > 0 && !_cascadeHolderId) {
            for (const waiter of laneSuspendedResult.waitersToCascade) {
                if (!waiter || !waiter.instanceId || waiter.instanceId === id) continue;
                try {
                    const wKey = getInstanceKey(waiter.instanceId);
                    await withInstanceLock(wKey, async () => {
                        const rawW = await redis.get(wKey);
                        if (!rawW) return;
                        const wInst = JSON.parse(rawW);
                        if (wInst.suspension || isV18TerminalState(wInst.state, null)) return;
                        const wOwner = (wInst._ownerScope && wInst._ownerScope.field) ? wInst._ownerScope : null;
                        const sysReq = wOwner
                            ? { user: 'system.fulfillment', permit: 'admin', constraints: { $owner: wOwner } }
                            : { user: 'system.fulfillment', permit: 'admin' };
                        const exposeHolderId = sameOwnerScope(instance, wInst);
                        const ambientStore = walContext.getStore() || {};
                        await walContext.run({ ...ambientStore, uid: 'system.fulfillment', owner: wOwner }, () =>
                            suspendUnlocked({
                                id: waiter.instanceId,
                                reason: `Preventive cascade suspend: lane holder encountered ${instance.suspension.reasonCode}`,
                                reasonCode: 'LANE_CASCADE',
                                expectedTransitionId: waiter.transitionId || null,
                                _cascadeHolderId: id,
                                _exposeCascadedFrom: exposeHolderId,
                            }, sysReq)
                        );
                    });
                } catch (cErr) {
                    logger.warn(`Lane cascade suspend for waiter ${waiter.instanceId} skipped: ${cErr.message}`);
                }
            }
        }

        return instance;
    }

    async function suspend(params = {}, req) {
        const id = params && params.id;
        if (!id) throw jsonrpc.MISSING_PARAM('id');
        if (params && typeof params.reasonCode === 'string' && RESERVED_SUSPEND_REASON_CODES.has(params.reasonCode.trim())) {
            throw jsonrpc.INVALID_PARAM(`reasonCode "${params.reasonCode}" is reserved for internal fulfillment engine transitions`);
        }
        const {
            _cascadedFrom: _stripLegacyCascade,
            _cascadeHolderId: _stripHolder,
            _exposeCascadedFrom: _stripExpose,
            ...publicParams
        } = params || {};
        const key = getInstanceKey(id);
        return withInstanceLock(key, () => suspendUnlocked(publicParams, req));
    }

    async function recoverCascadedWaiters(waitersList, holderId) {
        if (!Array.isArray(waitersList) || waitersList.length === 0) return;
        for (const cw of waitersList) {
            if (!cw || !cw.instanceId || cw.instanceId === holderId) continue;
            try {
                const wRaw = await redis.get(getInstanceKey(cw.instanceId));
                if (!wRaw) continue;
                const wInst = JSON.parse(wRaw);
                if (!wInst.suspension || wInst.suspension.reasonCode !== 'LANE_CASCADE') continue;
                const wOwner = (wInst._ownerScope && wInst._ownerScope.field) ? wInst._ownerScope : null;
                const sysReq = wOwner
                    ? { user: 'system.fulfillment', permit: 'admin', constraints: { $owner: wOwner } }
                    : { user: 'system.fulfillment', permit: 'admin' };
                const ambientStore = walContext.getStore() || {};
                await walContext.run({ ...ambientStore, uid: 'system.fulfillment', owner: wOwner }, () =>
                    resumeInternal({
                        id: cw.instanceId,
                        resolution: 'Lane holder recovered or released; automatically restored to lane queue',
                        _internalLaneCascadeRecovery: true,
                    }, sysReq)
                );
            } catch (rErr) {
                logger.warn(`Auto-recovery of cascaded lane waiter ${cw.instanceId} skipped: ${rErr.message}`);
            }
        }
    }

    async function resumeInternal({
        id,
        resolution = null,
        metaUpdate,
        meta,
        expectedTransitionId = null,
        _internalAssist = null,
        _internalLaneCascadeRecovery = false,
    } = {}, req) {
        const key = getInstanceKey(id);
        const rawMeta = metaUpdate ?? meta ?? {};
        const safeMetaUpdate = stripSensitiveMeta(rawMeta);

        let cascadedWaitersToResume = [];
        const resumedInstance = await withInstanceLock(key, async () => {
            const initialInstance = await getInstance(id, req);
            const initialLastEntry = Array.isArray(initialInstance.history) ? initialInstance.history.at(-1) : null;
            const isSuspended = Boolean(initialInstance.suspension && initialInstance.suspension.blockedState);
            const isHeld = Boolean(initialInstance.prevState && initialLastEntry && initialLastEntry.event === 'hold_requested');
            if (!isSuspended && !isHeld) {
                throw jsonrpc.INVALID_PARAM(`Instance ${id} is not in a held state or suspended state and cannot be resumed`);
            }

            const profile = await loadProfile(initialInstance.profileId);
            assertActivatedProfile(profile, initialInstance.profileId, 'resume');

            let fromState;
            let toState;
            let transitionId;
            let reboundCallbackIds = [];
            let staleAssistDelayedMembers = [];
            let wasCascadedWaiter = false;

            const isManualCaller = !_internalAssist
                && !_internalLaneCascadeRecovery
                && !(typeof req?.user === 'string' && (req.user.startsWith('system.') || req.user.startsWith('system:')));

            let instance = await optimisticUpdate(redis, key, (current) => {
                reboundCallbackIds = [];
                staleAssistDelayedMembers = [];
                assertOwner(current, req);
                const lastEntry = Array.isArray(current.history) ? current.history.at(-1) : null;
                const curSuspended = Boolean(current.suspension && current.suspension.blockedState);
                const curHeld = Boolean(current.prevState && lastEntry && lastEntry.event === 'hold_requested');
                if (!curSuspended && !curHeld) {
                    throw jsonrpc.INVALID_PARAM(`Instance ${id} is not in a held state or suspended state and cannot be resumed`);
                }
                if (expectedTransitionId !== undefined && expectedTransitionId !== null) {
                    const currentTransitionId = lastEntry?.transition_id || null;
                    if (currentTransitionId !== expectedTransitionId) {
                        throw jsonrpc.INVALID_PARAM(
                            `Stale transition_id for instance ${id}: expected "${expectedTransitionId}", current is "${currentTransitionId}"`
                        );
                    }
                }
                if (current.assist && current.assist.pendingResume && current.assist.pendingResume.transitionId) {
                    staleAssistDelayedMembers.push(`${id}|assist_resume:${current.assist.pendingResume.transitionId}`);
                }

                const now = clock.now();
                fromState = current.state;
                toState   = curSuspended ? current.suspension.blockedState : current.prevState;
                transitionId = `${id}-T${current.history.length + 1}`;
                wasCascadedWaiter = Boolean(curSuspended && current.suspension && current.suspension.reasonCode === 'LANE_CASCADE');

                const restoredParkedActions = (
                    wasCascadedWaiter
                    && current.suspension
                    && Array.isArray(current.suspension._parkedLaneActions)
                )
                    ? current.suspension._parkedLaneActions.map((pa) => ({
                        ...pa,
                        actionId: `${transitionId}:A${pa.actionIndex}`,
                        transitionId,
                        ...(pa.taskSpec ? {
                            taskSpec: {
                                ...pa.taskSpec,
                                transition_id: transitionId,
                                params: { ...(pa.taskSpec.params || {}), idempotency_key: `${transitionId}:A${pa.actionIndex}` },
                            },
                        } : {}),
                    }))
                    : null;

                let nextAssist = current.assist;
                if (_internalAssist) {
                    const prevAssist = (current.assist && typeof current.assist === 'object')
                        ? current.assist
                        : { autoResumes: 0, byRule: {} };
                    const usedTotal = Number(prevAssist.autoResumes) || 0;
                    const rKey = String(_internalAssist.ruleIndex);
                    const usedRule = Number((prevAssist.byRule && prevAssist.byRule[rKey]) || 0);
                    if (usedTotal >= _internalAssist.maxAutoResumes || usedRule >= _internalAssist.ruleMaxAttempts) {
                        throw jsonrpc.INVALID_PARAM('assistPolicy auto-resume quota exhausted');
                    }
                    nextAssist = {
                        autoResumes: usedTotal + 1,
                        byRule: { ...(prevAssist.byRule || {}), [rKey]: usedRule + 1 },
                        lastDecision: {
                            disposition: 'auto_resumed',
                            ruleIndex: _internalAssist.ruleIndex,
                            resumeEvent: _internalAssist.resumeEvent,
                            at: now,
                        },
                    };
                } else if (
                    isManualCaller
                    && profile.assistPolicy
                    && profile.assistPolicy.resetOnManualResume !== false
                    && current.assist
                ) {
                    nextAssist = {
                        autoResumes: 0,
                        byRule: {},
                        lastDecision: { disposition: 'manual_reset', at: now },
                    };
                } else if (current.assist && current.assist.pendingResume) {
                    const { pendingResume: _dropPr, ...rest } = current.assist;
                    nextAssist = rest;
                }

                const mergedMeta = enforceOwnerMetaField({
                    ...current.meta,
                    ...safeMetaUpdate,
                    ...(resolution ? { last_assist_resolution: resolution } : {}),
                }, resolveOwner(req), current);

                const prevPending = Array.isArray(current.pending_callbacks) ? current.pending_callbacks : [];
                const reboundPending = prevPending
                    .filter((cb) => cb && (!cb.expiresAt || cb.expiresAt > now))
                    .map((cb) => {
                        if (cb.expectedTransitionId) {
                            reboundCallbackIds.push(cb.tokenId);
                            return { ...cb, expectedTransitionId: transitionId };
                        }
                        return cb;
                    });

                const entry = {
                    state:         toState,
                    event:         'resume',
                    transition_id: transitionId,
                    reason:        resolution || `resumed from ${fromState}`,
                    user:          req?.user || null,
                    trace:         walContext.getStore()?.trace || null,
                    stamp:         now,
                };
                if (_internalAssist) {
                    entry.auto = true;
                    entry.ruleIndex = _internalAssist.ruleIndex;
                }
                if (resolution) entry.resolution = resolution;
                if (Object.keys(safeMetaUpdate).length) entry.meta_update = safeMetaUpdate;

                return {
                    ...current,
                    prevState:         fromState,
                    state:             toState,
                    stateChangedAt:    now,
                    ...(curSuspended ? { suspension: null } : {}),
                    ...(nextAssist !== undefined ? { assist: nextAssist } : {}),
                    ...(restoredParkedActions ? { pending_lane_actions: restoredParkedActions } : {}),
                    pending_callbacks: reboundPending,
                    meta:              mergedMeta,
                    history:           [...current.history, entry],
                };
            }, indexManager ? {
                onMulti: (multi, { before, next }) => {
                    indexManager.applySyncToMulti(multi, before, next, profile);
                },
            } : {});

            if (staleAssistDelayedMembers.length > 0 && typeof redis.zRem === 'function') {
                await redis.zRem(DELAYED_ZSET, staleAssistDelayedMembers).catch(() => {});
            }

            for (const cbtId of reboundCallbackIds) {
                const hash = await redis.get(`${CBTOKEN_PREF}ID:${cbtId}`);
                if (!hash) continue;
                const tKey = `${CBTOKEN_PREF}${hash}`;
                const rawRec = await redis.get(tKey);
                if (!rawRec) continue;
                try {
                    const rec = JSON.parse(rawRec);
                    rec.expectedTransitionId = transitionId;
                    const remSec = Math.max(1, Math.ceil(((rec.expiresAt || (clock.now() + DEFAULT_CALLBACK_TTL_MS)) - clock.now()) / 1000));
                    await redis.set(tKey, JSON.stringify(rec), { EX: remSec });
                } catch (_) { /* ignore malformed */ }
            }

            const prevCascadedLaneKey = (initialInstance.suspension && initialInstance.suspension._cascadedLaneKey) || null;
            let reconciledLaneKey = null;
            if (profile.concurrency && profile.concurrency.lane) {
                const laneRes = await laneManager.onInstanceResumed({
                    instance,
                    profile,
                    transitionId,
                    logicData: buildLogicData(instance, instance.meta || {}, req),
                    now: instance.stateChangedAt,
                    wasCascadedWaiter,
                });
                cascadedWaitersToResume = laneRes.cascadedWaitersToResume || [];
                if (laneRes.laneState) {
                    reconciledLaneKey = laneRes.laneState.laneKey || null;
                    instance = await optimisticUpdate(redis, key, (cur) => ({
                        ...cur,
                        lane: laneRes.laneState,
                    })) || instance;
                }
            }
            if (prevCascadedLaneKey && prevCascadedLaneKey !== reconciledLaneKey) {
                const extraPump = await laneManager.releaseOrPumpLane(prevCascadedLaneKey, {
                    releaseInstanceId: id,
                    now: instance.stateChangedAt,
                }).catch(() => null);
                if (extraPump && Array.isArray(extraPump.cascadedWaitersToResume) && extraPump.cascadedWaitersToResume.length > 0) {
                    cascadedWaitersToResume = [...cascadedWaitersToResume, ...extraPump.cascadedWaitersToResume];
                }
            }

            emitTransitioned({
                id,
                profileId:    instance.profileId,
                sourceId:     instance.sourceId,
                fromState,
                toState,
                event:        'resume',
                transitionId,
                user:         req?.user || null,
                stamp:        instance.stateChangedAt,
            });

            logger.info(`Instance ${id}: ${fromState} → ${toState} (resume, ${transitionId})`);
            return instance;
        });

        if (cascadedWaitersToResume.length > 0 && !_internalLaneCascadeRecovery) {
            await recoverCascadedWaiters(cascadedWaitersToResume, id);
        }

        return resumedInstance;
    }

    async function resume({ id, resolution = null, metaUpdate, meta, expectedTransitionId = null } = {}, req) {
        return resumeInternal({ id, resolution, metaUpdate, meta, expectedTransitionId }, req);
    }

    async function reap({ profileId = null, dryRun = false, limit = config.pageSize || 100 } = {}, req) {
        const owner = resolveOwner(req);
        if (owner && !owner.field) {
            throw jsonrpc.FORBIDDEN('Invalid $owner row-isolation constraint');
        }
        const ids = indexManager
            ? await indexManager.getActiveIdsForReap(profileId)
            : (await redis.sMembers(INDEX) || []); // SAFE: bounded — one index entry per fulfillment instance
        if (!ids || ids.length === 0) {
            return { scanned: 0, expired: 0, reaped: [], skipped: [], dryRun: !!dryRun, _tasks: [] };
        }

        let items = indexManager
            ? await indexManager.readInstancesChunked(ids)
            : (await redis.mGet(ids.map((x) => `${PREFIX}${x}`))).filter(Boolean).map((r) => JSON.parse(r));
        if (owner && owner.field) items = items.filter((i) => matchesOwner(owner, i));
        if (profileId) items = items.filter((i) => i.profileId === profileId);

        const scanned = items.length;
        const maxItems = Math.max(1, Math.min(Number(limit) || config.pageSize || 100, 1000));
        const profileCache = new Map();
        const now = clock.now();

        const reaped = [];
        const skipped = [];
        const reapedTasks = [];
        let expired = 0;

        for (const inst of items) {
            if (reaped.length >= maxItems) break;
            let prof = profileCache.get(inst.profileId);
            if (prof === undefined) {
                try {
                    prof = await loadProfile(inst.profileId);
                } catch (_) {
                    prof = null;
                }
                profileCache.set(inst.profileId, prof);
            }
            if (!prof) continue;
            try {
                assertActivatedProfile(prof, inst.profileId, 'reap');
            } catch (_) {
                continue;
            }
            if (isV18TerminalState(inst.state, prof)) continue;

            const instOwner = owner || (inst._ownerScope && inst._ownerScope.field ? inst._ownerScope : null);
            const baseReq = req || { user: 'system:reaper', permit: 'admin' };
            const effectiveReq = instOwner
                ? { ...baseReq, constraints: { ...(baseReq.constraints || {}), $owner: instOwner } }
                : baseReq;
            const expectedTid = Array.isArray(inst.history) ? (inst.history.at(-1)?.transition_id ?? null) : null;
            const pLane = prof.concurrency && prof.concurrency.lane;

            if (inst.suspension && inst.lane && inst.lane.status === 'GRANTED' && pLane && typeof pLane === 'object') {
                const maxHoldMs = (typeof pLane.maxHoldMs === 'number' && Number.isFinite(pLane.maxHoldMs) && pLane.maxHoldMs > 0)
                    ? Math.trunc(pLane.maxHoldMs)
                    : 7200000;
                const holdAgeMs = now - (inst.lane.grantedAt || inst.stateChangedAt || now);
                if (holdAgeMs >= maxHoldMs) {
                    expired += 1;
                    if (dryRun) {
                        reaped.push({ id: inst.id, profileId: inst.profileId, fromState: inst.state, event: 'lane_hold_release', ageMs: holdAgeMs });
                    } else {
                        try {
                            let pumpOut = null;
                            const iKey = getInstanceKey(inst.id);
                            await withInstanceLock(iKey, async () => {
                                const curRaw = await redis.get(iKey);
                                if (!curRaw) return;
                                const curSnap = JSON.parse(curRaw);
                                if (!curSnap.suspension || !curSnap.lane || curSnap.lane.status !== 'GRANTED') return;
                                const lk = curSnap.lane.laneKey;
                                await optimisticUpdate(redis, iKey, (cur) => {
                                    const next = { ...cur };
                                    delete next.lane;
                                    if (next.suspension) {
                                        next.suspension = { ...next.suspension, laneReleasedReason: 'LANE_HOLD_TIMEOUT' };
                                    }
                                    return next;
                                });
                                pumpOut = await laneManager.releaseOrPumpLane(lk, { releaseInstanceId: inst.id, now });
                            });
                            if (pumpOut && Array.isArray(pumpOut.cascadedWaitersToResume) && pumpOut.cascadedWaitersToResume.length > 0) {
                                await recoverCascadedWaiters(pumpOut.cascadedWaitersToResume, inst.id);
                            }
                            reaped.push({
                                id: inst.id,
                                profileId: inst.profileId,
                                fromState: inst.state,
                                toState: inst.state,
                                event: 'lane_hold_release',
                                transitionId: expectedTid,
                            });
                        } catch (err) {
                            skipped.push({ id: inst.id, reason: err && err.message ? err.message : String(err) });
                        }
                    }
                    continue;
                }
            }

            if (!inst.suspension && inst.lane && pLane && typeof pLane === 'object') {
                if (inst.lane.status === 'QUEUED') {
                    const qTimeoutMs = (typeof pLane.queueTimeoutMs === 'number' && Number.isFinite(pLane.queueTimeoutMs) && pLane.queueTimeoutMs > 0)
                        ? Math.trunc(pLane.queueTimeoutMs)
                        : 2700000;
                    const qAgeMs = now - (inst.lane.queuedAt || inst.stateChangedAt || now);
                    if (qAgeMs >= qTimeoutMs) {
                        expired += 1;
                        const qtCfg = (pLane.onQueueTimeout && typeof pLane.onQueueTimeout === 'object')
                            ? pLane.onQueueTimeout
                            : { event: 'suspend', reasonCode: 'LANE_QUEUE_TIMEOUT' };
                        const qtEvent = qtCfg.event || 'suspend';
                        const qtCode = qtCfg.reasonCode || 'LANE_QUEUE_TIMEOUT';
                        if (dryRun) {
                            reaped.push({ id: inst.id, profileId: inst.profileId, fromState: inst.state, event: qtEvent, ageMs: qAgeMs });
                        } else {
                            try {
                                if (qtEvent === 'suspend') {
                                    const sRes = await withInstanceLock(getInstanceKey(inst.id), () => suspendUnlocked({
                                        id: inst.id,
                                        reason: `Shared lane queue timeout exceeded (${qTimeoutMs}ms)`,
                                        reasonCode: qtCode,
                                        expectedTransitionId: expectedTid,
                                    }, effectiveReq));
                                    reaped.push({
                                        id: inst.id,
                                        profileId: inst.profileId,
                                        fromState: inst.state,
                                        toState: sRes.state,
                                        event: 'suspend',
                                        transitionId: sRes.history.at(-1)?.transition_id || null,
                                    });
                                } else {
                                    const res = await runtime.advance({
                                        id: inst.id,
                                        event: qtEvent,
                                        reason: qtCode,
                                        expectedTransitionId: expectedTid,
                                    }, effectiveReq);
                                    reaped.push({
                                        id: inst.id,
                                        profileId: inst.profileId,
                                        fromState: inst.state,
                                        toState: res.state,
                                        event: qtEvent,
                                        transitionId: res.history.at(-1)?.transition_id || null,
                                    });
                                    if (Array.isArray(res._tasks)) {
                                        for (const t of res._tasks) reapedTasks.push(instOwner ? { ...t, _owner: instOwner } : t);
                                    }
                                }
                            } catch (err) {
                                skipped.push({ id: inst.id, reason: err && err.message ? err.message : String(err) });
                            }
                        }
                    }
                    continue;
                }

                if (inst.lane.status === 'GRANTED') {
                    const maxHoldMs = (typeof pLane.maxHoldMs === 'number' && Number.isFinite(pLane.maxHoldMs) && pLane.maxHoldMs > 0)
                        ? Math.trunc(pLane.maxHoldMs)
                        : 7200000;
                    const holdAgeMs = now - (inst.lane.grantedAt || inst.stateChangedAt || now);
                    if (holdAgeMs >= maxHoldMs) {
                        expired += 1;
                        if (dryRun) {
                            reaped.push({ id: inst.id, profileId: inst.profileId, fromState: inst.state, event: 'suspend', ageMs: holdAgeMs });
                        } else {
                            try {
                                const sRes = await withInstanceLock(getInstanceKey(inst.id), () => suspendUnlocked({
                                    id: inst.id,
                                    reason: `Shared lane lease exceeded maxHoldMs (${maxHoldMs}ms)`,
                                    reasonCode: 'LANE_HOLD_TIMEOUT',
                                    expectedTransitionId: expectedTid,
                                }, effectiveReq));
                                reaped.push({
                                    id: inst.id,
                                    profileId: inst.profileId,
                                    fromState: inst.state,
                                    toState: sRes.state,
                                    event: 'suspend',
                                    transitionId: sRes.history.at(-1)?.transition_id || null,
                                });
                            } catch (err) {
                                skipped.push({ id: inst.id, reason: err && err.message ? err.message : String(err) });
                            }
                        }
                        continue;
                    }
                }
            }

            const spec = prof.stateTtls && prof.stateTtls[inst.state];
            if (!spec || typeof spec.ttlMs !== 'number' || spec.ttlMs <= 0 || !spec.event) continue;

            const latestTid = expectedTid;
            let maxPendingFireAt = 0;
            if (latestTid && Array.isArray(inst.pending_delayed_actions)) {
                for (const d of inst.pending_delayed_actions) {
                    if (d && d.transitionId === latestTid && typeof d.fireAt === 'number' && d.fireAt > maxPendingFireAt) {
                        maxPendingFireAt = d.fireAt;
                    }
                }
            }
            if (maxPendingFireAt > now) continue;

            const lastDelayedFiredAt = (latestTid && inst.lastDelayedAction && inst.lastDelayedAction.transitionId === latestTid && typeof inst.lastDelayedAction.firedAt === 'number')
                ? inst.lastDelayedAction.firedAt
                : 0;
            const laneGrantedAt = (inst.lane && inst.lane.status === 'GRANTED')
                ? Math.max(Number(inst.lane.stateGrantedAt) || 0, Number(inst.lane.grantedAt) || 0)
                : 0;
            const effectiveSince = Math.max(inst.stateChangedAt || inst.createdAt || now, maxPendingFireAt, lastDelayedFiredAt, laneGrantedAt);
            const ageMs = now - effectiveSince;
            if (ageMs < spec.ttlMs) continue;

            expired += 1;
            if (dryRun) {
                reaped.push({
                    id:        inst.id,
                    profileId: inst.profileId,
                    fromState: inst.state,
                    event:     spec.event,
                    ageMs,
                });
                continue;
            }

            try {
                const res = await runtime.advance({
                    id:                   inst.id,
                    event:                spec.event,
                    reason:               spec.reason || `state TTL exceeded (${spec.ttlMs}ms)`,
                    metaUpdate:           { timed_out_from: inst.state, timed_out_at: now, timed_out_age_ms: ageMs },
                    expectedTransitionId: expectedTid,
                }, effectiveReq);
                reaped.push({
                    id:           inst.id,
                    profileId:    inst.profileId,
                    fromState:    inst.state,
                    toState:      res.state,
                    event:        spec.event,
                    transitionId: res.history.at(-1)?.transition_id || null,
                });
                if (Array.isArray(res._tasks) && res._tasks.length > 0) {
                    for (const t of res._tasks) {
                        reapedTasks.push(instOwner ? { ...t, _owner: instOwner } : t);
                    }
                }
            } catch (err) {
                skipped.push({ id: inst.id, reason: err && err.message ? err.message : String(err) });
            }
        }

        return { scanned, expired, reaped, skipped, dryRun: !!dryRun, _tasks: reapedTasks };
    }

    return {
        evaluateAssistPolicy,
        suspendUnlocked,
        suspend,
        resumeInternal,
        resume,
        recoverCascadedWaiters,
        reap,
    };
}

module.exports = { createInstanceSuspendHandlers };
