/**
 * Fulfillment v1.8 Concurrency Primitives (`activeKey` & Cross-Profile Physical `lane`)
 *
 * Implements docs/protocol/zh/fulfillment.md §2.2.3 & §3.4.1:
 *   1. `activeKey`: Scoped by ($owner, profileId). Evaluated & frozen on `instance.create`.
 *      Read-time liveness verification (missing or built-in / `stateGuards` terminal = stale)
 *      plus best-effort eager release on terminal entry. Rejects live conflicts with `-32009`
 *      (`CONFLICT`, `data.reason = 'ACTIVE_KEY_CONFLICT'`).
 *   2. `lane`: Global physical resource lane (`namespace` + `scope`), NOT partitioned by `$owner`.
 *      Cross-process atomic via Redis `WATCH/MULTI/EXEC` (with in-process lock fallback for
 *      unit-test fake Redis). Supports seamless multi-hop continuation across `acquireOnStates`,
 *      `maxConcurrent`, `minIntervalMs` cooldown spacing, read-time holder/queue liveness checks,
 *      `releaseOnSuspendCodes` (default retains lease on suspend), and `cascadeSuspendCodes`
 *      (`LANE_CASCADE` preventive suspension + automatic queue restoration on holder resume).
 */

const crypto = require('crypto');
const jsonrpc = require('../../../library/jsonrpc');
const clock = require('../../../library/clock');
const rules = require('./rules');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LANE_NAMESPACE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_MAX_CONCURRENT = 1;
const DEFAULT_MAX_HOLD_MS = 2 * 60 * 60 * 1000;      // 2 hours
const DEFAULT_QUEUE_TIMEOUT_MS = 45 * 60 * 1000;     // 45 minutes
const LANE_DOC_TTL_SEC = 7 * 24 * 3600;              // safety GC after 7d idle; liveness is read-verified

function isV18TerminalState(state, profile) {
    if (!state) return false;
    if (state === 'COMPLETED' || state === 'CANCELLED') return true;
    return Boolean(
        profile
        && profile.stateGuards
        && typeof profile.stateGuards === 'object'
        && profile.stateGuards[state]
        && profile.stateGuards[state].terminal === true
    );
}

function ownerScopeToken(owner, explicitOwnerVal = undefined) {
    if (!owner || !owner.field) return '_';
    if (Array.isArray(owner.values)) {
        const chosen = explicitOwnerVal !== undefined
            ? explicitOwnerVal
            : (owner.values.length === 1 ? owner.values[0] : owner.values.slice().sort().join('|'));
        return `${owner.field}=${chosen}`;
    }
    return `${owner.field}=${owner.value}`;
}

