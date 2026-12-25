/**
 * Fulfillment Instance Shared Helpers & Context (`api/apps/fulfillment/logic/instance-helpers.js`)
 *
 * Extracted from `instance.js`:
 *   - Shared constants, metadata sanitizers (`stripSensitiveMeta`, `scrubMetaValue`),
 *     `$owner` scope guards, action delay calculation, and `flcb_` token spec minting;
 *   - Per-service store/lock/profile/sourced-meta context factory (`createInstanceContext`).
 */

const crypto = require('crypto');
const jsonrpc = require('../../../library/jsonrpc');
const rules = require('./rules');
const { walContext } = require('../../../library/entity');
const { isSafeMetaSourceMethod, normalizeIdPrefix } = require('./lint');
const { execDigest } = require('./profile');
const clock = require('../../../library/clock');

const DEFAULT_CALLBACK_TTL_MS    = 60 * 60 * 1000;          // 1 hour
const MAX_CALLBACK_TTL_MS        = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_PENDING_CALLBACKS      = 16;
const MAX_BARRIER_CHECKIN_LOG    = 16;
const DEFAULT_PREPARE_TIMEOUT_MS = 5000;
const MAX_PREPARE_TIMEOUT_MS     = 8000;
const MAX_ACTION_DELAY_MS        = 7 * 24 * 60 * 60 * 1000; // 7 days
const STATE_NAME_RE              = /^[A-Z][A-Z0-9_]{0,63}$/;
const PROTO_KEYS                 = new Set(['__proto__', 'constructor', 'prototype']);
// ADR-002: never persist bearer capability tokens into instance.meta / history.meta_update.
const sensitiveFields            = ['callbackToken', 'callback_token'];
const SENSITIVE_META_KEY_RE      = /^callback_?token$/i;
const SAFE_META_KEY_RE           = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const FLCB_INLINE_RE             = /flcb_[A-Za-z0-9_-]{8,}/g;

const RESERVED_SUSPEND_REASON_CODES = new Set([
    'LANE_CASCADE',
    'LANE_HOLD_TIMEOUT',
    'LANE_QUEUE_TIMEOUT',
    'ASSIST_ONCE_BLOCKED',
]);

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

function pickByDotPath(obj, dotPath) {
    if (!obj || typeof obj !== 'object' || typeof dotPath !== 'string' || !dotPath) return undefined;
    return dotPath.split('.').reduce((acc, part) => {
        if (!acc || typeof acc !== 'object' || PROTO_KEYS.has(part)) return undefined;
        return Object.prototype.hasOwnProperty.call(acc, part) ? acc[part] : undefined;
    }, obj);
}

const isAdmin = (req) => req?.permit === 'admin';

function createInstanceContext({ redis, config, relay, logger }) {
    const PREFIX        = config.redis.instancePrefix;
    const INDEX         = config.redis.instanceIndex;
    const SOURCE_PREFIX = config.redis.sourceIndexPrefix   || 'FULFILLMENT:SOURCE:';
    const CBTOKEN_PREF  = config.redis.callbackTokenPrefix || 'FULFILLMENT:CBTOKEN:';
    const DELAYED_ZSET  = config.redis.delayedQueueZset    || 'FULFILLMENT:DELAYED';
    const instanceLocks = new Map();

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

    const buildLogicData = (instance, mergedMeta, req) => ({
        instance:    { ...instance, meta: mergedMeta },
        meta:        mergedMeta,
        now:         clock.now(),
        user:        req?.user        || null,
        permit:      req?.permit      || null,
        constraints: req?.constraints || null,
    });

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

    return {
        PREFIX,
        INDEX,
        SOURCE_PREFIX,
        CBTOKEN_PREF,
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
    };
}

module.exports = {
    DEFAULT_CALLBACK_TTL_MS,
    MAX_CALLBACK_TTL_MS,
    MAX_PENDING_CALLBACKS,
    MAX_BARRIER_CHECKIN_LOG,
    DEFAULT_PREPARE_TIMEOUT_MS,
    MAX_PREPARE_TIMEOUT_MS,
    MAX_ACTION_DELAY_MS,
    STATE_NAME_RE,
    PROTO_KEYS,
    sensitiveFields,
    RESERVED_SUSPEND_REASON_CODES,
    isSafeMetaKey,
    resolveInstanceIdPrefix,
    resolveFullMethodName,
    resolveActionOnceKey,
    scrubMetaValue,
    stripSensitiveMeta,
    sanitizePeerResult,
    sameOwnerScope,
    enforceOwnerMetaField,
    computeActionDelayMs,
    mintPeerTokenSpec,
    pickByDotPath,
    isAdmin,
    createInstanceContext,
};
