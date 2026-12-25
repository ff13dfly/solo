/**
 * Fulfillment Delayed Action & Lane/Assist Wake Dispatcher
 * (`api/apps/fulfillment/logic/instance-delayed.js`)
 *
 * Extracted from `instance.js`:
 *   - `dispatchGrantedLaneActionsLocked`: dispatches parked actions once a lane lease is granted;
 *   - `flush`: drains due entries from `FULFILLMENT:DELAYED` (`lane_wake:`, `lane_dispatch:`,
 *     `assist_resume:`, and declarative `delayMs` / `notBefore` actions) with `$owner` isolation.
 */

const { optimisticUpdate } = require('../../../library/optimistic');
const { isV18TerminalState } = require('./lanes');
const clock = require('../../../library/clock');
const {
    MAX_PENDING_CALLBACKS,
    mintPeerTokenSpec,
} = require('./instance-helpers');

function createInstanceDelayedHandlers({ redis, logger, ctx, laneManager, runtime }) {
    const {
        DELAYED_ZSET,
        withInstanceLock,
        getInstanceKey,
        loadProfile,
        assertActivatedProfile,
        resolveOwner,
        matchesOwner,
        storeCallbackTokenRecord,
    } = ctx;

    async function dispatchGrantedLaneActionsLocked(instanceId, instKey, boundTransitionId, baseReq, callerOwner) {
        const raw = await redis.get(instKey);
        if (!raw) return { status: 'dropped', tasks: [], pendingPeer: null };
        const curInst = JSON.parse(raw);
        if (callerOwner && callerOwner.field && !matchesOwner(callerOwner, curInst)) {
            return { status: 'skipped_owner', tasks: [], pendingPeer: null };
        }
        const prof = await loadProfile(curInst.profileId).catch(() => null);
        let profileActive = Boolean(prof);
        if (profileActive) {
            try {
                assertActivatedProfile(prof, curInst.profileId, 'flush');
            } catch (_) {
                profileActive = false;
            }
        }
        if (!profileActive) {
            if (curInst.lane && curInst.lane.laneKey) {
                await laneManager.releaseOrPumpLane(curInst.lane.laneKey, { releaseInstanceId: instanceId }).catch(() => {});
            }
            await optimisticUpdate(redis, instKey, (cur) => {
                const next = { ...cur, pending_lane_actions: [] };
                delete next.lane;
                return next;
            }).catch(() => {});
            return { status: 'dropped', tasks: [], pendingPeer: null };
        }
        const latestTid = Array.isArray(curInst.history) ? curInst.history.at(-1)?.transition_id || null : null;
        if (
            isV18TerminalState(curInst.state, prof)
            || Boolean(curInst.suspension)
            || latestTid !== boundTransitionId
        ) {
            if (curInst.lane && curInst.lane.laneKey) {
                await laneManager.releaseOrPumpLane(curInst.lane.laneKey, { releaseInstanceId: instanceId }).catch(() => {});
            }
            await optimisticUpdate(redis, instKey, (cur) => {
                const next = { ...cur, pending_lane_actions: [] };
                if (next.lane && latestTid !== boundTransitionId) delete next.lane;
                return next;
            });
            return { status: 'dropped', tasks: [], pendingPeer: null };
        }

        const instOwner = callerOwner || (curInst._ownerScope && curInst._ownerScope.field ? curInst._ownerScope : null);
        const effectiveReq = instOwner
            ? { ...baseReq, constraints: { ...(baseReq.constraints || {}), $owner: instOwner } }
            : baseReq;
        const now = clock.now();
        const tasks = [];
        const mintedPeers = [];

        const updatedInst = await optimisticUpdate(redis, instKey, (cur) => {
            tasks.length = 0;
            mintedPeers.length = 0;
            const parked = Array.isArray(cur.pending_lane_actions) ? cur.pending_lane_actions : [];
            const prevPending = Array.isArray(cur.pending_callbacks) ? cur.pending_callbacks : [];
            const cleanPending = prevPending.filter((cb) => cb && (!cb.expiresAt || cb.expiresAt > now));

            for (const item of parked) {
                if (!item || item.transitionId !== boundTransitionId) continue;
                if (item.kind === 'task' && item.taskSpec) {
                    tasks.push(instOwner ? { ...item.taskSpec, _owner: instOwner } : item.taskSpec);
                } else if (item.kind === 'peer_rpc_with_callback' && item.peerSpec) {
                    const minted = mintPeerTokenSpec(
                        instanceId,
                        cur.profileId,
                        boundTransitionId,
                        item.peerSpec,
                        item.actionIndex,
                        instOwner,
                        effectiveReq?.user,
                        now
                    );
                    if (minted) {
                        cleanPending.push(minted.pendingEntry);
                        mintedPeers.push(minted);
                    }
                }
            }

            const prevLane = (cur.lane && typeof cur.lane === 'object') ? cur.lane : {};
            const { position: _dropPos, queuedAt: _dropQa, ...restLane } = prevLane;
            return {
                ...cur,
                lane: {
                    ...restLane,
                    status: 'GRANTED',
                    grantedAt: prevLane.grantedAt || now,
                    stateGrantedAt: now,
                },
                pending_callbacks: cleanPending.slice(-MAX_PENDING_CALLBACKS),
                pending_lane_actions: [],
                lastDelayedAction: { transitionId: boundTransitionId, firedAt: now },
            };
        });

        for (const minted of mintedPeers) {
            await storeCallbackTokenRecord(minted.tokenHash, minted.tokenRecord, minted.safeTtl);
        }

        const pendingPeer = mintedPeers.length > 0
            ? {
                id: instanceId,
                key: instKey,
                baseInstance: updatedInst,
                fromState: updatedInst.prevState,
                toState: updatedInst.state,
                transitionId: boundTransitionId,
                issuedPeerTokens: mintedPeers,
                initialTasks: [],
                req: effectiveReq,
                instOwner,
            }
            : null;

        return { status: 'executed', tasks, pendingPeer };
    }

    async function flush({ limit = 50, dryRun = false } = {}, req) {
        const now = clock.now();
        const boundedLimit = Math.max(1, Math.min(Math.trunc(Number(limit) || 50), 500));

        let rawMembers = [];
        if (typeof redis.zRangeByScore === 'function') {
            rawMembers = await redis.zRangeByScore(DELAYED_ZSET, 0, now, { LIMIT: { offset: 0, count: boundedLimit } });
        } else if (typeof redis.zRange === 'function') {
            rawMembers = await redis.zRange(DELAYED_ZSET, 0, now, { BY: 'SCORE', LIMIT: { offset: 0, count: boundedLimit } });
        }
        const dueMembers = (Array.isArray(rawMembers) ? rawMembers : []).slice(0, boundedLimit);
        if (dueMembers.length === 0) {
            return { due: 0, executed: 0, dropped: 0, dryRun: !!dryRun, _tasks: [] };
        }
        if (dryRun) {
            return { due: dueMembers.length, executed: 0, dropped: 0, dryRun: true, _tasks: [] };
        }

        let executed = 0;
        let dropped = 0;
        const flushedTasks = [];
        const callerOwner = resolveOwner(req);
        const baseWorkerReq = req || { user: 'system.fulfillment', permit: 'admin' };

        for (const member of dueMembers) {
            if (typeof member !== 'string' || !member.includes('|')) {
                if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, member).catch(() => {});
                dropped += 1;
                continue;
            }
            const sepIdx = member.indexOf('|');
            const instanceId = member.slice(0, sepIdx);
            const actionId = member.slice(sepIdx + 1);
            let instKey;
            try {
                instKey = getInstanceKey(instanceId);
            } catch (_) {
                if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, member).catch(() => {});
                dropped += 1;
                continue;
            }

            // ── A. v1.8 Lane Cooldown Wake (`lane_wake:<transitionId>`) ───────────
            if (actionId.startsWith('lane_wake:')) {
                const rawPeek = await redis.get(instKey);
                if (!rawPeek) {
                    if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, member).catch(() => {});
                    dropped += 1;
                    continue;
                }
                const peekInst = JSON.parse(rawPeek);
                if (callerOwner && callerOwner.field && !matchesOwner(callerOwner, peekInst)) {
                    continue;
                }
                const peekProf = await loadProfile(peekInst.profileId).catch(() => null);
                if (peekProf && peekProf.reviewState === 'PENDING_REVIEW') {
                    if (typeof redis.zAdd === 'function') {
                        await redis.zAdd(DELAYED_ZSET, [{ score: now + 5000, value: member }]).catch(() => {});
                    }
                    continue;
                }
                if (typeof redis.zRem === 'function') {
                    const removed = await redis.zRem(DELAYED_ZSET, member);
                    if (!removed) continue;
                }
                if (!peekInst.lane || !peekInst.lane.laneKey) {
                    dropped += 1;
                    continue;
                }
                const pumpRes = await laneManager.releaseOrPumpLane(peekInst.lane.laneKey, { now });
                if (!pumpRes.grantedWaiters || pumpRes.grantedWaiters.length === 0) {
                    dropped += 1;
                    continue;
                }
                for (const gw of pumpRes.grantedWaiters) {
                    const dispMember = `${gw.instanceId}|lane_dispatch:${gw.transitionId}`;
                    const gwKey = getInstanceKey(gw.instanceId);
                    let peerToRun = null;
                    await withInstanceLock(gwKey, async () => {
                        const rawGw = await redis.get(gwKey);
                        if (!rawGw) {
                            if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, dispMember).catch(() => {});
                            dropped += 1;
                            return;
                        }
                        const gwInst = JSON.parse(rawGw);
                        if (callerOwner && callerOwner.field && !matchesOwner(callerOwner, gwInst)) {
                            return;
                        }
                        const gwProf = await loadProfile(gwInst.profileId).catch(() => null);
                        if (gwProf && gwProf.reviewState === 'PENDING_REVIEW') {
                            if (typeof redis.zAdd === 'function') {
                                await redis.zAdd(DELAYED_ZSET, [{ score: now + 5000, value: dispMember }]).catch(() => {});
                            }
                            return;
                        }
                        if (typeof redis.zRem === 'function') {
                            const removedDisp = await redis.zRem(DELAYED_ZSET, dispMember);
                            if (!removedDisp) return;
                        }
                        const out = await dispatchGrantedLaneActionsLocked(gw.instanceId, gwKey, gw.transitionId, baseWorkerReq, callerOwner);
                        if (out.status === 'executed') {
                            flushedTasks.push(...out.tasks);
                            peerToRun = out.pendingPeer;
                            if (!peerToRun) executed += 1;
                        } else if (out.status === 'dropped') {
                            dropped += 1;
                        }
                    });
                    if (peerToRun) {
                        const { instOwner, ...execArgs } = peerToRun;
                        const peerRes = await runtime.executePeerAndFinalize({ ...execArgs, _autoDepth: 0, quietLog: true });
                        if (Array.isArray(peerRes._tasks)) {
                            for (const t of peerRes._tasks) flushedTasks.push(instOwner ? { ...t, _owner: instOwner } : t);
                        }
                        executed += 1;
                    }
                }
                continue;
            }

            // ── B. v1.8 Lane Grant Action Dispatch (`lane_dispatch:<transitionId>`) ─
            if (actionId.startsWith('lane_dispatch:')) {
                const boundTid = actionId.slice('lane_dispatch:'.length);
                let peerToRun = null;
                await withInstanceLock(instKey, async () => {
                    const rawPeek = await redis.get(instKey);
                    if (!rawPeek) {
                        if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, member).catch(() => {});
                        dropped += 1;
                        return;
                    }
                    const curInst = JSON.parse(rawPeek);
                    if (callerOwner && callerOwner.field && !matchesOwner(callerOwner, curInst)) {
                        return;
                    }
                    const prof = await loadProfile(curInst.profileId).catch(() => null);
                    if (prof && prof.reviewState === 'PENDING_REVIEW') {
                        if (typeof redis.zAdd === 'function') {
                            await redis.zAdd(DELAYED_ZSET, [{ score: now + 5000, value: member }]).catch(() => {});
                        }
                        return;
                    }
                    if (typeof redis.zRem === 'function') {
                        const removed = await redis.zRem(DELAYED_ZSET, member);
                        if (!removed) return;
                    }
                    const out = await dispatchGrantedLaneActionsLocked(instanceId, instKey, boundTid, baseWorkerReq, callerOwner);
                    if (out.status === 'executed') {
                        flushedTasks.push(...out.tasks);
                        peerToRun = out.pendingPeer;
                        if (!peerToRun) executed += 1;
                    } else if (out.status === 'dropped') {
                        dropped += 1;
                    }
                });
                if (peerToRun) {
                    const { instOwner, ...execArgs } = peerToRun;
                    const peerRes = await runtime.executePeerAndFinalize({ ...execArgs, _autoDepth: 0, quietLog: true });
                    if (Array.isArray(peerRes._tasks)) {
                        for (const t of peerRes._tasks) flushedTasks.push(instOwner ? { ...t, _owner: instOwner } : t);
                    }
                    executed += 1;
                }
                continue;
            }

            // ── C. v1.8 AssistPolicy Bounded Auto-Resume (`assist_resume:<suspTid>`) ─
            if (actionId.startsWith('assist_resume:')) {
                const suspTid = actionId.slice('assist_resume:'.length);
                const rawPeek = await redis.get(instKey);
                if (!rawPeek) {
                    if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, member).catch(() => {});
                    dropped += 1;
                    continue;
                }
                const curInst = JSON.parse(rawPeek);
                if (callerOwner && callerOwner.field && !matchesOwner(callerOwner, curInst)) {
                    continue;
                }
                const prof = await loadProfile(curInst.profileId).catch(() => null);
                if (prof && prof.reviewState === 'PENDING_REVIEW') {
                    if (typeof redis.zAdd === 'function') {
                        await redis.zAdd(DELAYED_ZSET, [{ score: now + 5000, value: member }]).catch(() => {});
                    }
                    continue;
                }
                if (typeof redis.zRem === 'function') {
                    const removed = await redis.zRem(DELAYED_ZSET, member);
                    if (!removed) continue;
                }
                if (!prof) {
                    dropped += 1;
                    continue;
                }
                try {
                    assertActivatedProfile(prof, curInst.profileId, 'auto-resume');
                } catch (_) {
                    dropped += 1;
                    continue;
                }
                const latestTid = Array.isArray(curInst.history) ? curInst.history.at(-1)?.transition_id || null : null;
                const pendingResume = curInst.assist && curInst.assist.pendingResume;
                if (
                    !curInst.suspension
                    || curInst.suspension.transitionId !== suspTid
                    || latestTid !== suspTid
                    || !pendingResume
                    || pendingResume.transitionId !== suspTid
                ) {
                    dropped += 1;
                    continue;
                }

                const liveDecision = runtime.evaluateAssistPolicy(prof, curInst, curInst.suspension, now);
                if (!liveDecision || liveDecision.disposition !== 'auto_resume') {
                    await withInstanceLock(instKey, () => optimisticUpdate(redis, instKey, (cur) => {
                        if (!cur.assist || !cur.assist.pendingResume || cur.assist.pendingResume.transitionId !== suspTid) return cur;
                        const { pendingResume: _dropPr, ...restAssist } = cur.assist;
                        return {
                            ...cur,
                            assist: {
                                ...restAssist,
                                lastDecision: liveDecision || { disposition: 'hold', reason: 'POLICY_CHANGED', at: now },
                            },
                        };
                    })).catch(() => {});
                    dropped += 1;
                    continue;
                }

                const instOwner = callerOwner || (curInst._ownerScope && curInst._ownerScope.field ? curInst._ownerScope : null);
                const sysReq = instOwner
                    ? { user: 'system.fulfillment', permit: 'admin', constraints: { $owner: instOwner } }
                    : { user: 'system.fulfillment', permit: 'admin' };

                try {
                    const resumed = await runtime.resumeInternal({
                        id: instanceId,
                        resolution: pendingResume.resolution,
                        expectedTransitionId: suspTid,
                        _internalAssist: pendingResume,
                    }, sysReq);
                    const resumedTid = Array.isArray(resumed.history) ? resumed.history.at(-1)?.transition_id || null : null;
                    try {
                        const advRes = await runtime.advance({
                            id: instanceId,
                            event: pendingResume.resumeEvent,
                            reason: pendingResume.resolution,
                            expectedTransitionId: resumedTid,
                        }, sysReq);
                        if (Array.isArray(advRes._tasks)) {
                            for (const t of advRes._tasks) {
                                flushedTasks.push(instOwner ? { ...t, _owner: instOwner } : t);
                            }
                        }
                        executed += 1;
                    } catch (advErr) {
                        const blockReason = advErr && advErr.data && advErr.data.reason;
                        if (blockReason === 'ONCE_ACTION_ALREADY_FIRED' || blockReason === 'NON_REPEATABLE_STATE') {
                            await withInstanceLock(instKey, async () => {
                                try {
                                    await runtime.suspendUnlocked({
                                        id: instanceId,
                                        reason: `assistPolicy degraded to hold: ${advErr.message}`,
                                        reasonCode: 'ASSIST_ONCE_BLOCKED',
                                        expectedTransitionId: resumedTid,
                                    }, sysReq);
                                } catch (_) {
                                    return;
                                }
                                await optimisticUpdate(redis, instKey, (cur) => ({
                                    ...cur,
                                    assist: {
                                        ...(cur.assist || { autoResumes: 0, byRule: {} }),
                                        lastDecision: {
                                            disposition: 'hold',
                                            reason: blockReason,
                                            message: advErr.message,
                                            at: clock.now(),
                                        },
                                    },
                                }));
                            });
                        } else {
                            logger.warn(`assistPolicy resumeEvent '${pendingResume.resumeEvent}' failed on ${instanceId}: ${advErr.message}`);
                        }
                        dropped += 1;
                    }
                } catch (resErr) {
                    logger.warn(`assistPolicy auto-resume skipped on ${instanceId}: ${resErr.message}`);
                    dropped += 1;
                }
                continue;
            }

            // ── D. Standard Declarative Delayed Action (`delayMs` / `notBefore`) ──
            let pendingPeerDispatch = null;

            await withInstanceLock(instKey, async () => {
                const raw = await redis.get(instKey);
                if (!raw) {
                    if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, member).catch(() => {});
                    dropped += 1;
                    return;
                }
                const curInst = JSON.parse(raw);
                if (callerOwner && callerOwner.field && !matchesOwner(callerOwner, curInst)) {
                    return;
                }

                let prof = null;
                try {
                    prof = await loadProfile(curInst.profileId);
                } catch (_) {
                    prof = null;
                }
                if (prof && prof.reviewState === 'PENDING_REVIEW') {
                    if (typeof redis.zAdd === 'function') {
                        await redis.zAdd(DELAYED_ZSET, [{ score: now + 5000, value: member }]).catch(() => {});
                    }
                    return;
                }

                if (typeof redis.zRem === 'function') {
                    const removed = await redis.zRem(DELAYED_ZSET, member);
                    if (!removed) return;
                }

                if (!prof) {
                    dropped += 1;
                    return;
                }
                try {
                    assertActivatedProfile(prof, curInst.profileId, 'flush');
                } catch (_) {
                    dropped += 1;
                    return;
                }

                const pendingList = Array.isArray(curInst.pending_delayed_actions) ? curInst.pending_delayed_actions : [];
                const delayedItem = pendingList.find((d) => d && d.actionId === actionId);
                if (!delayedItem) {
                    dropped += 1;
                    return;
                }

                const latestTid = Array.isArray(curInst.history) ? curInst.history.at(-1)?.transition_id || null : null;
                const isStaleOrHalted = (
                    curInst.state === 'CANCELLED'
                    || curInst.state === 'COMPLETED'
                    || Boolean(curInst.suspension)
                    || latestTid !== delayedItem.transitionId
                );

                if (isStaleOrHalted) {
                    await optimisticUpdate(redis, instKey, (cur) => ({
                        ...cur,
                        pending_delayed_actions: (Array.isArray(cur.pending_delayed_actions) ? cur.pending_delayed_actions : [])
                            .filter((d) => d && d.actionId !== actionId),
                    }));
                    dropped += 1;
                    return;
                }

                const instOwner = callerOwner || (curInst._ownerScope && curInst._ownerScope.field ? curInst._ownerScope : null);
                const baseReq = req || { user: 'system:delay-worker', permit: 'admin' };
                const effectiveReq = instOwner
                    ? { ...baseReq, constraints: { ...(baseReq.constraints || {}), $owner: instOwner } }
                    : baseReq;

                const fireStamp = Math.max(now, delayedItem.fireAt || now);

                if (delayedItem.kind === 'task' && delayedItem.taskSpec) {
                    await optimisticUpdate(redis, instKey, (cur) => ({
                        ...cur,
                        pending_delayed_actions: (Array.isArray(cur.pending_delayed_actions) ? cur.pending_delayed_actions : [])
                            .filter((d) => d && d.actionId !== actionId),
                        lastDelayedAction: { transitionId: delayedItem.transitionId, firedAt: fireStamp },
                    }));
                    flushedTasks.push(instOwner ? { ...delayedItem.taskSpec, _owner: instOwner } : delayedItem.taskSpec);
                    executed += 1;
                    return;
                }

                if (delayedItem.kind === 'peer_rpc_with_callback' && delayedItem.peerSpec) {
                    let minted = null;
                    const updatedInst = await optimisticUpdate(redis, instKey, (cur) => {
                        minted = mintPeerTokenSpec(
                            instanceId,
                            cur.profileId,
                            delayedItem.transitionId,
                            delayedItem.peerSpec,
                            delayedItem.actionIndex,
                            instOwner,
                            effectiveReq?.user,
                            now
                        );
                        const prevPending = Array.isArray(cur.pending_callbacks) ? cur.pending_callbacks : [];
                        const cleanPending = prevPending.filter((cb) => cb && (!cb.expiresAt || cb.expiresAt > now));
                        if (minted) cleanPending.push(minted.pendingEntry);
                        return {
                            ...cur,
                            pending_callbacks: cleanPending.slice(-MAX_PENDING_CALLBACKS),
                            pending_delayed_actions: (Array.isArray(cur.pending_delayed_actions) ? cur.pending_delayed_actions : [])
                                .filter((d) => d && d.actionId !== actionId),
                            lastDelayedAction: { transitionId: delayedItem.transitionId, firedAt: fireStamp },
                        };
                    });

                    if (!minted) {
                        dropped += 1;
                        return;
                    }
                    await storeCallbackTokenRecord(minted.tokenHash, minted.tokenRecord, minted.safeTtl);
                    pendingPeerDispatch = {
                        id: instanceId,
                        key: instKey,
                        baseInstance: updatedInst,
                        fromState: updatedInst.prevState,
                        toState: updatedInst.state,
                        transitionId: delayedItem.transitionId,
                        issuedPeerTokens: [minted],
                        initialTasks: [],
                        req: effectiveReq,
                        instOwner,
                    };
                }
            });

            if (pendingPeerDispatch) {
                const { instOwner, ...execArgs } = pendingPeerDispatch;
                const peerRes = await runtime.executePeerAndFinalize({
                    ...execArgs,
                    _autoDepth: 0,
                    quietLog: true,
                });
                if (Array.isArray(peerRes._tasks) && peerRes._tasks.length > 0) {
                    for (const t of peerRes._tasks) {
                        flushedTasks.push(instOwner ? { ...t, _owner: instOwner } : t);
                    }
                }
                executed += 1;
            }
        }

        return { due: dueMembers.length, executed, dropped, dryRun: false, _tasks: flushedTasks };
    }

    return {
        dispatchGrantedLaneActionsLocked,
        flush,
    };
}

module.exports = { createInstanceDelayedHandlers };
