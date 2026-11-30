const crypto = require('crypto');
const jsonrpc = require('../../../library/jsonrpc');
const rules = require('./rules');
const { createLogger } = require('../../../library/logger');
const { walContext } = require('../../../library/entity');
const { optimisticUpdate } = require('../../../library/optimistic');
const { createPeerRelay } = require('../../../library/peer-relay');
const { isSafeMetaSourceMethod } = require('./lint');
const clock = require('../../../library/clock');

const logger = createLogger('fulfillment:instance');
const DEFAULT_CALLBACK_TTL_MS = 60 * 60 * 1000;          // 1 hour
const MAX_CALLBACK_TTL_MS     = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_PENDING_CALLBACKS   = 16;
const STATE_NAME_RE           = /^[A-Z][A-Z0-9_]{0,63}$/;
const PROTO_KEYS              = new Set(['__proto__', 'constructor', 'prototype']);
// ADR-002: never persist bearer capability tokens into instance.meta / history.meta_update.
const sensitiveFields         = ['callbackToken', 'callback_token'];
const SENSITIVE_META_KEY_RE   = /^callback_?token$/i;
const SAFE_META_KEY_RE        = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function isSafeMetaKey(k) {
    return typeof k === 'string'
        && SAFE_META_KEY_RE.test(k)
        && !PROTO_KEYS.has(k)
        && !k.startsWith('_')
        && !sensitiveFields.includes(k)
        && !SENSITIVE_META_KEY_RE.test(k);
}

const FLCB_INLINE_RE          = /flcb_[A-Za-z0-9_-]{8,}/g;

function scrubMetaValue(val, depth = 0) {
    if (depth > 8) return null;
    if (typeof val === 'string') {
        return val.includes('flcb_') ? val.replace(FLCB_INLINE_RE, '[REDACTED_FLCB]') : val;
    }
    if (Array.isArray(val)) {
        return val.map((item) => scrubMetaValue(item, depth + 1));
    }
    if (val && typeof val === 'object') {
        return stripSensitiveMeta(val, depth + 1);
    }
    return val;
}

function stripSensitiveMeta(raw, depth = 0) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || depth > 8) return {};
    const copy = {};
    for (const [k, v] of Object.entries(raw)) {
        if (PROTO_KEYS.has(k) || k.startsWith('_') || sensitiveFields.includes(k) || SENSITIVE_META_KEY_RE.test(k)) continue;
        copy[k] = scrubMetaValue(v, depth + 1);
    }
    return copy;
}

function sanitizePeerResult(val) {
    if (val === undefined) return null;
    return scrubMetaValue(val, 0);
}

function enforceOwnerMetaField(metaObj, owner, instanceRecord = null) {
    if (!metaObj || typeof metaObj !== 'object' || Array.isArray(metaObj)) return metaObj;
    const scopeField = (instanceRecord && instanceRecord._ownerScope && instanceRecord._ownerScope.field)
        || (owner && owner.field)
        || null;
    if (!scopeField) return metaObj;
    const expectedVal = (instanceRecord && instanceRecord._ownerScope && instanceRecord._ownerScope.value !== undefined)
        ? instanceRecord._ownerScope.value
        : (instanceRecord && instanceRecord[scopeField] !== undefined)
            ? instanceRecord[scopeField]
            : (owner && !Array.isArray(owner.values) ? owner.value : undefined);
    if (expectedVal !== undefined && Object.prototype.hasOwnProperty.call(metaObj, scopeField)) {
        metaObj[scopeField] = expectedVal;
    }
    return metaObj;
}

/**
 * Fulfillment Instance Logic
 * @why Implements the state machine lifecycle for a fulfillment record.
 *      Instances are custom entities (not entity factory) because state transitions
 *      require conditional logic and action dispatch beyond standard CRUD.
 */
