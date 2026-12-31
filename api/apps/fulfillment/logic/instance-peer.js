/**
 * Fulfillment Peer Dispatch & Single-Use Callback Token Lifecycle
 * (`api/apps/fulfillment/logic/instance-peer.js`)
 *
 * Extracted from `instance.js`:
 *   - `executePeerAndFinalize`: dispatches `peer_rpc_with_callback`, classifies deterministic
 *     vs ambiguous timeouts (retaining `flcb_` on ambiguous transport/gateway faults), scrubs
 *     upstream secrets/URLs, and triggers `onError` (`suspend` or chained transition);
 *   - `token.issue` & `callback`: mints and atomically consumes (`GETDEL` / `CLAIMED`) `flcb_` tokens.
 */

const crypto = require('crypto');
const jsonrpc = require('../../../library/jsonrpc');
const rules = require('./rules');
const { optimisticUpdate } = require('../../../library/optimistic');
const { createPeerRelay } = require('../../../library/peer-relay');
const clock = require('../../../library/clock');
const {
    DEFAULT_CALLBACK_TTL_MS,
    MAX_CALLBACK_TTL_MS,
    MAX_PENDING_CALLBACKS,
    RESERVED_SUSPEND_REASON_CODES,
    isSafeMetaKey,
    scrubMetaValue,
    sanitizePeerResult,
    enforceOwnerMetaField,
} = require('./instance-helpers');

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

function toFiniteNum(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : NaN;
    }
    return NaN;
}

function scrubPeerEndpoint(raw) {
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
}

function scrubPeerErrorMessage(raw) {
    const s = typeof raw === 'string' && raw ? raw : 'Peer RPC dispatch failed';
    const cleaned = scrubMetaValue(s, 0)
        .replace(AUTH_HEADER_INLINE_RE, '$1 [REDACTED]')
        .replace(URL_USERINFO_INLINE_RE, '$1[REDACTED]@')
        .replace(URL_QUERY_SECRET_RE, '$1[REDACTED]')
        .replace(KV_SECRET_INLINE_RE, '$1$2[REDACTED]');
    return cleaned.length > 2048 ? `${cleaned.slice(0, 2048)}...[truncated]` : cleaned;
}

function normalizePeerErrorCode(rawCode, httpStatus) {
    const num = toFiniteNum(rawCode);
    if (Number.isFinite(num) && Number.isInteger(num)) return num;
    if (typeof rawCode === 'string' && rawCode.trim()) {
        const cleaned = scrubPeerErrorMessage(rawCode.trim()).slice(0, 64);
        return cleaned || 'PEER_DISPATCH_FAILED';
    }
    if (Number.isFinite(httpStatus) && httpStatus > 0) return `HTTP_${Math.floor(httpStatus)}`;
    return 'PEER_DISPATCH_FAILED';
}

function sanitizeSuspendReason(raw, fallback = 'PEER_DISPATCH_FAILED') {
    const s = typeof raw === 'string' ? raw.trim() : String(raw || '').trim();
    if (!s || RESERVED_SUSPEND_REASON_CODES.has(s)) return fallback;
    return s.slice(0, 64);
}

function isAmbiguousPeerDispatchError(err) {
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
}

function createInstancePeerHandlers({ redis, config, logger, ctx, runtime, indexManager }) {
    const {
        CBTOKEN_PREF,
        withInstanceLock,
        getInstanceKey,
        getInstance,
        loadProfile,
        assertActivatedProfile,
        resolveOwner,
        assertOwner,
        storeCallbackTokenRecord,
    } = ctx;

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
                    const hasMetaWrites = Object.keys(postMetaWrites).length > 0;
                    const peerProfile = (indexManager && hasMetaWrites && baseInstance && baseInstance.profileId)
                        ? await loadProfile(baseInstance.profileId).catch(() => null)
                        : null;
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
                    }, (indexManager && hasMetaWrites) ? {
                        onMulti: (multi, { before, next }) => {
                            indexManager.applySyncToMulti(multi, before, next, peerProfile);
                        },
                    } : {});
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
                                finalInstance = await runtime.suspendUnlocked({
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
                    const errCommitted = await withInstanceLock(key, () => runtime.commitAdvanceLocked(errTransitionParams, req));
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

    const token = {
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
    };

    async function callback({ event, metaUpdate, meta, callbackToken } = {}, req) {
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
            return await runtime.advance({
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
    }

    return {
        executePeerAndFinalize,
        token,
        callback,
    };
}

module.exports = { createInstancePeerHandlers };