function createLaneManager({ redis, config, loadProfile, logger }) {
    const INSTANCE_PREFIX   = config.redis.instancePrefix || 'FULFILLMENT:INSTANCE:';
    const ACTIVE_KEY_PREFIX = config.redis.activeKeyPrefix || 'FULFILLMENT:ACTIVEKEY:';
    const LANE_PREFIX       = config.redis.lanePrefix      || 'FULFILLMENT:LANE:';
    const DELAYED_ZSET      = config.redis.delayedQueueZset || 'FULFILLMENT:DELAYED';

    const localKeyLocks = new Map();

    async function withLocalLock(lockKey, fn) {
        const prev = localKeyLocks.get(lockKey) || Promise.resolve();
        let release;
        const next = new Promise((resolve) => { release = resolve; });
        const chain = prev.then(() => next, () => next);
        localKeyLocks.set(lockKey, chain);
        await prev.catch(() => {});
        try {
            return await fn();
        } finally {
            release();
            if (localKeyLocks.get(lockKey) === chain) {
                localKeyLocks.delete(lockKey);
            }
        }
    }

    /**
     * Cross-process atomic read-modify-write on an arbitrary string key (which may not exist yet).
     * Mirrors `library/optimistic.js` WATCH/MULTI/EXEC isolation, plus supports creating or deleting
     * the watched key cleanly.
     */
    async function atomicMutateKey(key, asyncPrepareAndMutate, { maxRetries = 40 } = {}) {
        if (typeof redis.duplicate !== 'function' || typeof redis.watch !== 'function') {
            return withLocalLock(key, async () => {
                const raw = await redis.get(key);
                const { nextValue, ttlSec, result } = await asyncPrepareAndMutate(raw, redis);
                if (nextValue === null) {
                    await redis.del(key);
                } else if (nextValue !== undefined) {
                    await redis.set(key, nextValue, ttlSec ? { EX: ttlSec } : undefined);
                }
                return result;
            });
        }

        return withLocalLock(key, async () => {
            const c = redis.duplicate();
            c.on('error', () => {}); // SAFE: ephemeral duplicate client closed in finally
            await c.connect();
            try {
                for (let attempt = 0; attempt < maxRetries; attempt++) {
                    await c.watch(key);
                    const raw = await c.get(key);
                    let outcome;
                    try {
                        outcome = await asyncPrepareAndMutate(raw, c);
                    } catch (err) {
                        await c.unwatch().catch(() => {});
                        throw err;
                    }
                    const { nextValue, ttlSec, result } = outcome;
                    if (nextValue === undefined) {
                        await c.unwatch().catch(() => {});
                        return result;
                    }
                    let execRes;
                    try {
                        const multi = c.multi();
                        if (nextValue === null) {
                            multi.del(key);
                        } else if (ttlSec) {
                            multi.set(key, nextValue, { EX: ttlSec });
                        } else {
                            multi.set(key, nextValue);
                        }
                        execRes = await multi.exec();
                    } catch (e) {
                        if (e && (e.name === 'WatchError' || /WATCH/i.test(e.message || ''))) {
                            await sleep(Math.floor(Math.random() * 6) + 1);
                            continue;
                        }
                        throw e;
                    }
                    if (execRes === null) {
                        await sleep(Math.floor(Math.random() * 6) + 1);
                        continue;
                    }
                    return result;
                }
                throw jsonrpc.CONFLICT(`Concurrency CAS retries exhausted on ${key}`, { reason: 'CAS_CONFLICT' });
            } finally {
                await c.quit().catch(() => {});
            }
        });
    }

    async function loadProfileSafe(profileId, cache = null) {
        if (!profileId) return null;
        if (cache && cache.has(profileId)) return cache.get(profileId);
        let prof = null;
        try {
            prof = await loadProfile(profileId);
        } catch (_) {
            prof = null;
        }
        if (cache) cache.set(profileId, prof);
        return prof;
    }

    // ── 1. activeKey (Business Active-Instance Deduplication / Mutex) ────────────

    function evaluateActiveKeySpec(profile, draftInstance, logicData, owner, ownerVal) {
        const conc = profile && profile.concurrency;
        if (!conc || typeof conc !== 'object' || conc.activeKey === undefined || conc.activeKey === null) {
            return null;
        }
        let rawVal;
        if (typeof conc.activeKey === 'string') {
            rawVal = conc.activeKey;
        } else if (typeof conc.activeKey === 'object' && !Array.isArray(conc.activeKey)) {
            rawVal = rules.apply(conc.activeKey, logicData);
        } else {
            return null;
        }
        const rawKey = rawVal === undefined || rawVal === null ? '' : String(rawVal).trim();
        if (!rawKey) return null;

        const scopeTok = ownerScopeToken(owner, ownerVal);
        const hash = crypto.createHash('sha256')
            .update(JSON.stringify([scopeTok, String(draftInstance.profileId), rawKey]))
            .digest('hex')
            .slice(0, 32);
        return {
            rawKey,
            indexKey: `${ACTIVE_KEY_PREFIX}${hash}`,
        };
    }

    async function isActiveKeyHolderLive(holderId, client) {
        if (!holderId || typeof holderId !== 'string') return false;
        const raw = await client.get(`${INSTANCE_PREFIX}${holderId}`);
        if (!raw) return false;
        let inst;
        try {
            inst = JSON.parse(raw);
        } catch (_) {
            return false;
        }
        if (!inst || !inst.state) return false;
        // ASSIST_REQUIRED / suspended instances remain active in-flight holders (§2.2.3).
        if (inst.state === 'COMPLETED' || inst.state === 'CANCELLED') return false;
        const prof = await loadProfileSafe(inst.profileId);
        if (isV18TerminalState(inst.state, prof)) return false;
        return true;
    }

    async function claimActiveKey(activeKeySpec, newInstanceId, profile) {
        if (!activeKeySpec || !activeKeySpec.indexKey) return;
        const rejectMsg = (profile && profile.concurrency && typeof profile.concurrency.activeRejectMessage === 'string' && profile.concurrency.activeRejectMessage.trim())
            ? profile.concurrency.activeRejectMessage.trim()
            : 'An active fulfillment instance already exists for this activeKey';

        await atomicMutateKey(activeKeySpec.indexKey, async (rawHolderId, client) => {
            if (rawHolderId && rawHolderId !== newInstanceId) {
                const live = await isActiveKeyHolderLive(rawHolderId, client);
                if (live) {
                    throw jsonrpc.CONFLICT(rejectMsg, { reason: 'ACTIVE_KEY_CONFLICT' });
                }
            }
            return {
                nextValue: newInstanceId,
                ttlSec: LANE_DOC_TTL_SEC,
                result: true,
            };
        });
    }

    async function releaseActiveKeyIfHeld(instance) {
        const ak = instance && instance.activeKey;
        if (!ak || !ak.indexKey || !instance.id) return;
        try {
            await atomicMutateKey(ak.indexKey, async (rawHolderId) => {
                if (rawHolderId !== instance.id) {
                    return { nextValue: undefined, result: false };
                }
                return { nextValue: null, result: true };
            });
        } catch (err) {
            logger.warn(`releaseActiveKeyIfHeld(${instance.id}) skipped: ${err.message}`);
        }
    }

    // ── 2. Cross-Profile Shared Physical Resource `lane` ─────────────────────────

    function resolveLaneTarget(profile, logicData) {
        const lane = profile && profile.concurrency && profile.concurrency.lane;
        if (!lane || typeof lane !== 'object' || Array.isArray(lane)) return null;
        const namespace = typeof lane.namespace === 'string' ? lane.namespace.trim() : '';
        if (!LANE_NAMESPACE_RE.test(namespace)) return null;
        const acquireStates = Array.isArray(lane.acquireOnStates) ? lane.acquireOnStates : [];
        if (acquireStates.length === 0) return null;

        let rawScope;
        if (typeof lane.scope === 'string') {
            rawScope = lane.scope;
        } else if (lane.scope && typeof lane.scope === 'object' && !Array.isArray(lane.scope)) {
            rawScope = rules.apply(lane.scope, logicData);
        } else {
            rawScope = '';
        }
        const scope = rawScope === undefined || rawScope === null ? '' : String(rawScope).trim();
        if (!scope) return null; // §2.2.3: empty scope => instance not constrained by lane

        const scopeHash = crypto.createHash('sha256').update(scope).digest('hex').slice(0, 32);
        return {
            namespace,
            scope,
            laneKey: `${LANE_PREFIX}${namespace}:${scopeHash}`,
            acquireSet: new Set(acquireStates),
            maxConcurrent: Number.isInteger(lane.maxConcurrent) ? Math.max(1, Math.min(lane.maxConcurrent, 32)) : DEFAULT_MAX_CONCURRENT,
            minIntervalMs: (typeof lane.minIntervalMs === 'number' && Number.isFinite(lane.minIntervalMs) && lane.minIntervalMs > 0)
                ? Math.min(Math.trunc(lane.minIntervalMs), 3600000)
                : 0,
            maxHoldMs: (typeof lane.maxHoldMs === 'number' && Number.isFinite(lane.maxHoldMs) && lane.maxHoldMs > 0)
                ? Math.trunc(lane.maxHoldMs)
                : DEFAULT_MAX_HOLD_MS,
            queueTimeoutMs: (typeof lane.queueTimeoutMs === 'number' && Number.isFinite(lane.queueTimeoutMs) && lane.queueTimeoutMs > 0)
                ? Math.trunc(lane.queueTimeoutMs)
                : DEFAULT_QUEUE_TIMEOUT_MS,
            onQueueTimeout: lane.onQueueTimeout || null,
            releaseOnSuspendCodes: new Set(Array.isArray(lane.releaseOnSuspendCodes) ? lane.releaseOnSuspendCodes : []),
            cascadeSuspendCodes: new Set(Array.isArray(lane.cascadeSuspendCodes) ? lane.cascadeSuspendCodes : []),
        };
    }

    function parseLaneDoc(raw, namespace = '') {
        if (!raw) {
            return {
                namespace,
                holders: [],
                queue: [],
                cascaded: [],
                lastGrantAt: 0,
                minIntervalMs: 0,
                maxConcurrent: DEFAULT_MAX_CONCURRENT,
                updatedAt: 0,
            };
        }
        try {
            const parsed = JSON.parse(raw);
            return {
                namespace: parsed.namespace || namespace,
                holders: Array.isArray(parsed.holders) ? parsed.holders : [],
                queue: Array.isArray(parsed.queue) ? parsed.queue : [],
                cascaded: Array.isArray(parsed.cascaded) ? parsed.cascaded : [],
                lastGrantAt: Number(parsed.lastGrantAt) || 0,
                minIntervalMs: Number(parsed.minIntervalMs) || 0,
                maxConcurrent: Number.isInteger(parsed.maxConcurrent) ? parsed.maxConcurrent : DEFAULT_MAX_CONCURRENT,
                updatedAt: Number(parsed.updatedAt) || 0,
            };
        } catch (_) {
            return {
                namespace,
                holders: [],
                queue: [],
                cascaded: [],
                lastGrantAt: 0,
                minIntervalMs: 0,
                maxConcurrent: DEFAULT_MAX_CONCURRENT,
                updatedAt: 0,
            };
        }
    }

    /**
     * Read-time liveness verification for holders & queue entries (§2.2.3 item 3).
     * `overrideLive` lets an in-progress transition declare its own target state before/during commit.
     * `acquiringUntil` protects in-flight transitions across the async Step 8 -> Step 9 CAS window (F-01).
     */
    async function pruneLaneDoc(doc, laneKey, client, overrideLive = null, now = clock.now()) {
        const profCache = new Map();
        const candidateIds = Array.from(new Set([
            ...doc.holders.map((h) => h && h.instanceId),
            ...doc.queue.map((q) => q && q.instanceId),
            ...doc.cascaded.map((c) => c && c.instanceId),
        ].filter(Boolean)));

        const instMap = new Map();
        if (candidateIds.length > 0) {
            const raws = await client.mGet(candidateIds.map((id) => `${INSTANCE_PREFIX}${id}`));
            candidateIds.forEach((id, idx) => {
                if (!raws[idx]) return;
                try { instMap.set(id, JSON.parse(raws[idx])); } catch (_) { /* skip */ }
            });
        }

        const nextHolders = [];
        for (const h of doc.holders) {
            if (!h || !h.instanceId) continue;
            if (overrideLive && overrideLive.instanceId === h.instanceId) {
                if (overrideLive.keepHolder) nextHolders.push(h);
                continue;
            }
            const inst = instMap.get(h.instanceId);
            if (!inst) continue;
            const prof = await loadProfileSafe(inst.profileId, profCache);
            if (isV18TerminalState(inst.state, prof)) continue;
            if (inst.lane && inst.lane.laneKey && inst.lane.laneKey !== laneKey) continue;

            if (h.acquiringUntil && now < h.acquiringUntil && !inst.suspension) {
                nextHolders.push(h);
                continue;
            }

            const pLane = prof && prof.concurrency && prof.concurrency.lane;
            const acqSet = new Set(Array.isArray(pLane && pLane.acquireOnStates) ? pLane.acquireOnStates : []);
            const relSet = new Set(Array.isArray(pLane && pLane.releaseOnSuspendCodes) ? pLane.releaseOnSuspendCodes : []);
            if (inst.suspension) {
                if (!acqSet.has(inst.suspension.blockedState)) continue;
                if (
                    inst.suspension.reasonCode === 'LANE_HOLD_TIMEOUT'
                    || inst.suspension.laneReleasedReason === 'LANE_HOLD_TIMEOUT'
                    || relSet.has(inst.suspension.reasonCode)
                ) {
                    continue;
                }
                nextHolders.push(h);
            } else if (acqSet.has(inst.state)) {
                nextHolders.push(h);
            }
        }

        const nextQueue = [];
        for (const q of doc.queue) {
            if (!q || !q.instanceId) continue;
            if (overrideLive && overrideLive.instanceId === q.instanceId) continue;
            const inst = instMap.get(q.instanceId);
            if (!inst || inst.suspension) continue;
            const prof = await loadProfileSafe(inst.profileId, profCache);
            if (isV18TerminalState(inst.state, prof)) continue;
            if (inst.lane && inst.lane.laneKey && inst.lane.laneKey !== laneKey) continue;

            if (q.acquiringUntil && now < q.acquiringUntil) {
                const curTidInFlight = Array.isArray(inst.history) ? inst.history.at(-1)?.transition_id || null : null;
                if (!inst.lane || !q.transitionId || !curTidInFlight || curTidInFlight === q.transitionId) {
                    nextQueue.push(q);
                    continue;
                }
            }

            const pLane = prof && prof.concurrency && prof.concurrency.lane;
            const acqSet = new Set(Array.isArray(pLane && pLane.acquireOnStates) ? pLane.acquireOnStates : []);
            if (!acqSet.has(inst.state)) continue;
            const curTid = Array.isArray(inst.history) ? inst.history.at(-1)?.transition_id || null : null;
            if (q.transitionId && curTid && curTid !== q.transitionId) continue;
            nextQueue.push(q);
        }

        const nextCascaded = [];
        for (const c of doc.cascaded) {
            if (!c || !c.instanceId) continue;
            const inst = instMap.get(c.instanceId);
            if (!inst || !inst.suspension || inst.suspension.reasonCode !== 'LANE_CASCADE') continue;
            nextCascaded.push(c);
        }

        return {
            ...doc,
            holders: nextHolders,
            queue: nextQueue,
            cascaded: nextCascaded,
        };
    }

    async function scheduleDelayedMarker(member, fireAt) {
        if (typeof redis.zAdd === 'function') {
            await redis.zAdd(DELAYED_ZSET, [{ score: fireAt, value: member }]);
        }
    }

    /**
     * Acquire, seamlessly continue, or queue on a lane during `advance` (Step 8).
     */
    async function acquireOrContinue({ instanceId, profile, transitionId, currentLane, logicData, now }) {
        const spec = resolveLaneTarget(profile, logicData);
        if (!spec) {
            return { spec: null, decision: null };
        }

        let wakeMarker = null;
        const decision = await atomicMutateKey(spec.laneKey, async (raw, client) => {
            wakeMarker = null;
            const parsed = parseLaneDoc(raw, spec.namespace);
            const alreadyHeldInInstance = Boolean(
                currentLane
                && currentLane.status === 'GRANTED'
                && currentLane.laneKey === spec.laneKey
            );
            const doc = await pruneLaneDoc(parsed, spec.laneKey, client, {
                instanceId,
                keepHolder: alreadyHeldInInstance,
            }, now);

            const existingHolder = doc.holders.find((h) => h.instanceId === instanceId);
            if (existingHolder) {
                // Seamless multi-hop continuation across acquireOnStates (§2.2.3)
                existingHolder.acquiringUntil = now + 10000;
                doc.updatedAt = now;
                doc.minIntervalMs = Math.max(doc.minIntervalMs || 0, spec.minIntervalMs);
                return {
                    nextValue: JSON.stringify(doc),
                    ttlSec: LANE_DOC_TTL_SEC,
                    result: {
                        status: 'GRANTED',
                        continued: true,
                        position: 0,
                        laneState: {
                            namespace: spec.namespace,
                            scope: spec.scope,
                            laneKey: spec.laneKey,
                            status: 'GRANTED',
                            grantedAt: existingHolder.grantedAt || now,
                            stateGrantedAt: now,
                        },
                        clientLane: { status: 'GRANTED', position: 0 },
                    },
                };
            }

            const effMaxConcurrent = doc.holders.length > 0
                ? Math.min(spec.maxConcurrent, doc.maxConcurrent || spec.maxConcurrent)
                : spec.maxConcurrent;
            const effMinInterval = Math.max(spec.minIntervalMs, doc.minIntervalMs || 0);
            const earliestGrantAt = (doc.lastGrantAt > 0 && effMinInterval > 0)
                ? (doc.lastGrantAt + effMinInterval)
                : 0;
            const canGrantNow = (
                doc.holders.length < effMaxConcurrent
                && doc.queue.length === 0
                && now >= earliestGrantAt
            );

            if (canGrantNow) {
                doc.holders.push({
                    instanceId,
                    profileId: profile.id,
                    transitionId,
                    grantedAt: now,
                    acquiringUntil: now + 10000,
                });
                doc.lastGrantAt = now;
                doc.minIntervalMs = spec.minIntervalMs;
                doc.maxConcurrent = doc.holders.length === 1
                    ? spec.maxConcurrent
                    : Math.min(doc.maxConcurrent || spec.maxConcurrent, spec.maxConcurrent);
                doc.updatedAt = now;
                return {
                    nextValue: JSON.stringify(doc),
                    ttlSec: LANE_DOC_TTL_SEC,
                    result: {
                        status: 'GRANTED',
                        continued: false,
                        position: 0,
                        laneState: {
                            namespace: spec.namespace,
                            scope: spec.scope,
                            laneKey: spec.laneKey,
                            status: 'GRANTED',
                            grantedAt: now,
                            stateGrantedAt: now,
                        },
                        clientLane: { status: 'GRANTED', position: 0 },
                    },
                };
            }

            // Queue FIFO without clobbering active holder's minIntervalMs or maxConcurrent (F-07c)
            doc.queue = doc.queue.filter((q) => q.instanceId !== instanceId);
            doc.queue.push({
                instanceId,
                profileId: profile.id,
                transitionId,
                queuedAt: now,
                acquiringUntil: now + 10000,
                minIntervalMs: spec.minIntervalMs,
                maxConcurrent: spec.maxConcurrent,
            });
            const position = doc.queue.length;
            doc.minIntervalMs = Math.max(doc.minIntervalMs || 0, spec.minIntervalMs);
            if (doc.holders.length === 0) {
                doc.maxConcurrent = spec.maxConcurrent;
            }
            doc.updatedAt = now;

            if (doc.holders.length < effMaxConcurrent && position === 1 && earliestGrantAt > now) {
                wakeMarker = {
                    member: `${instanceId}|lane_wake:${transitionId}`,
                    fireAt: earliestGrantAt,
                };
            }

            return {
                nextValue: JSON.stringify(doc),
                ttlSec: LANE_DOC_TTL_SEC,
                result: {
                    status: 'QUEUED',
                    continued: false,
                    position,
                    laneState: {
                        namespace: spec.namespace,
                        scope: spec.scope,
                        laneKey: spec.laneKey,
                        status: 'QUEUED',
                        queuedAt: now,
                        position,
                    },
                    clientLane: { status: 'QUEUED', position },
                },
            };
        });

        if (wakeMarker) {
            await scheduleDelayedMarker(wakeMarker.member, wakeMarker.fireAt);
        }

        return { spec, decision };
    }

    /**
     * Promote due head waiter(s) on a lane and schedule immediate action dispatch via `FULFILLMENT:DELAYED`.
     * When `releaseInstanceId` is provided, also extracts any `doc.cascaded` waiters tied to that holder (F-06).
     */
    async function releaseOrPumpLane(laneKey, { releaseInstanceId = null, now = clock.now() } = {}) {
        if (!laneKey) return { grantedWaiters: [], nextWakeMarker: null, cascadedWaitersToResume: [] };

        let grantedWaiters = [];
        let nextWakeMarker = null;
        let cascadedWaitersToResume = [];

        await atomicMutateKey(laneKey, async (raw, client) => {
            grantedWaiters = [];
            nextWakeMarker = null;
            cascadedWaitersToResume = [];
            if (!raw) return { nextValue: undefined, result: null };

            const parsed = parseLaneDoc(raw);
            const doc = await pruneLaneDoc(
                parsed,
                laneKey,
                client,
                releaseInstanceId ? { instanceId: releaseInstanceId, keepHolder: false } : null,
                now
            );

            if (releaseInstanceId) {
                doc.holders = doc.holders.filter((h) => h.instanceId !== releaseInstanceId);
                doc.queue = doc.queue.filter((q) => q.instanceId !== releaseInstanceId);
                if (doc.cascaded.length > 0) {
                    cascadedWaitersToResume = doc.cascaded.filter((c) => c.cascadedFrom === releaseInstanceId);
                    doc.cascaded = doc.cascaded.filter((c) => c.cascadedFrom !== releaseInstanceId);
                }
            }

            while (doc.queue.length > 0) {
                const head = doc.queue[0];
                const headCap = Number.isInteger(head.maxConcurrent) ? head.maxConcurrent : DEFAULT_MAX_CONCURRENT;
                const cap = doc.holders.length > 0
                    ? Math.min(headCap, doc.maxConcurrent || headCap)
                    : headCap;
                if (doc.holders.length >= cap) break;

                const minInt = Math.max(Number(head.minIntervalMs) || 0, doc.minIntervalMs || 0);
                const earliest = (doc.lastGrantAt > 0 && minInt > 0) ? (doc.lastGrantAt + minInt) : 0;
                if (now < earliest) {
                    nextWakeMarker = {
                        member: `${head.instanceId}|lane_wake:${head.transitionId}`,
                        fireAt: earliest,
                    };
                    break;
                }

                doc.queue.shift();
                doc.holders.push({
                    instanceId: head.instanceId,
                    profileId: head.profileId,
                    transitionId: head.transitionId,
                    grantedAt: now,
                    acquiringUntil: now + 10000,
                });
                doc.lastGrantAt = now;
                doc.minIntervalMs = Number(head.minIntervalMs) || 0;
                doc.maxConcurrent = doc.holders.length === 1
                    ? headCap
                    : Math.min(doc.maxConcurrent || headCap, headCap);
                grantedWaiters.push({
                    instanceId: head.instanceId,
                    profileId: head.profileId,
                    transitionId: head.transitionId,
                    grantedAt: now,
                });
            }

            if (doc.holders.length === 0 && doc.queue.length === 0 && doc.cascaded.length === 0 && doc.lastGrantAt === 0) {
                return { nextValue: null, result: null };
            }
            doc.updatedAt = now;
            return {
                nextValue: JSON.stringify(doc),
                ttlSec: LANE_DOC_TTL_SEC,
                result: doc,
            };
        });

        for (const gw of grantedWaiters) {
            await scheduleDelayedMarker(`${gw.instanceId}|lane_dispatch:${gw.transitionId}`, now);
        }
        if (nextWakeMarker) {
            await scheduleDelayedMarker(nextWakeMarker.member, nextWakeMarker.fireAt);
        }

        return { grantedWaiters, nextWakeMarker, cascadedWaitersToResume };
    }

    /**
     * Handle lane state when an instance suspends (`releaseOnSuspendCodes` + `cascadeSuspendCodes`).
     */
    async function onInstanceSuspended({ instance, profile, reasonCode, cascadeHolderId = null, now = clock.now() }) {
        const curLane = instance && instance.lane;
        if (!curLane || !curLane.laneKey) {
            return { released: false, waitersToCascade: [] };
        }

        const pLane = profile && profile.concurrency && profile.concurrency.lane;
        const releaseSet = new Set(Array.isArray(pLane && pLane.releaseOnSuspendCodes) ? pLane.releaseOnSuspendCodes : []);
        const cascadeSet = new Set(Array.isArray(pLane && pLane.cascadeSuspendCodes) ? pLane.cascadeSuspendCodes : []);

        const isHolder = curLane.status === 'GRANTED';
        const shouldRelease = !isHolder || reasonCode === 'LANE_HOLD_TIMEOUT' || releaseSet.has(reasonCode);
        const shouldCascade = isHolder && cascadeSet.has(reasonCode);
        const effCascadedFrom = cascadeHolderId || (instance.suspension && instance.suspension.cascadedFrom) || null;

        let waitersToCascade = [];

        await atomicMutateKey(curLane.laneKey, async (raw, client) => {
            waitersToCascade = [];
            if (!raw) return { nextValue: undefined, result: null };
            const parsed = parseLaneDoc(raw, curLane.namespace);
            const doc = await pruneLaneDoc(parsed, curLane.laneKey, client, {
                instanceId: instance.id,
                keepHolder: isHolder && !shouldRelease,
            }, now);

            if (!isHolder) {
                doc.queue = doc.queue.filter((q) => q.instanceId !== instance.id);
                if (reasonCode === 'LANE_CASCADE' && effCascadedFrom) {
                    if (!doc.cascaded.some((c) => c.instanceId === instance.id)) {
                        doc.cascaded.push({
                            instanceId: instance.id,
                            profileId: instance.profileId,
                            cascadedFrom: effCascadedFrom,
                            at: now,
                        });
                    }
                }
            } else {
                if (shouldCascade && doc.queue.length > 0) {
                    waitersToCascade = [...doc.queue];
                    for (const w of waitersToCascade) {
                        if (!doc.cascaded.some((c) => c.instanceId === w.instanceId)) {
                            doc.cascaded.push({
                                instanceId: w.instanceId,
                                profileId: w.profileId,
                                cascadedFrom: instance.id,
                                at: now,
                            });
                        }
                    }
                    doc.queue = [];
                }
                if (shouldRelease) {
                    doc.holders = doc.holders.filter((h) => h.instanceId !== instance.id);
                }
            }

            doc.updatedAt = now;
            return {
                nextValue: JSON.stringify(doc),
                ttlSec: LANE_DOC_TTL_SEC,
                result: doc,
            };
        });

        // Wake / re-arm next FIFO waiter when a holder releases without cascading OR when a queued head waiter suspends (F-07b)
        if ((isHolder && shouldRelease && !shouldCascade) || (!isHolder && reasonCode !== 'LANE_CASCADE')) {
            await releaseOrPumpLane(curLane.laneKey, { now });
        }

        return { released: shouldRelease, waitersToCascade, laneKey: curLane.laneKey };
    }

    /**
     * Claim cascaded waiter IDs tied to `holderId` when `holderId` resumes, and ensure `holderId`
     * re-acquires or continues its lane lease on `blockedState`.
     */
    async function onInstanceResumed({ instance, profile, transitionId, logicData, now = clock.now(), wasCascadedWaiter = false }) {
        const spec = resolveLaneTarget(profile, logicData);
        if (!spec || !spec.acquireSet.has(instance.state)) {
            return { laneState: null, cascadedWaitersToResume: [], wakeWaiterNow: false };
        }

        let cascadedWaitersToResume = [];
        let wakeMarker = null;
        let dispatchNow = false;

        const laneState = await atomicMutateKey(spec.laneKey, async (raw, client) => {
            cascadedWaitersToResume = [];
            wakeMarker = null;
            dispatchNow = false;
            const parsed = parseLaneDoc(raw, spec.namespace);
            const keepExisting = Boolean(
                !wasCascadedWaiter
                && instance.lane
                && instance.lane.status === 'GRANTED'
                && instance.lane.laneKey === spec.laneKey
            );
            const doc = await pruneLaneDoc(parsed, spec.laneKey, client, {
                instanceId: instance.id,
                keepHolder: keepExisting,
            }, now);

            if (!wasCascadedWaiter && doc.cascaded.length > 0) {
                cascadedWaitersToResume = doc.cascaded.filter((c) => c.cascadedFrom === instance.id);
                doc.cascaded = doc.cascaded.filter((c) => c.cascadedFrom !== instance.id);
            } else if (wasCascadedWaiter) {
                doc.cascaded = doc.cascaded.filter((c) => c.instanceId !== instance.id);
            }

            const existingHolder = doc.holders.find((h) => h.instanceId === instance.id);
            if (existingHolder) {
                existingHolder.acquiringUntil = now + 10000;
                doc.updatedAt = now;
                return {
                    nextValue: JSON.stringify(doc),
                    ttlSec: LANE_DOC_TTL_SEC,
                    result: {
                        namespace: spec.namespace,
                        scope: spec.scope,
                        laneKey: spec.laneKey,
                        status: 'GRANTED',
                        grantedAt: existingHolder.grantedAt || now,
                        stateGrantedAt: now,
                    },
                };
            }

            const effMaxConcurrent = doc.holders.length > 0
                ? Math.min(spec.maxConcurrent, doc.maxConcurrent || spec.maxConcurrent)
                : spec.maxConcurrent;
            const effMinInterval = Math.max(spec.minIntervalMs, doc.minIntervalMs || 0);
            const earliestGrantAt = (doc.lastGrantAt > 0 && effMinInterval > 0)
                ? (doc.lastGrantAt + effMinInterval)
                : 0;
            const canGrantNow = (
                doc.holders.length < effMaxConcurrent
                && doc.queue.length === 0
                && now >= earliestGrantAt
            );

            if (canGrantNow) {
                doc.holders.push({
                    instanceId: instance.id,
                    profileId: profile.id,
                    transitionId,
                    grantedAt: now,
                    acquiringUntil: now + 10000,
                });
                doc.lastGrantAt = now;
                doc.minIntervalMs = spec.minIntervalMs;
                doc.maxConcurrent = doc.holders.length === 1
                    ? spec.maxConcurrent
                    : Math.min(doc.maxConcurrent || spec.maxConcurrent, spec.maxConcurrent);
                doc.updatedAt = now;
                if (wasCascadedWaiter) dispatchNow = true;
                return {
                    nextValue: JSON.stringify(doc),
                    ttlSec: LANE_DOC_TTL_SEC,
                    result: {
                        namespace: spec.namespace,
                        scope: spec.scope,
                        laneKey: spec.laneKey,
                        status: 'GRANTED',
                        grantedAt: now,
                        stateGrantedAt: now,
                    },
                };
            }

            doc.queue = doc.queue.filter((q) => q.instanceId !== instance.id);
            doc.queue.push({
                instanceId: instance.id,
                profileId: profile.id,
                transitionId,
                queuedAt: now,
                acquiringUntil: now + 10000,
                minIntervalMs: spec.minIntervalMs,
                maxConcurrent: spec.maxConcurrent,
            });
            const position = doc.queue.length;
            doc.minIntervalMs = Math.max(doc.minIntervalMs || 0, spec.minIntervalMs);
            if (doc.holders.length === 0) {
                doc.maxConcurrent = spec.maxConcurrent;
            }
            if (doc.holders.length < effMaxConcurrent && position === 1 && earliestGrantAt > now) {
                wakeMarker = {
                    member: `${instance.id}|lane_wake:${transitionId}`,
                    fireAt: earliestGrantAt,
                };
            }
            doc.updatedAt = now;
            return {
                nextValue: JSON.stringify(doc),
                ttlSec: LANE_DOC_TTL_SEC,
                result: {
                    namespace: spec.namespace,
                    scope: spec.scope,
                    laneKey: spec.laneKey,
                    status: 'QUEUED',
                    queuedAt: now,
                    position,
                },
            };
        });

        if (dispatchNow) {
            await scheduleDelayedMarker(`${instance.id}|lane_dispatch:${transitionId}`, now);
        }
        if (wakeMarker) {
            await scheduleDelayedMarker(wakeMarker.member, wakeMarker.fireAt);
        }

        return { laneState, cascadedWaitersToResume };
    }

    return {
        isV18TerminalState,
        evaluateActiveKeySpec,
        claimActiveKey,
        releaseActiveKeyIfHeld,
        resolveLaneTarget,
        acquireOrContinue,
        releaseOrPumpLane,
        onInstanceSuspended,
        onInstanceResumed,
    };
}

module.exports = {
    createLaneManager,
    isV18TerminalState,
};