module.exports = (redis, config, relay = null) => {

    const PREFIX        = config.redis.instancePrefix;
    const INDEX         = config.redis.instanceIndex;
    const SOURCE_PREFIX = config.redis.sourceIndexPrefix   || 'FULFILLMENT:SOURCE:';
    const CBTOKEN_PREF  = config.redis.callbackTokenPrefix || 'FULFILLMENT:CBTOKEN:';
    const DELAYED_ZSET  = config.redis.delayedQueueZset    || 'FULFILLMENT:DELAYED';
    const MAX_ACTION_DELAY_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days
    const instanceLocks = new Map();

    function computeActionDelayMs(action, logicData, now) {
        if (!action || typeof action !== 'object') return 0;
        let delayPart = 0;
        if (action.delayMs !== undefined && action.delayMs !== null) {
            const raw = (typeof action.delayMs === 'object') ? rules.apply(action.delayMs, logicData) : action.delayMs;
            const n = Number(raw);
            if (Number.isFinite(n) && n > 0) delayPart = Math.trunc(n);
        }
        let notBeforePart = 0;
        if (action.notBefore !== undefined && action.notBefore !== null) {
            const raw = (typeof action.notBefore === 'object') ? rules.apply(action.notBefore, logicData) : action.notBefore;
            const targetMs = clock.toMsOr(raw, null);
            if (typeof targetMs === 'number' && Number.isFinite(targetMs) && targetMs > now) {
                notBeforePart = Math.trunc(targetMs - now);
            }
        }
        return Math.min(MAX_ACTION_DELAY_MS, Math.max(0, delayPart, notBeforePart));
    }

    function mintPeerTokenSpec(id, profileId, transitionId, act, idx, owner, issuedBy, now) {
        const cbSpec = act.callback || {};
        const rawAllowed = Array.isArray(cbSpec.allowedEvents) ? cbSpec.allowedEvents : [];
        const cleanEvents = Array.from(new Set(rawAllowed.filter((e) => typeof e === 'string' && e.trim()).map((e) => e.trim())));
        if (cleanEvents.length === 0) return null;

        const safeTtl = Math.max(1000, Math.min(Number(cbSpec.ttlMs) || DEFAULT_CALLBACK_TTL_MS, MAX_CALLBACK_TTL_MS));
        const rawToken = `flcb_${crypto.randomBytes(24).toString('hex')}`;
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const tokenId = `cbt_${tokenHash.slice(0, 12)}`;
        const expiresAt = now + safeTtl;

        return {
            actionIndex: idx,
            action: act,
            rawToken,
            tokenHash,
            safeTtl,
            pendingEntry: {
                tokenId,
                allowedEvents: cleanEvents,
                expectedTransitionId: transitionId,
                createdAt: now,
                expiresAt,
            },
            tokenRecord: {
                tokenId,
                instanceId: id,
                profileId,
                allowedEvents: cleanEvents,
                expectedTransitionId: transitionId,
                owner: owner || null,
                issuedBy: issuedBy || null,
                createdAt: now,
                expiresAt,
            },
        };
    }

    async function withInstanceLock(key, fn) {
        const prev = instanceLocks.get(key) || Promise.resolve();
        let release;
        const next = new Promise((resolve) => { release = resolve; });
        const chain = prev.then(() => next, () => next);
        instanceLocks.set(key, chain);
        await prev.catch(() => {});
        try {
            return await fn();
        } finally {
            release();
            if (instanceLocks.get(key) === chain) {
                instanceLocks.delete(key);
            }
        }
    }

    function getInstanceKey(id) {
        if (!id) throw jsonrpc.MISSING_PARAM('id');
        if (typeof id !== 'string' || id.includes(':') || /[\s*?\x00-\x1f]/.test(id)) {
            throw jsonrpc.INVALID_PARAM('id must be a valid string without colons, whitespace, or control characters');
        }
        return `${PREFIX}${id}`;
    }

    function resolveOwner(req) {
        return walContext.getStore()?.owner || req?.constraints?.$owner || req?.$owner || null;
    }

    function matchesOwner(owner, record) {
        if (!owner) return true;
        if (!owner.field || !record) return false;
        const recVal = record[owner.field] !== undefined ? record[owner.field] : record.meta?.[owner.field];
        if (Array.isArray(owner.values)) {
            const clean = owner.values.filter((v) => v !== undefined && v !== null && v !== '');
            if (clean.length === 0) return false;
            return clean.includes(recVal);
        }
        if (owner.value === undefined || owner.value === null || owner.value === '') return false;
        return recVal === owner.value;
    }

    function sourceIndexKey(owner, profileId, sourceId, explicitOwnerVal = undefined) {
        let ownerScope = '_';
        if (owner && owner.field) {
            if (Array.isArray(owner.values)) {
                const chosen = explicitOwnerVal !== undefined ? explicitOwnerVal : (owner.values.length === 1 ? owner.values[0] : owner.values.slice().sort().join('|'));
                ownerScope = `${owner.field}=${chosen}`;
            } else {
                ownerScope = `${owner.field}=${owner.value}`;
            }
        }
        const tupleHash = crypto.createHash('sha256')
            .update(JSON.stringify([ownerScope, String(profileId), String(sourceId)]))
            .digest('hex')
            .slice(0, 32);
        return `${SOURCE_PREFIX}${tupleHash}`;
    }

    function emitTransitioned({ id, profileId, sourceId, fromState, toState, event, transitionId, user, stamp }) {
        if (!relay) return;
        relay.call('event.emit', {
            stream:  'EVENT:FULFILLMENT:TRANSITIONED',
            type:    'instance.transitioned',
            actor:   `fulfillment:${id}`,
            payload: {
                instanceId: id,
                profileId,
                sourceId,
                fromState,
                toState,
                event,
                transitionId,
                user: user || null,
                stamp,
            },
        }).catch((err) => logger.warn(`emit EVENT:FULFILLMENT:TRANSITIONED failed (${transitionId}): ${err.message}`));
    }

    function assertOwner(instance, req) {
        const owner = resolveOwner(req);
        if (!matchesOwner(owner, instance)) {
            throw jsonrpc.NOT_FOUND(`Instance ${instance.id}`);
        }
    }

    function pickByDotPath(obj, dotPath) {
        if (!obj || typeof obj !== 'object' || typeof dotPath !== 'string' || !dotPath) return undefined;
        return dotPath.split('.').reduce((acc, part) => {
            if (!acc || typeof acc !== 'object' || PROTO_KEYS.has(part)) return undefined;
            return Object.prototype.hasOwnProperty.call(acc, part) ? acc[part] : undefined;
        }, obj);
    }

    /**
     * Auto-fetch missing `profile.meta_fields[].source` values via `relay.call` before
     * evaluating transition conditions (docs/feedback/done/fulfillment-condition-fail-open.md §二).
     */
    async function fetchMissingSourcedMeta(profile, instance, callerMetaUpdate, req) {
        if (!relay || typeof relay.call !== 'function') return {};
        const metaFields = Array.isArray(profile && profile.meta_fields) ? profile.meta_fields : [];
        if (metaFields.length === 0) return {};

        const fetched = {};
        const baseMeta = { ...(instance.meta || {}), ...callerMetaUpdate };
        const effectiveOwner = resolveOwner(req) || (instance._ownerScope && instance._ownerScope.field ? instance._ownerScope : null);

        for (const mf of metaFields) {
            if (!mf || typeof mf.key !== 'string' || !mf.key || PROTO_KEYS.has(mf.key)) continue;
            if (!mf.source || typeof mf.source !== 'object') continue;
            // Only auto-fetch when the field is currently absent from both stored meta and caller metaUpdate
            if (baseMeta[mf.key] !== undefined && baseMeta[mf.key] !== null && baseMeta[mf.key] !== '') continue;

            const s = mf.source;
            const rawService = typeof s.service === 'string' ? s.service.trim() : '';
            const rawMethod = typeof s.method === 'string' ? s.method.trim() : '';
            if (!rawService || !rawMethod) continue;
            const fullMethod = !rawMethod.startsWith(`${rawService}.`)
                ? `${rawService}.${rawMethod}`
                : rawMethod;
            if (!isSafeMetaSourceMethod(fullMethod)) {
                logger.warn(`Blocked unsafe meta_field '${mf.key}' source method '${fullMethod}' on instance ${instance.id}`);
                continue;
            }
            const pickPath = typeof s.pick === 'string' && s.pick
                ? s.pick
                : (typeof s.field === 'string' && s.field ? s.field : null);
            if (!pickPath) continue;

            try {
                const logicCtx = buildLogicData(instance, { ...baseMeta, ...fetched }, req);
                const resolvedParams = s.params
                    ? rules.resolveParams(s.params, logicCtx)
                    : { id: instance.sourceId };
                const res = await relay.call(fullMethod, resolvedParams);
                if (effectiveOwner && effectiveOwner.field && res && typeof res === 'object') {
                    const hasOwnerProp = res[effectiveOwner.field] !== undefined || (res.meta && res.meta[effectiveOwner.field] !== undefined);
                    if (hasOwnerProp && !matchesOwner(effectiveOwner, res)) {
                        logger.warn(`Blocked cross-owner meta_field '${mf.key}' from ${fullMethod} on instance ${instance.id}`);
                        continue;
                    }
                }
                const pickedVal = pickByDotPath(res, pickPath);
                if (pickedVal !== undefined) {
                    fetched[mf.key] = pickedVal;
                }
            } catch (err) {
                logger.warn(`Auto-fetch meta_field '${mf.key}' from ${fullMethod} failed for instance ${instance.id}: ${err.message}`);
            }
        }

        return stripSensitiveMeta(fetched);
    }

    async function getInstance(id, req) {
        const key = getInstanceKey(id);
        const data = await redis.get(key);
        if (!data) throw jsonrpc.NOT_FOUND(`Instance ${id}`);
        const instance = JSON.parse(data);
        assertOwner(instance, req);
        return instance;
    }

    async function loadProfile(profileId) {
        const raw = await redis.get(`${config.redis.profilePrefix}${profileId}`);
        if (!raw) throw jsonrpc.NOT_FOUND(`Profile ${profileId}`);
        const profile = JSON.parse(raw);
        if (profile && profile.status === 'DELETED') {
            throw jsonrpc.NOT_FOUND(`Profile ${profileId}`);
        }
        return profile;
    }

    // `now` = epoch ms, the same shape every factory timestamp uses. Without it a profile
    // could express NO time predicate at all: a condition on `{var:'now'}` resolved to null
    // (so `now > X` was false forever — indistinguishable from "the guard rejected me"), and
    // an action's expireAt could only be baked as an absolute instant at authoring time,
    // which expires the same day on a machine meant to run for weeks.
    // Via clock.now() (not Date.now()) so a frozen test clock reaches profile conditions too.
    // (docs/feedback/done/fulfillment-actions-have-no-business-egress.md §3.2)
    const buildLogicData = (instance, mergedMeta, req) => ({
        instance:    { ...instance, meta: mergedMeta },
        meta:        mergedMeta,
        now:         clock.now(),
        user:        req?.user        || null,
        permit:      req?.permit      || null,
        constraints: req?.constraints || null
    });

    const isAdmin = (req) => req?.permit === 'admin';

    /**
     * Core state-machine step shared by transition / override / cancel / hold.
     * Matches the (event, from=current state) rule, optionally skipping the
     * JsonLogic condition (override), applies the state change + history, and
     * builds idempotency-keyed _tasks. See docs/IMPLEMENTATION.md §幂等契约.
     */
    async function storeCallbackTokenRecord(tokenHash, tokenRecord, safeTtlMs) {
        const ttlSec = Math.max(1, Math.ceil(safeTtlMs / 1000));
        await redis.set(`${CBTOKEN_PREF}${tokenHash}`, JSON.stringify(tokenRecord), { EX: ttlSec });
        await redis.set(`${CBTOKEN_PREF}ID:${tokenRecord.tokenId}`, tokenHash, { EX: ttlSec });
    }

    async function revokeCallbackTokenIds(tokenIds = []) {
        for (const tid of tokenIds) {
            if (!tid) continue;
            const hash = await redis.get(`${CBTOKEN_PREF}ID:${tid}`);
            if (hash) {
                await redis.del(`${CBTOKEN_PREF}${hash}`);
            }
            await redis.del(`${CBTOKEN_PREF}ID:${tid}`);
        }
    }

    async function advance(opts, req) {
        const id = opts && opts.id;
        const event = opts && opts.event;
        if (!id)    throw jsonrpc.MISSING_PARAM('id');
        if (!event) throw jsonrpc.MISSING_PARAM('event');
        const key = getInstanceKey(id);
        const committed = await withInstanceLock(key, () => commitAdvanceLocked(opts, req));
        return executePeerAndFinalize(committed);
    }

    async function commitAdvanceLocked({ id, event, metaUpdate = {}, skipCondition = false, forced = false, reason = null, expectedTransitionId = null, consumeCallbackId = null, _autoDepth = 0 }, req) {
        if (!id)    throw jsonrpc.MISSING_PARAM('id');
        if (!event) throw jsonrpc.MISSING_PARAM('event');

        const key = getInstanceKey(id);
        const safeMetaUpdate = stripSensitiveMeta(metaUpdate);

        {
            const initialInstance = await getInstance(id, req);
            const profile = await loadProfile(initialInstance.profileId);

            // Activation gate (in-flight): a profile sent back to review (or rejected) must not
            // drive ANY instance — new OR in-flight — until re-approved (§7.3). Trusted
            // direct-create profiles carry no reviewState → never gated. This is what makes the
            // executable-edit re-review real: editing an APPROVED profile freezes its instances.
            if (profile && profile.reviewState && profile.reviewState !== 'APPROVED') {
                throw jsonrpc.FORBIDDEN(`Profile ${initialInstance.profileId} is not activated (reviewState: ${profile.reviewState}) — it must be (re-)approved before its instances can transition`);
            }

            // Auto-fetch any declared `profile.meta_fields[].source` values missing from instance.meta + metaUpdate
            const autoFetchedMeta = await fetchMissingSourcedMeta(profile, initialInstance, safeMetaUpdate, req);
            const effectiveMetaUpdate = { ...autoFetchedMeta, ...safeMetaUpdate };

            let fromState;
            let toState;
            let transitionId;
            let transitionRule;
            let logicData;
            let issuedPeerTokens = [];
            let immediateTasks = [];
            let pendingDelayedActions = [];
            let staleDelayedMembers = [];
            let revokedByTerminalIds = [];

            const instance = await optimisticUpdate(redis, key, (current) => {
                issuedPeerTokens = [];
                immediateTasks = [];
                pendingDelayedActions = [];
                revokedByTerminalIds = [];
                staleDelayedMembers = Array.isArray(current.pending_delayed_actions)
                    ? current.pending_delayed_actions.filter((d) => d && d.actionId).map((d) => `${id}|${d.actionId}`)
                    : [];
                assertOwner(current, req);
                if (expectedTransitionId !== undefined && expectedTransitionId !== null) {
                    const currentTransitionId = current.history.at(-1)?.transition_id || null;
                    if (currentTransitionId !== expectedTransitionId) {
                        throw jsonrpc.INVALID_PARAM(
                            `Stale transition_id for instance ${id}: expected "${expectedTransitionId}", current is "${currentTransitionId}"`
                        );
                    }
                }

                fromState = current.state;
                if (current.suspension && !forced && event !== 'cancel_requested') {
                    const ttlSpec = profile.stateTtls && profile.stateTtls[fromState];
                    if (!ttlSpec || ttlSpec.event !== event) {
                        throw jsonrpc.INVALID_PARAM(
                            `Instance ${id} is suspended in "${fromState}" and must be resumed before transitioning (call fulfillment.instance.resume to continue or fulfillment.instance.cancel to terminate)`
                        );
                    }
                }
                const instOwner = resolveOwner(req) || (current._ownerScope && current._ownerScope.field ? current._ownerScope : null);
                // Merge metaUpdate (plus auto-fetched source values) BEFORE evaluating conditions, locking $owner field.
                const mergedMeta = enforceOwnerMetaField({ ...current.meta, ...effectiveMetaUpdate }, instOwner, current);
                logicData = buildLogicData(current, mergedMeta, req);

                // Candidates share (event, from); wildcard '*' cannot resurrect terminal COMPLETED / CANCELLED unless forced override.
                let candidates = (profile.transitions || []).filter(
                    t => t.event === event && (
                        t.from === fromState
                        || (t.from === '*' && (forced || (fromState !== 'CANCELLED' && fromState !== 'COMPLETED')))
                    )
                );
                if (candidates.length === 0 && current.suspension && event === 'cancel_requested') {
                    const blockedState = current.suspension.blockedState;
                    if (blockedState) {
                        candidates = (profile.transitions || []).filter(
                            t => t.event === 'cancel_requested' && t.from === blockedState
                        );
                    }
                    if (candidates.length === 0) {
                        candidates = [{ from: fromState, to: 'CANCELLED', event: 'cancel_requested', actions: [] }];
                    }
                }
                if (candidates.length === 0) {
                    throw jsonrpc.INVALID_PARAM(
                        `Event "${event}" not defined from state "${fromState}" in profile ${current.profileId}`
                    );
                }

                // override skips the condition gate; normal flow takes the first passing rule.
                transitionRule = skipCondition
                    ? candidates[0]
                    : candidates.find(t => rules.evaluateCondition(t.condition, logicData));

                if (!transitionRule) {
                    throw jsonrpc.INVALID_PARAM(`Condition not met for event "${event}"`);
                }

                if (!skipCondition && transitionRule.evidence) {
                    const ev = rules.evaluateEvidenceGate(transitionRule.evidence, mergedMeta);
                    if (!ev.ok) {
                        throw jsonrpc.INVALID_PARAM(
                            `Evidence gate failed for event "${event}": ${ev.violations.join('; ')}`
                        );
                    }
                }

                const now = clock.now();
                toState = transitionRule.to;
                // transition_id: monotonic per instance (history slot). Replays reproduce
                // the same id → downstream dedupe; a fresh push (override) gets a new id.
                transitionId = `${id}-T${current.history.length + 1}`;

                const prevPending = Array.isArray(current.pending_callbacks) ? current.pending_callbacks : [];
                const isTerminalTarget = toState === 'CANCELLED' || toState === 'COMPLETED';
                if (isTerminalTarget) {
                    revokedByTerminalIds = prevPending.map((cb) => cb && cb.tokenId).filter(Boolean);
                }
                const nextPending = isTerminalTarget
                    ? []
                    : prevPending.filter(
                        (cb) => cb && cb.tokenId !== consumeCallbackId && (!cb.expiresAt || cb.expiresAt > now)
                    );

                // Partition actions into immediate (0ms) vs declarative delayed (delayMs / notBefore > 0)
                const ruleActions = Array.isArray(transitionRule.actions) ? transitionRule.actions : [];
                ruleActions.forEach((act, idx) => {
                    if (!act || act.type === 'workflow') return;
                    const isPeerCallback = act.kind === 'peer_rpc_with_callback' || act.type === 'peer_rpc_with_callback';
                    const effectiveDelayMs = computeActionDelayMs(act, logicData, now);
                    const actionId = `${transitionId}:A${idx}`;

                    if (effectiveDelayMs > 0) {
                        if (isPeerCallback) {
                            const cbSpec = act.callback || {};
                            const rawAllowed = Array.isArray(cbSpec.allowedEvents) ? cbSpec.allowedEvents : [];
                            const cleanEvents = Array.from(new Set(rawAllowed.filter((e) => typeof e === 'string' && e.trim()).map((e) => e.trim())));
                            if (cleanEvents.length === 0) return;
                            // Never persist inline credentials in instance state; mint fresh flcb_ token at fireAt
                            pendingDelayedActions.push({
                                actionId,
                                actionIndex: idx,
                                transitionId,
                                fireAt: now + effectiveDelayMs,
                                createdAt: now,
                                kind: 'peer_rpc_with_callback',
                                peerSpec: {
                                    peer: act.peer || null,
                                    endpoint: act.endpoint || null,
                                    method: act.method,
                                    callbackUrl: act.callbackUrl || null,
                                    callback: { allowedEvents: cleanEvents, ...(cbSpec.ttlMs ? { ttlMs: cbSpec.ttlMs } : {}) },
                                    paramsFromMeta: act.paramsFromMeta || null,
                                    explicitParams: act.params ? rules.resolveParams(act.params, logicData) : {},
                                    resultMetaKey: act.resultMetaKey || null,
                                    onError: act.onError || null,
                                },
                            });
                        } else {
                            const resolvedParams = rules.resolveParams(act.params, logicData);
                            pendingDelayedActions.push({
                                actionId,
                                actionIndex: idx,
                                transitionId,
                                fireAt: now + effectiveDelayMs,
                                createdAt: now,
                                kind: 'task',
                                taskSpec: {
                                    service:       act.service || (act.method || '').split('.')[0],
                                    method:        act.method,
                                    transition_id: transitionId,
                                    fulfillmentId: id,
                                    profileId:     current.profileId,
                                    ...(instOwner ? { _owner: instOwner } : {}),
                                    params: { ...resolvedParams, idempotency_key: actionId },
                                },
                            });
                        }
                        return;
                    }

                    if (isPeerCallback) {
                        const minted = mintPeerTokenSpec(id, current.profileId, transitionId, act, idx, instOwner, req?.user, now);
                        if (!minted) return;
                        nextPending.push(minted.pendingEntry);
                        issuedPeerTokens.push(minted);
                    } else {
                        const resolvedParams = rules.resolveParams(act.params, logicData);
                        immediateTasks.push({
                            service:       act.service || (act.method || '').split('.')[0],
                            method:        act.method,
                            transition_id: transitionId,
                            fulfillmentId: id,
                            profileId:     current.profileId,
                            ...(instOwner ? { _owner: instOwner } : {}),
                            params: { ...resolvedParams, idempotency_key: actionId },
                        });
                    }
                });

                const next = {
                    ...current,
                    prevState:         fromState,
                    state:             toState,
                    stateChangedAt:    now,
                    meta:              mergedMeta,
                    pending_callbacks: nextPending.slice(-MAX_PENDING_CALLBACKS),
                    ...(pendingDelayedActions.length > 0 || current.pending_delayed_actions
                        ? { pending_delayed_actions: pendingDelayedActions }
                        : {}),
                    ...(current.suspension ? { suspension: null } : {}),
                    history:           [...current.history]
                };
                if (next.lastDelayedAction) delete next.lastDelayedAction;

                const entry = { state: toState, event, transition_id: transitionId, user: req?.user || null, trace: walContext.getStore()?.trace || null, stamp: now };
                if (Object.keys(effectiveMetaUpdate).length) entry.meta_update = effectiveMetaUpdate;
                if (forced) entry.forced = true;
                if (reason) entry.reason = reason;
                next.history.push(entry);

                return next;
            });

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
            // Persist minted CBTOKEN records while still holding instance lock so inline/fast callbacks find them immediately
            for (const minted of issuedPeerTokens) {
                await storeCallbackTokenRecord(minted.tokenHash, minted.tokenRecord, minted.safeTtl);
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
                logicData,
                issuedPeerTokens,
                initialTasks: immediateTasks,
                req,
                _autoDepth,
            };
        }
    }

    async function executePeerAndFinalize({
        id,
        key,
        baseInstance,
        fromState,
        toState,
        transitionId,
        forced = false,
        logicData = null,
        issuedPeerTokens = [],
        initialTasks = [],
        req,
        _autoDepth = 0,
        quietLog = false,
    }) {
        const _peerDispatch = [];
        const postMetaWrites = {};
        const revokedTokenIds = new Set();
        let firstOnErrorTrigger = null;

        const recordPeerFailure = (actionIndex, action, tokenRecord, errObj) => {
            revokedTokenIds.add(tokenRecord.tokenId);
            _peerDispatch.push({ actionIndex, method: action.method, ok: false, error: errObj });
            if (isSafeMetaKey(action.resultMetaKey)) {
                postMetaWrites[action.resultMetaKey] = { ok: false, error: errObj };
            }
            if (action.onError && typeof action.onError === 'object') {
                if (isSafeMetaKey(action.onError.metaKey)) {
                    postMetaWrites[action.onError.metaKey] = errObj;
                }
                if (!firstOnErrorTrigger && typeof action.onError.event === 'string' && action.onError.event.trim()) {
                    firstOnErrorTrigger = {
                        event: action.onError.event.trim(),
                        reasonCode: action.onError.reasonCode || String(errObj.code || 'PEER_DISPATCH_FAILED'),
                        errorObj: errObj,
                    };
                }
            }
        };

        for (const item of issuedPeerTokens) {
            const { actionIndex, action, rawToken, tokenHash, tokenRecord } = item;

            const fromMetaObj = (action.paramsFromMeta && baseInstance.meta && typeof baseInstance.meta[action.paramsFromMeta] === 'object' && !Array.isArray(baseInstance.meta[action.paramsFromMeta]))
                ? baseInstance.meta[action.paramsFromMeta]
                : {};
            const explicitParams = action.explicitParams !== undefined
                ? action.explicitParams
                : (action.params && logicData ? rules.resolveParams(action.params, logicData) : (action.params || {}));
            const mergedActionParams = { ...fromMetaObj, ...explicitParams };
            const rawUpstreamExtra = (mergedActionParams.upstream && typeof mergedActionParams.upstream === 'object' && !Array.isArray(mergedActionParams.upstream))
                ? mergedActionParams.upstream
                : {};
            const {
                callbackUrl: _ignoreCbUrl,
                callbackToken: _ignoreCbTok,
                tokenId: _ignoreTid,
                instanceId: _ignoreIid,
                profileId: _ignorePid,
                sourceId: _ignoreSid,
                transitionId: _ignoreTrId,
                expectedTransitionId: _ignoreExpTid,
                allowedEvents: _ignoreEvs,
                expiresAt: _ignoreExp,
                ...safeUpstreamExtra
            } = rawUpstreamExtra;

            const idempotencyKey = `${transitionId}:A${actionIndex}`;
            const dispatchPayload = {
                ...mergedActionParams,
                idempotencyKey,
                upstream: {
                    ...safeUpstreamExtra,
                    instanceId:           id,
                    profileId:            baseInstance.profileId,
                    sourceId:             baseInstance.sourceId,
                    transitionId,
                    expectedTransitionId: transitionId,
                    callbackToken:        rawToken,
                    tokenId:              tokenRecord.tokenId,
                    allowedEvents:        tokenRecord.allowedEvents,
                    expiresAt:            tokenRecord.expiresAt,
                    callbackUrl:          action.callbackUrl || config.publicCallbackUrl || `${config.routerUrl}/jsonrpc`,
                },
            };

            const peerKey = String(action.peer || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
            const peerCfg = (config.peers && action.peer && config.peers[action.peer]) || {};
            const configuredEndpoint = peerCfg.endpoint
                || peerCfg.rpcUrl
                || (peerKey && process.env[`SOLO_PEER_${peerKey}_URL`])
                || process.env.SOLO_PEER_URL
                || '';
            const endpoint = action.endpoint || configuredEndpoint;
            const canUseConfiguredCreds = !action.endpoint || (configuredEndpoint && action.endpoint === configuredEndpoint);
            if (!endpoint || !action.method) {
                await redis.del(`${CBTOKEN_PREF}${tokenHash}`);
                await redis.del(`${CBTOKEN_PREF}ID:${tokenRecord.tokenId}`);
                const errObj = {
                    method: action.method || null,
                    endpoint: endpoint || null,
                    code: 'PEER_ENDPOINT_MISSING',
                    message: `Peer endpoint is not configured for "${action.peer || action.method || 'unknown'}"`,
                    at: clock.now(),
                };
                logger.warn(`Instance ${id} peer_rpc_with_callback (${action.method}) failed: ${errObj.message}`);
                recordPeerFailure(actionIndex, action, tokenRecord, errObj);
                continue;
            }

            const peerOpts = {
                endpoint,
                apiKey:   action.apiKey   || (canUseConfiguredCreds ? (peerCfg.apiKey   || (peerKey && process.env[`SOLO_PEER_${peerKey}_API_KEY`]))   : '') || '',
                token:    action.token    || (canUseConfiguredCreds ? (peerCfg.token    || (peerKey && process.env[`SOLO_PEER_${peerKey}_TOKEN`]))     : '') || '',
                user:     action.user     || (canUseConfiguredCreds ? (peerCfg.user     || peerCfg.username || (peerKey && process.env[`SOLO_PEER_${peerKey}_USER`])) : '') || '',
                password: action.password || (canUseConfiguredCreds ? (peerCfg.password || (peerKey && process.env[`SOLO_PEER_${peerKey}_PASSWORD`]))  : '') || '',
                fetchFn:  config.fetchFn,
            };
            const peerClient = typeof config.peerRelayFactory === 'function'
                ? config.peerRelayFactory(peerOpts)
                : createPeerRelay(peerOpts);
            try {
                const remoteRes = await peerClient.call(action.method, dispatchPayload, {
                    idempotencyKey,
                    fulfillmentId: id,
                    profileId: baseInstance.profileId,
                });
                const safeRes = sanitizePeerResult(remoteRes);
                _peerDispatch.push({ actionIndex, method: action.method, ok: true, result: safeRes });
                if (isSafeMetaKey(action.resultMetaKey)) {
                    postMetaWrites[action.resultMetaKey] = safeRes;
                }
            } catch (err) {
                await redis.del(`${CBTOKEN_PREF}${tokenHash}`);
                await redis.del(`${CBTOKEN_PREF}ID:${tokenRecord.tokenId}`);
                const errCode = err.code ?? err.rpcCode ?? (err.httpStatus ? `HTTP_${err.httpStatus}` : 'PEER_DISPATCH_FAILED');
                const errObj = {
                    method: action.method,
                    endpoint,
                    code: errCode,
                    message: err.message || 'Peer RPC dispatch failed',
                    at: clock.now(),
                };
                logger.warn(`Instance ${id} peer_rpc_with_callback (${action.method} -> ${endpoint}) failed: ${errObj.message}`);
                recordPeerFailure(actionIndex, action, tokenRecord, errObj);
            }
        }

        let finalInstance = baseInstance;
        const finalTasks = [...initialTasks];

        if (issuedPeerTokens.length > 0) {
            let errTransitionParams = null;
            await withInstanceLock(key, async () => {
                if (revokedTokenIds.size > 0 || Object.keys(postMetaWrites).length > 0) {
                    finalInstance = await optimisticUpdate(redis, key, (cur) => ({
                        ...cur,
                        meta: enforceOwnerMetaField({ ...(cur.meta || {}), ...postMetaWrites }, resolveOwner(req), cur),
                        pending_callbacks: (Array.isArray(cur.pending_callbacks) ? cur.pending_callbacks : [])
                            .filter((cb) => cb && !revokedTokenIds.has(cb.tokenId)),
                    }));
                } else {
                    const latestRaw = await redis.get(key);
                    if (latestRaw) finalInstance = JSON.parse(latestRaw);
                }

                if (firstOnErrorTrigger && _autoDepth < 1) {
                    const latestTid = Array.isArray(finalInstance.history) ? finalInstance.history.at(-1)?.transition_id : null;
                    if (latestTid === transitionId) {
                        try {
                            if (firstOnErrorTrigger.event === 'suspend') {
                                finalInstance = await suspendUnlocked({
                                    id,
                                    reason: firstOnErrorTrigger.errorObj.message,
                                    reasonCode: firstOnErrorTrigger.reasonCode || 'PEER_DISPATCH_FAILED',
                                    metaUpdate: postMetaWrites,
                                    expectedTransitionId: transitionId,
                                }, req);
                            } else {
                                errTransitionParams = {
                                    id,
                                    event: firstOnErrorTrigger.event,
                                    metaUpdate: postMetaWrites,
                                    reason: firstOnErrorTrigger.errorObj.message,
                                    expectedTransitionId: transitionId,
                                    _autoDepth: _autoDepth + 1,
                                };
                            }
                        } catch (onErr) {
                            logger.warn(`Instance ${id} peer_rpc_with_callback onError (${firstOnErrorTrigger.event}) skipped: ${onErr.message}`);
                        }
                    }
                }
            });

            if (errTransitionParams) {
                try {
                    const errCommitted = await withInstanceLock(key, () => commitAdvanceLocked(errTransitionParams, req));
                    const errAdv = await executePeerAndFinalize(errCommitted);
                    if (Array.isArray(errAdv._tasks)) finalTasks.push(...errAdv._tasks);
                    const { _tasks: _ignoredTasks, _peerDispatch: _ignoredPd, ...cleanInst } = errAdv;
                    finalInstance = cleanInst;
                } catch (onErr) {
                    logger.warn(`Instance ${id} peer_rpc_with_callback onError (${firstOnErrorTrigger.event}) skipped: ${onErr.message}`);
                }
            }
        }

        if (!quietLog) {
            logger.info(`Instance ${id}: ${fromState} → ${toState} (${transitionId}, ${finalTasks.length} tasks${forced ? ', forced' : ''})`);
        }
        return issuedPeerTokens.length > 0
            ? { ...finalInstance, _tasks: finalTasks, _peerDispatch }
            : { ...finalInstance, _tasks: finalTasks };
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
        if (profile && profile.reviewState && profile.reviewState !== 'APPROVED') {
            throw jsonrpc.FORBIDDEN(`Profile ${initialInstance.profileId} is not activated (reviewState: ${profile.reviewState}) — it must be (re-)approved before its instances can suspend`);
        }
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

        const instance = await optimisticUpdate(redis, key, (current) => {
            staleSuspendDelayedMembers = Array.isArray(current.pending_delayed_actions)
                ? current.pending_delayed_actions.filter((d) => d && d.actionId).map((d) => `${id}|${d.actionId}`)
                : [];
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
            if (current.state === 'CANCELLED' || current.state === 'COMPLETED') {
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
                meta:           mergedMeta,
                history:        [...current.history, entry],
            };
        });

        if (staleSuspendDelayedMembers.length > 0 && typeof redis.zRem === 'function') {
            await redis.zRem(DELAYED_ZSET, staleSuspendDelayedMembers).catch(() => {});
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
        return instance;
    }

    return {
        /**
         * fulfillment.instance.create — new lifecycle record in DRAFT state.
         * Optional `idempotent: true` deduplicates by (profileId, sourceId) within $owner scope.
         */
        async create(params = {}, req) {
            const { sourceId, profileId, meta = {}, idempotent = false } = params;
            if (!sourceId)  throw jsonrpc.MISSING_PARAM('sourceId');
            if (!profileId) throw jsonrpc.MISSING_PARAM('profileId');

            // Activation gate: a profile still under review (or rejected) is NOT usable —
            // instances may only start on an activated profile. Trusted direct-create profiles
            // carry no reviewState → usable; submitted ones must be approved first (§7.3).
            const profile = await loadProfile(profileId);
            if (profile && profile.reviewState && profile.reviewState !== 'APPROVED') {
                throw jsonrpc.FORBIDDEN(`Profile ${profileId} is not activated (reviewState: ${profile.reviewState}) — it must be approved before instances can be created`);
            }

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
                    // Backfill check for pre-upgrade instances created before FULFILLMENT:SOURCE:* existed.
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
                const seqKey = `FULFILLMENT:SEQ:${date}`;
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
                let instanceId = `FL-${date}-${baseSuffix}`;
                const safeMeta = stripSensitiveMeta(meta);
                if (owner && owner.field && ownerVal !== undefined && Object.prototype.hasOwnProperty.call(safeMeta, owner.field)) {
                    safeMeta[owner.field] = ownerVal;
                }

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
                    meta:              safeMeta,
                    pending_callbacks: [],
                    history: [{
                        state: 'DRAFT',
                        event: null,
                        transition_id: `${idVal}-T0`,
                        reason: 'CREATED',
                        user: req?.user || null,
                        stamp: now,
                    }]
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
                    instanceId = `FL-${date}-${baseSuffix}${randTail}`;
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
                await redis.sAdd(INDEX, instanceId);
                if (!idempotent) {
                    await redis.set(srcKey, instanceId, { NX: true });
                }

                logger.info(`Instance created: ${instanceId} (profile: ${profileId})`);
                return instance;
            });
        },

        /**
         * fulfillment.instance.get
         */
        async get({ id } = {}, req) {
            return getInstance(id, req);
        },

        /**
         * fulfillment.instance.list — paginated, optional state/sourceId/profileId/stateChangedBefore filter.
         */
        async list({ state, sourceId, profileId, stateChangedBefore, limit = 50, offset = 0 } = {}, req) {
            const ids = await redis.sMembers(INDEX); // SAFE: bounded — one index entry per fulfillment instance
            if (!ids || ids.length === 0) return { items: [], total: 0 };

            const keys = ids.map(id => `${PREFIX}${id}`);
            const results = await redis.mGet(keys);

            let items = results.filter(r => r !== null).map(r => JSON.parse(r));
            const owner = resolveOwner(req);
            if (owner && owner.field) items = items.filter(i => matchesOwner(owner, i));
            if (state)     items = items.filter(i => i.state === state);
            if (sourceId)  items = items.filter(i => i.sourceId === sourceId);
            if (profileId) items = items.filter(i => i.profileId === profileId);
            if (Number.isFinite(stateChangedBefore)) items = items.filter(i => i.stateChangedAt <= stateChangedBefore);
            items.sort((a, b) => b.createdAt - a.createdAt);

            const total = items.length;
            return { items: items.slice(offset, offset + limit), total };
        },

        /**
         * fulfillment.instance.transition — the core state machine. Validates the
         * JsonLogic condition and emits _tasks for downstream side effects.
         *
         * `meta` is accepted as an alias for `metaUpdate`: create/update take `meta`,
         * so callers write `meta` here from muscle memory — and since undeclared
         * params are neither rejected nor logged, the field just vanished (colony ran
         * a mirror for a day with closeReason/realizedPnl silently dropped; the state
         * machine, events and history all looked green because nothing reads meta
         * until someone does — docs/feedback/done/fulfillment-transition-metaupdate-naming-trap.md).
         * Both names carry the same merge-into-instance.meta semantics, so the alias
         * is safe; `metaUpdate` stays canonical (it says "merge", not "replace").
         */
        async transition({ id, event, metaUpdate, meta, expectedTransitionId }, req) {
            return advance({ id, event, metaUpdate: metaUpdate ?? meta ?? {}, skipCondition: false, expectedTransitionId }, req);
        },

        /**
         * fulfillment.instance.cancel — business-semantic cancel. Writes the reason
         * to meta and fires the profile's `cancel_requested` event (or terminates directly
         * to CANCELLED when the instance is parked in an orthogonal suspended state).
         */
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

        /**
         * fulfillment.instance.hold — pause the lifecycle. Fires `hold_requested`;
         * prevState is recorded so resume() can restore it.
         */
        async hold({ id, reason, expectedResume = null }, req) {
            if (!reason) throw jsonrpc.MISSING_PARAM('reason');
            return advance({
                id, event: 'hold_requested',
                metaUpdate: { hold_reason: reason, expected_resume: expectedResume }
            }, req);
        },

        /**
         * fulfillment.instance.suspend — orthogonal breakpoint stack for RPA / human-in-the-loop
         * intervention (CAPTCHA, OTP/QR scan, DOM drift). Enters `suspendState` (default
         * `ASSIST_REQUIRED`) from ANY active state without requiring N×M `transitions` rules,
         * saving `blockedState` + `checkpoint` so `resume` returns to the exact interrupted state.
         */
        async suspend(params = {}, req) {
            const id = params && params.id;
            if (!id) throw jsonrpc.MISSING_PARAM('id');
            const key = getInstanceKey(id);
            return withInstanceLock(key, () => suspendUnlocked(params, req));
        },

        /**
         * fulfillment.instance.resume — restore a suspended (`suspend()`) or held (`hold()`)
         * instance back to its blockedState / prevState. Accepts optional `resolution` and
         * `metaUpdate` (`meta` alias) so human assist context feeds the next transition guard.
         */
        async resume({ id, resolution = null, metaUpdate, meta, expectedTransitionId = null } = {}, req) {
            const key = getInstanceKey(id);
            const rawMeta = metaUpdate ?? meta ?? {};
            const safeMetaUpdate = stripSensitiveMeta(rawMeta);

            return withInstanceLock(key, async () => {
                const initialInstance = await getInstance(id, req);
                const initialLastEntry = Array.isArray(initialInstance.history) ? initialInstance.history.at(-1) : null;
                const isSuspended = Boolean(initialInstance.suspension && initialInstance.suspension.blockedState);
                const isHeld = Boolean(initialInstance.prevState && initialLastEntry && initialLastEntry.event === 'hold_requested');
                if (!isSuspended && !isHeld) {
                    throw jsonrpc.INVALID_PARAM(`Instance ${id} is not in a held state or suspended state and cannot be resumed`);
                }

                const profile = await loadProfile(initialInstance.profileId);
                if (profile && profile.reviewState && profile.reviewState !== 'APPROVED') {
                    throw jsonrpc.FORBIDDEN(`Profile ${initialInstance.profileId} is not activated (reviewState: ${profile.reviewState}) — it must be (re-)approved before its instances can resume`);
                }

                let fromState;
                let toState;
                let transitionId;
                let reboundCallbackIds = [];

                const instance = await optimisticUpdate(redis, key, (current) => {
                    reboundCallbackIds = [];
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

                    const now = clock.now();
                    fromState = current.state;
                    toState   = curSuspended ? current.suspension.blockedState : current.prevState;
                    transitionId = `${id}-T${current.history.length + 1}`;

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
                    if (resolution) entry.resolution = resolution;
                    if (Object.keys(safeMetaUpdate).length) entry.meta_update = safeMetaUpdate;

                    return {
                        ...current,
                        prevState:         fromState,
                        state:             toState,
                        stateChangedAt:    now,
                        ...(curSuspended ? { suspension: null } : {}),
                        pending_callbacks: reboundPending,
                        meta:              mergedMeta,
                        history:           [...current.history, entry],
                    };
                });

                // Re-bind active Redis CBTOKEN expectedTransitionId to the resumed transitionId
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
        },

        /**
         * fulfillment.instance.reap — sweep instances whose current state exceeded
         * `profile.stateTtls[state].ttlMs` and fire the declared timeout transition event.
         */
        async reap({ profileId = null, dryRun = false, limit = config.pageSize || 100 } = {}, req) {
            const ids = await redis.sMembers(INDEX); // SAFE: bounded — one index entry per fulfillment instance
            if (!ids || ids.length === 0) {
                return { scanned: 0, expired: 0, reaped: [], skipped: [], dryRun: !!dryRun, _tasks: [] };
            }

            const rows = await redis.mGet(ids.map((x) => `${PREFIX}${x}`));
            let items = rows.filter(Boolean).map((r) => JSON.parse(r));
            const owner = resolveOwner(req);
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
                if (!prof || (prof.reviewState && prof.reviewState !== 'APPROVED')) continue;
                const spec = prof.stateTtls && prof.stateTtls[inst.state];
                if (!spec || typeof spec.ttlMs !== 'number' || spec.ttlMs <= 0 || !spec.event) continue;

                const latestTid = Array.isArray(inst.history) ? inst.history.at(-1)?.transition_id || null : null;
                let maxPendingFireAt = 0;
                if (latestTid && Array.isArray(inst.pending_delayed_actions)) {
                    for (const d of inst.pending_delayed_actions) {
                        if (d && d.transitionId === latestTid && typeof d.fireAt === 'number' && d.fireAt > maxPendingFireAt) {
                            maxPendingFireAt = d.fireAt;
                        }
                    }
                }
                // Do not reap while the instance is legally waiting inside a declarative delayMs / notBefore window
                if (maxPendingFireAt > now) continue;

                const lastDelayedFiredAt = (latestTid && inst.lastDelayedAction && inst.lastDelayedAction.transitionId === latestTid && typeof inst.lastDelayedAction.firedAt === 'number')
                    ? inst.lastDelayedAction.firedAt
                    : 0;
                const effectiveSince = Math.max(inst.stateChangedAt || inst.createdAt || now, maxPendingFireAt, lastDelayedFiredAt);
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
                    const expectedTid = inst.history.at(-1)?.transition_id ?? null;
                    const instOwner = owner || (inst._ownerScope && inst._ownerScope.field ? inst._ownerScope : null);
                    const baseReq = req || { user: 'system:reaper', permit: 'admin' };
                    const effectiveReq = instOwner
                        ? { ...baseReq, constraints: { ...(baseReq.constraints || {}), $owner: instOwner } }
                        : baseReq;
                    const res = await advance({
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
        },

        /**
         * fulfillment.instance.flush — dispatch due declarative delayed actions (`delayMs` / `notBefore`)
         * from `FULFILLMENT:DELAYED`, strictly guarded by `expectedTransitionId` optimistic concurrency.
         */
        async flush({ limit = 50, dryRun = false } = {}, req) {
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

                let pendingPeerDispatch = null;

                await withInstanceLock(instKey, async () => {
                    const raw = await redis.get(instKey);
                    if (!raw) {
                        if (typeof redis.zRem === 'function') await redis.zRem(DELAYED_ZSET, member).catch(() => {});
                        dropped += 1;
                        return;
                    }
                    const curInst = JSON.parse(raw);
                    // Never delete another tenant's due delayed action from the shared ZSET!
                    if (callerOwner && callerOwner.field && !matchesOwner(callerOwner, curInst)) {
                        return;
                    }

                    // Check profile activation gate BEFORE claiming: if temporarily PENDING_REVIEW, defer instead of dropping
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
                        if (!removed) return; // claimed by another worker
                    }

                    if (!prof || (prof.reviewState && prof.reviewState !== 'APPROVED')) {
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
                    const peerRes = await executePeerAndFinalize({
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
        },

        /**
         * fulfillment.instance.token.issue — mint a single-use capability callback token
         * scoped to ONE instance + `allowedEvents` + optional `expectedTransitionId`.
         */
        token: {
            async issue({ id, allowedEvents, ttlMs = DEFAULT_CALLBACK_TTL_MS, bindCurrentTransition = true } = {}, req) {
                if (!id) throw jsonrpc.MISSING_PARAM('id');
                if (!Array.isArray(allowedEvents) || allowedEvents.length === 0 || allowedEvents.some((e) => typeof e !== 'string' || !e.trim())) {
                    throw jsonrpc.INVALID_PARAM('allowedEvents must be a non-empty array of event strings');
                }
                const cleanEvents = Array.from(new Set(allowedEvents.map((e) => e.trim())));
                const safeTtl = Math.max(1000, Math.min(Number(ttlMs) || DEFAULT_CALLBACK_TTL_MS, MAX_CALLBACK_TTL_MS));
                const key = getInstanceKey(id);

                return withInstanceLock(key, async () => {
                    const initialInstance = await getInstance(id, req);
                    const profile = await loadProfile(initialInstance.profileId);
                    if (profile && profile.reviewState && profile.reviewState !== 'APPROVED') {
                        throw jsonrpc.FORBIDDEN(`Profile ${initialInstance.profileId} is not activated (reviewState: ${profile.reviewState})`);
                    }
                    const declaredEvents = new Set((profile.transitions || []).map((t) => t && t.event).filter(Boolean));
                    for (const ev of cleanEvents) {
                        if (!declaredEvents.has(ev)) {
                            throw jsonrpc.INVALID_PARAM(`Event "${ev}" does not exist in profile ${initialInstance.profileId}`);
                        }
                    }

                    const rawToken = `flcb_${crypto.randomBytes(24).toString('hex')}`;
                    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
                    const tokenId = `cbt_${tokenHash.slice(0, 12)}`;
                    const now = clock.now();
                    const expiresAt = now + safeTtl;
                    const owner = resolveOwner(req) || (initialInstance._ownerScope && initialInstance._ownerScope.field ? initialInstance._ownerScope : null);
                    let expectedTransitionId = null;

                    await optimisticUpdate(redis, key, (current) => {
                        assertOwner(current, req);
                        if (current.state === 'CANCELLED' || current.state === 'COMPLETED') {
                            throw jsonrpc.INVALID_PARAM(`Cannot issue callback token for terminal instance ${id} (${current.state})`);
                        }
                        expectedTransitionId = bindCurrentTransition
                            ? (current.history.at(-1)?.transition_id || null)
                            : null;
                        const liveCallbacks = (Array.isArray(current.pending_callbacks) ? current.pending_callbacks : [])
                            .filter((cb) => cb && (!cb.expiresAt || cb.expiresAt > now))
                            .slice(-(MAX_PENDING_CALLBACKS - 1));
                        return {
                            ...current,
                            pending_callbacks: [
                                ...liveCallbacks,
                                { tokenId, allowedEvents: cleanEvents, expectedTransitionId, createdAt: now, expiresAt },
                            ],
                        };
                    });

                    const tokenRecord = {
                        tokenId,
                        instanceId: id,
                        profileId:  initialInstance.profileId,
                        allowedEvents: cleanEvents,
                        expectedTransitionId,
                        owner:      owner || null,
                        issuedBy:   req?.user || null,
                        createdAt:  now,
                        expiresAt,
                    };
                    await storeCallbackTokenRecord(tokenHash, tokenRecord, safeTtl);

                    return {
                        callbackToken: rawToken,
                        tokenId,
                        instanceId: id,
                        allowedEvents: cleanEvents,
                        expiresAt,
                        ...(expectedTransitionId ? { expectedTransitionId } : {}),
                    };
                });
            },
        },

        /**
         * fulfillment.instance.callback — PUBLIC endpoint guarded by a single-use capability
         * token (`Authorization: Bearer flcb_...` header or `params.callbackToken`).
         */
        async callback({ event, metaUpdate, meta, callbackToken } = {}, req) {
            if (!event) throw jsonrpc.MISSING_PARAM('event');
            const rawToken = (req && req.callbackToken) || callbackToken;
            if (!rawToken || typeof rawToken !== 'string' || !rawToken.trim()) {
                throw jsonrpc.UNAUTHORIZED();
            }

            const tokenHash = crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
            const tokenKey = `${CBTOKEN_PREF}${tokenHash}`;
            const peekRaw = await redis.get(tokenKey);
            if (!peekRaw) throw jsonrpc.UNAUTHORIZED();

            let rec;
            try {
                rec = JSON.parse(peekRaw);
            } catch (_) {
                await redis.del(tokenKey);
                throw jsonrpc.UNAUTHORIZED();
            }

            const now = clock.now();
            if (rec.expiresAt && now >= rec.expiresAt) {
                await redis.del(tokenKey);
                throw jsonrpc.UNAUTHORIZED();
            }
            if (!Array.isArray(rec.allowedEvents) || !rec.allowedEvents.includes(event)) {
                throw jsonrpc.FORBIDDEN(`Event "${event}" is not permitted by this callback token`);
            }

            // Atomic single-use consumption: native Redis GETDEL in production; SET NX claim + DEL in unit mocks.
            if (typeof redis.getDel === 'function') {
                const claimedRaw = await redis.getDel(tokenKey);
                if (!claimedRaw) throw jsonrpc.UNAUTHORIZED();
            } else {
                const claimed = await redis.set(`${tokenKey}:CLAIMED`, '1', { NX: true, EX: 60 });
                if (!claimed) throw jsonrpc.UNAUTHORIZED();
                await redis.del(tokenKey);
            }

            const cbReq = {
                user:        `callback:${rec.tokenId}`,
                permit:      'callback',
                constraints: rec.owner ? { $owner: rec.owner } : null,
            };

            try {
                return await advance({
                    id:                   rec.instanceId,
                    event,
                    metaUpdate:           metaUpdate ?? meta ?? {},
                    expectedTransitionId: rec.expectedTransitionId ?? null,
                    consumeCallbackId:    rec.tokenId,
                }, cbReq);
            } catch (err) {
                // If the instance is still at the bound transition_id and the token hasn't expired
                // (e.g. evidence gate or condition rejected the payload), restore the token so the
                // RPA caller can fix its payload and retry. Otherwise prune pending_callbacks.
                try {
                    const instKey = getInstanceKey(rec.instanceId);
                    const rawCur = await redis.get(instKey);
                    const cur = rawCur ? JSON.parse(rawCur) : null;
                    const curTid = cur && Array.isArray(cur.history) ? (cur.history.at(-1)?.transition_id || null) : null;
                    const remainingMs = (rec.expiresAt || 0) - clock.now();
                    const stillValidForRetry = cur && remainingMs > 0 && (Boolean(cur.suspension) || !rec.expectedTransitionId || curTid === rec.expectedTransitionId);
                    if (stillValidForRetry) {
                        await redis.set(tokenKey, JSON.stringify(rec), { EX: Math.max(1, Math.ceil(remainingMs / 1000)) });
                        if (typeof redis.getDel !== 'function') {
                            await redis.del(`${tokenKey}:CLAIMED`);
                        }
                    } else {
                        await redis.del(`${CBTOKEN_PREF}ID:${rec.tokenId}`);
                        await optimisticUpdate(redis, instKey, (c) => ({
                            ...c,
                            pending_callbacks: (Array.isArray(c.pending_callbacks) ? c.pending_callbacks : [])
                                .filter((cb) => cb && cb.tokenId !== rec.tokenId),
                        }));
                    }
                } catch (_) { /* best-effort recovery/cleanup */ }
                throw err;
            }
        },

        /**
         * fulfillment.instance.override — admin force-advance, skipping the JsonLogic
         * condition. Records a `forced` history marker. Requires admin permit.
         */
        async override({ id, event, reason }, req) {
            if (!isAdmin(req)) throw jsonrpc.FORBIDDEN('override requires admin permit');
            if (!reason)       throw jsonrpc.MISSING_PARAM('reason');
            return advance({ id, event, skipCondition: true, forced: true, reason }, req);
        },

        /**
         * fulfillment.instance.update — metadata/field update (restricted fields blocked).
         */
        async update({ id, meta, expectedTransitionId } = {}, req) {
            const key = getInstanceKey(id);

            return withInstanceLock(key, async () => {
                await getInstance(id, req);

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

                    // updatedBy: this is the ONLY write path for meta that leaves no history entry,
                    // and meta is what the JsonLogic guards judge — so "a probe wrote this fact" vs
                    // "a human edited it" was previously indistinguishable. create/advance both take
                    // req and record createdBy / history[].user; update was the odd one out even
                    // though index.js has been passing req in all along.
                    const next = { ...current, updatedBy: req?.user || null, updatedAt: clock.now() };
                    // meta is MERGED, not replaced — caching meta_fields.source values must
                    // not drop other keys, and $owner scope field is immutable.
                    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
                        next.meta = enforceOwnerMetaField({ ...current.meta, ...stripSensitiveMeta(meta) }, resolveOwner(req), current);
                    }
                    return next;
                });

                logger.info(`Instance updated: ${id}`);
                return updated;
            });
        }
    };
};
