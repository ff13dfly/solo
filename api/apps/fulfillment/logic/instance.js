const crypto = require('crypto');
const jsonrpc = require('../../../library/jsonrpc');
const rules = require('./rules');
const { createLogger } = require('../../../library/logger');
const { walContext } = require('../../../library/entity');
const { optimisticUpdate } = require('../../../library/optimistic');
const { createPeerRelay } = require('../../../library/peer-relay');
const { isSafeMetaSourceMethod, collectConditionMetaKeys, normalizeIdPrefix } = require('./lint');
const { createLaneManager, isV18TerminalState } = require('./lanes');
const { execDigest } = require('./profile');
const clock = require('../../../library/clock');

const logger = createLogger('fulfillment:instance');
const DEFAULT_CALLBACK_TTL_MS = 60 * 60 * 1000;          // 1 hour
const MAX_CALLBACK_TTL_MS     = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_PENDING_CALLBACKS   = 16;
const MAX_BARRIER_CHECKIN_LOG = 16;
const DEFAULT_PREPARE_TIMEOUT_MS = 5000;
const MAX_PREPARE_TIMEOUT_MS     = 8000;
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

function resolveInstanceIdPrefix(paramPrefix, profile, cfg) {
    if (paramPrefix !== undefined && paramPrefix !== null) {
        const p1 = normalizeIdPrefix(paramPrefix);
        if (!p1) {
            throw jsonrpc.INVALID_PARAM(
                `Invalid idPrefix "${String(paramPrefix)}": must be 'FL', a 2-6 char uppercase alphanumeric code (e.g. 'INV'), or 'FL-<CODE>'`
            );
        }
        return p1;
    }
    if (profile && profile.idPrefix !== undefined && profile.idPrefix !== null) {
        const p2 = normalizeIdPrefix(profile.idPrefix);
        if (!p2) {
            throw jsonrpc.INVALID_PARAM(
                `Profile "${profile.id || ''}" has invalid idPrefix "${String(profile.idPrefix)}"`
            );
        }
        return p2;
    }
    const rawEnv = process.env.FULFILLMENT_ID_PREFIX !== undefined
        ? String(process.env.FULFILLMENT_ID_PREFIX).trim()
        : (cfg && typeof cfg.defaultIdPrefix === 'string' ? cfg.defaultIdPrefix.trim() : '');
    if (!rawEnv) return 'FL';
    const p3 = normalizeIdPrefix(rawEnv);
    if (!p3) {
        throw jsonrpc.INVALID_PARAM(
            `Invalid FULFILLMENT_ID_PREFIX "${rawEnv}": must be 'FL', a 2-6 char uppercase alphanumeric code (e.g. 'INV'), or 'FL-<CODE>'`
        );
    }
    return p3;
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

function resolveActionOnceKey(rule, act, idx) {
    if (!act || act.once !== true) return null;
    return (typeof act.onceKey === 'string' && act.onceKey.trim())
        ? act.onceKey.trim()
        : `${rule.event}:${rule.from}:A${idx}`;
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

const RESERVED_SUSPEND_REASON_CODES = new Set([
    'LANE_CASCADE',
    'LANE_HOLD_TIMEOUT',
    'LANE_QUEUE_TIMEOUT',
    'ASSIST_ONCE_BLOCKED',
]);

function sameOwnerScope(instA, instB) {
    const aScope = (instA && instA._ownerScope && instA._ownerScope.field) ? instA._ownerScope : null;
    const bScope = (instB && instB._ownerScope && instB._ownerScope.field) ? instB._ownerScope : null;
    if (!aScope && !bScope) return true;
    if (!aScope || !bScope) return false;
    return aScope.field === bScope.field && aScope.value === bScope.value;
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

    let barrierLogic = null;

    async function loadProfile(profileId) {
        const raw = await redis.get(`${config.redis.profilePrefix}${profileId}`);
        if (!raw) throw jsonrpc.NOT_FOUND(`Profile ${profileId}`);
        const profile = JSON.parse(raw);
        if (profile && profile.status === 'DELETED') {
            throw jsonrpc.NOT_FOUND(`Profile ${profileId}`);
        }
        return profile;
    }

    function assertActivatedProfile(profile, profileId, verb = 'transition') {
        if (profile && profile.reviewState && profile.reviewState !== 'APPROVED') {
            throw jsonrpc.FORBIDDEN(`Profile ${profileId} is not activated (reviewState: ${profile.reviewState}) — it must be (re-)approved before its instances can ${verb}`);
        }
        if (profile && profile.reviewState === 'APPROVED' && profile.approvedDigest) {
            const actualDigest = execDigest(profile);
            if (actualDigest !== profile.approvedDigest) {
                throw jsonrpc.FORBIDDEN(`Profile ${profileId} executable definition does not match its approvedDigest — re-approval required`);
            }
        }
    }

    const laneManager = createLaneManager({ redis, config, loadProfile, logger });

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

    function evaluateAssistPolicy(profile, instance, suspension, now) {
        const ap = profile && profile.assistPolicy;
        if (!ap || typeof ap !== 'object' || !Array.isArray(ap.rules) || !suspension) return null;
        // §2.2.4: LANE_CASCADE is recovered by the lane mechanism, never triaged by assistPolicy.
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

    async function callPrepareWithTimeout(prepSpec, fullMethod, rpcParams, id, profileId) {
        if (!relay || typeof relay.call !== 'function') {
            const err = new Error('fulfillment relay client is not configured for transition.prepare');
            err.code = 'PREPARE_RELAY_UNAVAILABLE';
            throw err;
        }
        const timeoutMs = Math.max(100, Math.min(
            Math.trunc(Number(prepSpec.timeoutMs) || DEFAULT_PREPARE_TIMEOUT_MS),
            MAX_PREPARE_TIMEOUT_MS
        ));
        let timer = null;
        try {
            return await Promise.race([
                relay.call(fullMethod, rpcParams, {
                    timeoutMs,
                    fulfillmentId: id,
                    profileId,
                }),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        const tErr = new Error(`transition.prepare (${fullMethod}) timed out after ${timeoutMs}ms`);
                        tErr.code = 'PREPARE_TIMEOUT';
                        reject(tErr);
                    }, timeoutMs);
                    if (timer && typeof timer.unref === 'function') timer.unref();
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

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
        if (committed && Array.isArray(committed.cascadedWaitersToResume) && committed.cascadedWaitersToResume.length > 0) {
            await recoverCascadedWaiters(committed.cascadedWaitersToResume, id);
        }
        if (committed && committed.alreadyFinalized) {
            return committed.result;
        }
        return executePeerAndFinalize(committed);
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

        {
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

            // Helper encapsulating Steps 1, 4 & 5 (used both before async `prepare` and re-verified inside CAS)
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
                            const suspendedInst = await suspendUnlocked({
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
                // Step 9 — Atomic CAS Commit (`FULFILLMENT:INSTANCE:<id>`)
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

                    // Persisted meta NEVER contains `prepareTransientMeta` (§2.2.2 item 4)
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
                    // §2.2.1: callback token revocation & '*' resurrection keep legacy built-in terminal check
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

                    // Partition actions into barrier_checkin, declarative delayed (>0ms), lane-parked, or immediate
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
                        history:           [...current.history]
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
        transientActionMeta = null,
        clientLane = null,
        issuedPeerTokens = [],
        initialTasks = [],
        req,
        _autoDepth = 0,
        quietLog = false,
    }) {
        const _peerDispatch = [];
        const postMetaWrites = {};
        const revokedTokenIds = new Set();
        const ambiguousTokenIds = new Set();
        let firstOnErrorTrigger = null;

        const DETERMINISTIC_REJECT_RPC_CODES = new Set([
            -32700, -32600, -32601, -32602, -32604,
            -32000, -32001, -32002, -32003, -32004, -32005, -32006, -32007,
            -32009, -32010, -32011, -32012, -32029,
        ]);
        const DETERMINISTIC_LOCAL_CODES = new Set([
            'ECONNREFUSED', 'ENOTFOUND', 'EAI_NONAME', 'ERR_INVALID_URL',
            'PEER_ENDPOINT_MISSING', 'PEER_AUTH_MISSING', 'PEER_AUTH_EXPIRED', 'PEER_MAX_HOPS_EXCEEDED',
            'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED',
            'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
        ]);
        const HTTP_50X_STATUS_RE = /\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*50[234]\b|\b50[234]\s+(?:bad gateway|service unavailable|gateway time-?out)\b/i;
        const AUTH_HEADER_INLINE_RE = /\b(Bearer|ApiKey|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
        const URL_USERINFO_INLINE_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;
        const URL_QUERY_SECRET_RE = /([?&](?:api[_-]?key|key|token|access[_-]?token|secret|password|auth|sig)=)([^&\s#]+)/gi;
        const KV_SECRET_INLINE_RE = /\b(x-api-key|api[_-]?key)\s*([:=])\s*[^\s"',;}{]+/gi;
        const AUTH_PHASE_ERR_RE = /^\[user\.(?:login\.request|login\.verify|token\.refresh)\]/;

        const toFiniteNum = (v) => {
            if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
            if (typeof v === 'string' && v.trim() !== '') {
                const n = Number(v);
                return Number.isFinite(n) ? n : NaN;
            }
            return NaN;
        };

        const scrubPeerEndpoint = (raw) => {
            if (typeof raw !== 'string' || !raw) return raw || null;
            try {
                const u = new URL(raw);
                return scrubMetaValue(`${u.origin}${u.pathname}`, 0);
            } catch (_) {
                return scrubMetaValue(
                    raw.replace(URL_USERINFO_INLINE_RE, '$1[REDACTED]@')
                        .replace(/[?#][^\s]*/g, ''),
                    0
                );
            }
        };
        const scrubPeerErrorMessage = (raw) => {
            const s = typeof raw === 'string' && raw ? raw : 'Peer RPC dispatch failed';
            const cleaned = scrubMetaValue(s, 0)
                .replace(AUTH_HEADER_INLINE_RE, '$1 [REDACTED]')
                .replace(URL_USERINFO_INLINE_RE, '$1[REDACTED]@')
                .replace(URL_QUERY_SECRET_RE, '$1[REDACTED]')
                .replace(KV_SECRET_INLINE_RE, '$1$2[REDACTED]');
            return cleaned.length > 2048 ? `${cleaned.slice(0, 2048)}...[truncated]` : cleaned;
        };
        const normalizePeerErrorCode = (rawCode, httpStatus) => {
            const num = toFiniteNum(rawCode);
            if (Number.isFinite(num) && Number.isInteger(num)) return num;
            if (typeof rawCode === 'string' && rawCode.trim()) {
                const cleaned = scrubPeerErrorMessage(rawCode.trim()).slice(0, 64);
                return cleaned || 'PEER_DISPATCH_FAILED';
            }
            if (Number.isFinite(httpStatus) && httpStatus > 0) return `HTTP_${Math.floor(httpStatus)}`;
            return 'PEER_DISPATCH_FAILED';
        };
        const sanitizeSuspendReason = (raw, fallback = 'PEER_DISPATCH_FAILED') => {
            const s = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
            if (!s || RESERVED_SUSPEND_REASON_CODES.has(s)) return fallback;
            return s.slice(0, 64);
        };

        const isAmbiguousPeerDispatchError = (err) => {
            if (!err) return false;
            const rawMsg = typeof err.message === 'string' ? err.message : '';
            if (AUTH_PHASE_ERR_RE.test(rawMsg)) return false;

            const rpcCode = Number.isFinite(toFiniteNum(err.rpcCode))
                ? toFiniteNum(err.rpcCode)
                : toFiniteNum(err.code);
            if (err.isRpcError === true) {
                return rpcCode === -32099;
            }
            if (Number.isFinite(rpcCode)) {
                if (DETERMINISTIC_REJECT_RPC_CODES.has(rpcCode)) return false;
                if (rpcCode === -32099) return true;
            }

            // Pre-connect / DNS / TLS / local config errors on err or err.cause are deterministic
            // (the peer never accepted the HTTP request — never retain a live flcb_ token).
            const topCode = typeof err.code === 'string' ? err.code.trim().toUpperCase() : '';
            const causeCode = (err.cause && typeof err.cause.code === 'string')
                ? err.cause.code.trim().toUpperCase()
                : '';
            for (const c of [topCode, causeCode]) {
                if (!c) continue;
                if (DETERMINISTIC_LOCAL_CODES.has(c) || c.startsWith('CERT_') || c.startsWith('ERR_TLS_')) {
                    return false;
                }
            }
            if (err.cause && typeof err.cause.message === 'string' && /redirect/i.test(err.cause.message)) {
                return false;
            }

            const httpStatus = Number.isFinite(toFiniteNum(err.httpStatus))
                ? toFiniteNum(err.httpStatus)
                : toFiniteNum(err.status);
            if (Number.isFinite(httpStatus)) {
                if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408) return false;
                if ([408, 502, 503, 504].includes(httpStatus)) return true;
            }
            const codeStr = topCode.toLowerCase();
            const msgStr = rawMsg.toLowerCase();
            if (HTTP_50X_STATUS_RE.test(msgStr)) return true;
            return [
                'timeout', 'etimedout', 'econnreset', 'socket hang up', 'fetch failed',
                'aborted', 'abort_err', 'network', 'epipe', 'ehostunreach',
                'upstream service error',
            ].some((pat) => codeStr.includes(pat) || msgStr.includes(pat));
        };

        const recordPeerFailure = (actionIndex, action, tokenRecord, errObj, { revokeToken = true } = {}) => {
            if (revokeToken) {
                revokedTokenIds.add(tokenRecord.tokenId);
            } else {
                ambiguousTokenIds.add(tokenRecord.tokenId);
            }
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
                        reasonCode: sanitizeSuspendReason(action.onError.reasonCode || errObj.code, 'PEER_DISPATCH_FAILED'),
                        errorObj: errObj,
                    };
                }
            }
        };

        for (const item of issuedPeerTokens) {
            const { actionIndex, action, rawToken, tokenHash, tokenRecord } = item;

            const transientCandidate = (action.paramsFromMeta && transientActionMeta && Object.prototype.hasOwnProperty.call(transientActionMeta, action.paramsFromMeta))
                ? transientActionMeta[action.paramsFromMeta]
                : undefined;
            const rawFromMeta = transientCandidate !== undefined
                ? transientCandidate
                : (action.paramsFromMeta && baseInstance.meta ? baseInstance.meta[action.paramsFromMeta] : undefined);
            const fromMetaObj = (rawFromMeta && typeof rawFromMeta === 'object' && !Array.isArray(rawFromMeta))
                ? rawFromMeta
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
                    endpoint: scrubPeerEndpoint(endpoint),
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
                const hasOnErrorTransition = Boolean(
                    action.onError
                    && typeof action.onError === 'object'
                    && typeof action.onError.event === 'string'
                    && action.onError.event.trim()
                );
                // On ambiguous transport/gateway timeouts (e.g. remote Router 10s -32099 while peer worker
                // still executes the queued dispatch), retain the bound one-time flcb_ token (still scoped
                // to instanceId + transitionId + allowedEvents + ttlMs) so a late callback does not die
                // with -32003 Unauthorized. Deterministic rejections or explicit onError transitions still revoke.
                const retainToken = isAmbiguousPeerDispatchError(err) && !hasOnErrorTransition;
                if (!retainToken) {
                    await redis.del(`${CBTOKEN_PREF}${tokenHash}`);
                    await redis.del(`${CBTOKEN_PREF}ID:${tokenRecord.tokenId}`);
                }
                const httpStatus = Number.isFinite(toFiniteNum(err.httpStatus))
                    ? toFiniteNum(err.httpStatus)
                    : toFiniteNum(err.status);
                const errCode = normalizePeerErrorCode(err.code ?? err.rpcCode, httpStatus);
                const safeEndpoint = scrubPeerEndpoint(endpoint);
                const errObj = {
                    method: action.method,
                    endpoint: safeEndpoint,
                    code: errCode,
                    message: scrubPeerErrorMessage(err.message),
                    ...(retainToken ? { tokenRetained: true } : {}),
                    at: clock.now(),
                };
                logger.warn(
                    `Instance ${id} peer_rpc_with_callback (${action.method} -> ${safeEndpoint}) failed: ${errObj.message}`
                    + (retainToken ? ' (flcb_ token retained for late callback)' : '')
                );
                recordPeerFailure(actionIndex, action, tokenRecord, errObj, { revokeToken: !retainToken });
            }
        }

        let finalInstance = baseInstance;
        const finalTasks = [...initialTasks];

        if (issuedPeerTokens.length > 0) {
            let errTransitionParams = null;
            await withInstanceLock(key, async () => {
                if (revokedTokenIds.size > 0 || ambiguousTokenIds.size > 0 || Object.keys(postMetaWrites).length > 0) {
                    const updated = await optimisticUpdate(redis, key, (cur) => {
                        const curTid = Array.isArray(cur.history) ? cur.history.at(-1)?.transition_id : null;
                        const nextMeta = curTid === transitionId
                            ? enforceOwnerMetaField({ ...(cur.meta || {}), ...postMetaWrites }, resolveOwner(req), cur)
                            : cur.meta;
                        return {
                            ...cur,
                            meta: nextMeta,
                            pending_callbacks: (Array.isArray(cur.pending_callbacks) ? cur.pending_callbacks : [])
                                .filter((cb) => cb && !revokedTokenIds.has(cb.tokenId))
                                .map((cb) => (ambiguousTokenIds.has(cb.tokenId) ? { ...cb, dispatchAmbiguous: true } : cb)),
                        };
                    });
                    if (updated) finalInstance = updated;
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
                    const errAdv = (errCommitted && errCommitted.alreadyFinalized)
                        ? errCommitted.result
                        : await executePeerAndFinalize(errCommitted);
                    if (Array.isArray(errAdv._tasks)) finalTasks.push(...errAdv._tasks);
                    const { _tasks: _ignoredTasks, _peerDispatch: _ignoredPd, _lane: _ignoredLane, ...cleanInst } = errAdv;
                    finalInstance = cleanInst;
                } catch (onErr) {
                    logger.warn(`Instance ${id} peer_rpc_with_callback onError (${firstOnErrorTrigger.event}) skipped: ${onErr.message}`);
                }
            }
        }

        if (!quietLog) {
            logger.info(`Instance ${id}: ${fromState} → ${toState} (${transitionId}, ${finalTasks.length} tasks${forced ? ', forced' : ''})`);
        }
        return {
            ...finalInstance,
            _tasks: finalTasks,
            ...(issuedPeerTokens.length > 0 ? { _peerDispatch } : {}),
            ...(clientLane ? { _lane: clientLane } : {}),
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
        });

        if (staleSuspendDelayedMembers.length > 0 && typeof redis.zRem === 'function') {
            await redis.zRem(DELAYED_ZSET, staleSuspendDelayedMembers).catch(() => {});
        }

        // §3.4.1 post-suspend pipeline: 1) lane releaseOnSuspendCodes / cascadeSuspendCodes, 2) assistPolicy triage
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

        // Cascade-suspend queued waiters on the same lane (after releasing current instance lock-safe work)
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
            });

            if (staleAssistDelayedMembers.length > 0 && typeof redis.zRem === 'function') {
                await redis.zRem(DELAYED_ZSET, staleAssistDelayedMembers).catch(() => {});
            }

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

            // Reconcile shared resource lane on resume (re-acquire if released, or recover cascaded waiters)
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

        // Recover any waiters cascade-suspended by this holder back into the lane queue (§2.2.3)
        if (cascadedWaitersToResume.length > 0 && !_internalLaneCascadeRecovery) {
            await recoverCascadedWaiters(cascadedWaitersToResume, id);
        }

        return resumedInstance;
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

    const api = {
        /**
         * fulfillment.instance.create — new lifecycle record in DRAFT state.
         * Optional `idempotent: true` deduplicates by (profileId, sourceId) within $owner scope.
         */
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

                // §2.2.3: Claim `activeKey` AFTER idempotent check and AFTER persisting the instance
                // (so concurrent readers never mistake the newly claiming winner for a missing record).
                // On conflict (-32009), roll back the tentative instance record cleanly.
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
        },

        /**
         * fulfillment.instance.resume — restore a suspended (`suspend()`) or held (`hold()`)
         * instance back to its blockedState / prevState.
         */
        async resume({ id, resolution = null, metaUpdate, meta, expectedTransitionId = null } = {}, req) {
            return resumeInternal({ id, resolution, metaUpdate, meta, expectedTransitionId }, req);
        },

        /**
         * fulfillment.instance.reap — sweep instances whose current state exceeded
         * `profile.stateTtls[state].ttlMs` (or v1.8 `lane.maxHoldMs` / `lane.queueTimeoutMs`).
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

                // v1.8 lane safety sweeps:
                //   (a) if already suspended (e.g. unanswered CAPTCHA retaining lane lease) and holdAgeMs >= maxHoldMs,
                //       evict the stale lane lease while preserving ASSIST_REQUIRED suspension (F-05).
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

                //   (b) active (non-suspended) lane queueTimeoutMs & maxHoldMs sweeps
                if (!inst.suspension && inst.lane && pLane && typeof pLane === 'object') {
                    if (inst.lane.status === 'QUEUED') {
                        // §2.2.3 item 4: while QUEUED on a lane, stateTtls is suspended; queueTimeoutMs governs instead.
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
                                        const res = await advance({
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
                // Do not reap while the instance is legally waiting inside a declarative delayMs / notBefore window
                if (maxPendingFireAt > now) continue;

                const lastDelayedFiredAt = (latestTid && inst.lastDelayedAction && inst.lastDelayedAction.transitionId === latestTid && typeof inst.lastDelayedAction.firedAt === 'number')
                    ? inst.lastDelayedAction.firedAt
                    : 0;
                // §2.2.3 item 4: for states in acquireOnStates, stateTtls starts from the lane grant timestamp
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
         * fulfillment.instance.flush — dispatch due declarative delayed actions (`delayMs` / `notBefore`),
         * v1.8 lane cooldown/grant wakes (`lane_wake:` / `lane_dispatch:`), and `assistPolicy`
         * bounded auto-resumes (`assist_resume:`) from `FULFILLMENT:DELAYED`.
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
                                // Leave dispMember in DELAYED_ZSET for admin or the owning tenant's flush!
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
                            const peerRes = await executePeerAndFinalize({ ...execArgs, _autoDepth: 0, quietLog: true });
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
                        const peerRes = await executePeerAndFinalize({ ...execArgs, _autoDepth: 0, quietLog: true });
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

                    const liveDecision = evaluateAssistPolicy(prof, curInst, curInst.suspension, now);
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
                        const resumed = await resumeInternal({
                            id: instanceId,
                            resolution: pendingResume.resolution,
                            expectedTransitionId: suspTid,
                            _internalAssist: pendingResume,
                        }, sysReq);
                        const resumedTid = Array.isArray(resumed.history) ? resumed.history.at(-1)?.transition_id || null : null;
                        try {
                            const advRes = await advance({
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
                            // §2.2.4 item 5: if resumeEvent hits an already-fired `once` action or `nonRepeatable`,
                            // convert cleanly to `hold` (parked in ASSIST_REQUIRED) and record reason without replaying!
                            if (blockReason === 'ONCE_ACTION_ALREADY_FIRED' || blockReason === 'NON_REPEATABLE_STATE') {
                                await withInstanceLock(instKey, async () => {
                                    try {
                                        await suspendUnlocked({
                                            id: instanceId,
                                            reason: `assistPolicy degraded to hold: ${advErr.message}`,
                                            reasonCode: 'ASSIST_ONCE_BLOCKED',
                                            expectedTransitionId: resumedTid,
                                        }, sysReq);
                                    } catch (_) {
                                        return; // Concurrent callback already advanced past resumedTid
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
                    assertActivatedProfile(profile, initialInstance.profileId, 'issue callback tokens');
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
         * condition (and `nonRepeatable`, while still honoring `once` unless `replayOnce: true`).
         */
        async override({ id, event, reason, replayOnce = false } = {}, req) {
            if (!isAdmin(req)) throw jsonrpc.FORBIDDEN('override requires admin permit');
            if (!reason)       throw jsonrpc.MISSING_PARAM('reason');
            return advance({ id, event, skipCondition: true, forced: true, replayOnce: Boolean(replayOnce), reason }, req);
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

                    const next = { ...current, updatedBy: req?.user || null, updatedAt: clock.now() };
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

    Object.defineProperty(api, 'setBarrierLogic', {
        value(b) { barrierLogic = b; },
        enumerable: false,
    });

    return api;
};
