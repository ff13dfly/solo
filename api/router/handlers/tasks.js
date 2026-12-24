const axios = require('axios');
const tweetnacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');
const config = require('../config');

// --- BACKGROUND TASK PROCESSING ---

let CACHED_WHITELIST = null;
let LAST_FETCH = 0;
const CACHE_TTL = 60000; // 60 seconds

/**
 * Validates and retrieves the task whitelist, prioritizing Redis source of truth.
 */
async function getWhitelist(redisClient) {
    const now = Date.now();
    // Use cache if fresh
    if (CACHED_WHITELIST && (now - LAST_FETCH < CACHE_TTL)) {
        return CACHED_WHITELIST;
    }

    // Try fetch from Redis
    if (redisClient && redisClient.isOpen) {
        try {
            const data = await redisClient.get(config.redis.taskWhitelistKey);
            if (data) {
                CACHED_WHITELIST = JSON.parse(data);
                LAST_FETCH = now;
                return CACHED_WHITELIST;
            }
        } catch (e) {
            console.warn('[Tasks] Failed to fetch whitelist from Redis, falling back to config/cache:', e.message);
        }
    }

    // Fallback: Use config or existing cache (stale)
    if (!CACHED_WHITELIST) {
        CACHED_WHITELIST = config.taskWhitelist || {};
    }
    return CACHED_WHITELIST;
}

const validator = require('./validator');
const { FULFILLMENT_ID_RE, FULFILLMENT_PROFILE_RE } = require('./trace');

const MIN_TASK_TIMEOUT_MS = 1000;
const DEFAULT_TASK_TIMEOUT_MS = 5000;
const DEFAULT_MAX_TASK_TIMEOUT_MS = 120000;
const MAX_TASK_ATTEMPTS_CAP = 10;
const MAX_TASK_BACKOFF_MS = 30000;
const MAX_TASK_ERROR_LEN = 2048;
const MAX_ERROR_QUEUE_LEN = 2000;
const MAX_CONCURRENT_TASKS = 16;

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (obj, k) => Boolean(
    obj && typeof obj === 'object' && typeof k === 'string' && !PROTO_KEYS.has(k) && Object.prototype.hasOwnProperty.call(obj, k)
);
const FLCB_RE = /flcb_[A-Za-z0-9_-]{8,}/g;
const BEARER_RE = /\b(Bearer|ApiKey)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_CRED_RE = /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

// Deterministic JSON-RPC protocol / auth / validation / domain-conflict errors.
// SOLO microservices return HTTP 200 for JSON-RPC errors by default (library/jsonrpc.js):
// without inspecting resp.data.error, a rejected _task vanishes with zero retries and zero
// ERROR:QUEUE:router trace. Deterministic rejections fail fast on attempt 1 (TASK_RPC_REJECTED);
// transient errors (-32006, -32007, -32029, -32099, -32603, network/timeout) retry up to maxAttempts.
const DETERMINISTIC_RPC_ERROR_CODES = new Set([
    -32700, // Parse error
    -32600, // INVALID_REQUEST
    -32601, // METHOD_NOT_FOUND
    -32602, // INVALID_PARAMS / MISSING_PARAM
    -32604, // ACCESS_DENIED
    -32000, // TRUST_ANCHOR_MISSING / MALFORMED_TOKEN
    -32001, // AUTH_REQUIRED / INVALID_SIGNATURE
    -32002, // NOT_FOUND
    -32003, // UNAUTHORIZED
    -32004, // ALREADY_EXISTS
    -32005, // FORBIDDEN
    -32009, // CONFLICT
    -32010, // CATEGORY_INVALID
    -32011, // CATEGORY_NOT_FOUND
    -32012, // CATEGORY_PERMISSION_DENIED
]);

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function sanitizeTaskErrorMessage(raw) {
    let text = '';
    if (typeof raw === 'string') {
        text = raw;
    } else if (raw !== undefined && raw !== null) {
        try {
            text = JSON.stringify(raw);
        } catch (_) {
            text = String(raw);
        }
    }
    if (!text) text = 'Task execution failed';
    const scrubbed = text
        .replace(FLCB_RE, '[REDACTED_FLCB]')
        .replace(BEARER_RE, '$1 [REDACTED]')
        .replace(URL_CRED_RE, '$1$2:[REDACTED]@');
    return scrubbed.length > MAX_TASK_ERROR_LEN
        ? `${scrubbed.slice(0, MAX_TASK_ERROR_LEN)}...[truncated]`
        : scrubbed;
}

function extractRpcError(data) {
    if (!data || typeof data !== 'object' || data.error === undefined || data.error === null) {
        return null;
    }
    const err = data.error;
    const rpcCode = (typeof err === 'object' && typeof err.code === 'number' && Number.isFinite(err.code))
        ? err.code
        : null;
    const rawMessage = (typeof err === 'object' && typeof err.message === 'string' && err.message)
        ? err.message
        : err;
    return { rpcCode, message: sanitizeTaskErrorMessage(rawMessage) };
}

function resolveTaskTimeoutMs(task, method, targetService, SERVICES, CAPABILITY_MAP) {
    const cfgTasks = config.tasks || {};
    const defaultMs = Number(cfgTasks.timeoutMs) > 0 ? Number(cfgTasks.timeoutMs) : DEFAULT_TASK_TIMEOUT_MS;
    const maxMs = Math.max(
        MIN_TASK_TIMEOUT_MS,
        Number(cfgTasks.maxTimeoutMs) > 0 ? Number(cfgTasks.maxTimeoutMs) : DEFAULT_MAX_TASK_TIMEOUT_MS
    );

    const taskOverride = task && typeof task.timeoutMs === 'number' && Number.isFinite(task.timeoutMs) && task.timeoutMs > 0
        ? task.timeoutMs
        : null;
    const capEntry = hasOwn(CAPABILITY_MAP, method) ? CAPABILITY_MAP[method] : null;
    const capOverride = (capEntry && typeof capEntry.taskTimeoutMs === 'number' && Number.isFinite(capEntry.taskTimeoutMs) && capEntry.taskTimeoutMs > 0)
        ? capEntry.taskTimeoutMs
        : null;
    const svcEntry = hasOwn(SERVICES, targetService) ? SERVICES[targetService] : null;
    const svcMethods = svcEntry && Array.isArray(svcEntry.methods) ? svcEntry.methods : null;
    const svcMethodDecl = (!capOverride && svcMethods)
        ? svcMethods.find((m) => m && m.name === method)
        : null;
    const svcOverride = (svcMethodDecl && typeof svcMethodDecl.taskTimeoutMs === 'number' && Number.isFinite(svcMethodDecl.taskTimeoutMs) && svcMethodDecl.taskTimeoutMs > 0)
        ? svcMethodDecl.taskTimeoutMs
        : null;

    const chosen = taskOverride ?? capOverride ?? svcOverride ?? defaultMs;
    return Math.min(maxMs, Math.max(MIN_TASK_TIMEOUT_MS, Math.trunc(chosen)));
}

async function persistTaskQueueEntry(redisClient, entry) {
    if (!redisClient || !redisClient.isOpen) return;
    const queueKey = `${config.redis.errorQueuePrefix}router`;
    try {
        await redisClient.rPush(queueKey, JSON.stringify(entry));
        if (typeof redisClient.lTrim === 'function') {
            await redisClient.lTrim(queueKey, -MAX_ERROR_QUEUE_LEN, -1);
        }
    } catch (e) {
        console.warn('[Tasks] Could not persist task error to ERROR:QUEUE:router:', e.message);
    }
}

/**
 * POSTs one internal task RPC with bounded retry + exponential backoff.
 * Re-signs a fresh X-Router-Token (`iat: Date.now()`) per attempt so long-timeout retries
 * never trip `parseRouterToken`'s 300s replay-protection window, and inspects JSON-RPC
 * response bodies so HTTP 200 `{ error }` replies are never silently swallowed.
 */
async function postWithRetry(url, rpcBody, buildHeaders, redisClient, targetService, method, { sourceService = null, timeoutMs = DEFAULT_TASK_TIMEOUT_MS } = {}) {
    const cfgTasks = config.tasks || {};
    const maxAttempts = Math.min(MAX_TASK_ATTEMPTS_CAP, Math.max(1, Math.trunc(Number(cfgTasks.maxAttempts) || 3)));
    const retryBaseMs = Math.min(MAX_TASK_BACKOFF_MS, Math.max(1, Math.trunc(Number(cfgTasks.retryBaseMs) || 200)));
    let lastErrMsg = 'Task execution failed';
    let lastRpcCode = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const headers = typeof buildHeaders === 'function' ? buildHeaders() : buildHeaders;
        try {
            const resp = await axios.post(url, rpcBody, { headers, timeout: timeoutMs });
            const rpcErr = extractRpcError(resp && resp.data);
            if (!rpcErr) {
                return;
            }
            if (rpcErr.rpcCode !== null && DETERMINISTIC_RPC_ERROR_CODES.has(rpcErr.rpcCode)) {
                console.error(`[Tasks] Rejected by ${targetService}.${method} (rpcCode=${rpcErr.rpcCode}, no retry):`, rpcErr.message);
                await persistTaskQueueEntry(redisClient, {
                    code: 'TASK_RPC_REJECTED',
                    rpcCode: rpcErr.rpcCode,
                    service: targetService,
                    ...(sourceService ? { sourceService } : {}),
                    targetService,
                    method,
                    error: rpcErr.message,
                    attempts: attempt,
                    stamp: new Date().toISOString()
                });
                return;
            }
            lastErrMsg = rpcErr.message;
            lastRpcCode = rpcErr.rpcCode;
            console.error(`[Tasks] Transient RPC error from ${targetService}.${method} (attempt ${attempt}/${maxAttempts}, rpcCode=${rpcErr.rpcCode}):`, rpcErr.message);
            if (attempt < maxAttempts) await sleep(Math.min(MAX_TASK_BACKOFF_MS, retryBaseMs * (2 ** (attempt - 1))));
        } catch (e) {
            let respErr = null;
            try {
                respErr = extractRpcError(e && e.response && e.response.data);
            } catch (_) {
                respErr = null;
            }
            if (respErr && respErr.rpcCode !== null && DETERMINISTIC_RPC_ERROR_CODES.has(respErr.rpcCode)) {
                console.error(`[Tasks] Rejected by ${targetService}.${method} (rpcCode=${respErr.rpcCode}, no retry):`, respErr.message);
                await persistTaskQueueEntry(redisClient, {
                    code: 'TASK_RPC_REJECTED',
                    rpcCode: respErr.rpcCode,
                    service: targetService,
                    ...(sourceService ? { sourceService } : {}),
                    targetService,
                    method,
                    error: respErr.message,
                    attempts: attempt,
                    stamp: new Date().toISOString()
                });
                return;
            }
            lastErrMsg = respErr ? respErr.message : sanitizeTaskErrorMessage(e && e.message);
            lastRpcCode = respErr ? respErr.rpcCode : null;
            console.error(`[Tasks] Execution failed for ${targetService}.${method} (attempt ${attempt}/${maxAttempts}):`, lastErrMsg);
            if (attempt < maxAttempts) await sleep(Math.min(MAX_TASK_BACKOFF_MS, retryBaseMs * (2 ** (attempt - 1))));
        }
    }

    await persistTaskQueueEntry(redisClient, {
        code: 'TASK_ERROR',
        ...(lastRpcCode !== null ? { rpcCode: lastRpcCode } : {}),
        service: targetService,
        ...(sourceService ? { sourceService } : {}),
        targetService,
        method,
        error: lastErrMsg,
        attempts: maxAttempts,
        stamp: new Date().toISOString()
    });
}

/**
 * Executes a list of background tasks. Each task is dispatched concurrently and
 * independently (one task's retries never block another's), but this function's own
 * returned promise only resolves once every task has either succeeded or exhausted
 * its retries — see @attention 4.
 *
 * @param {Array} tasks - Array of { service, method, params } objects.
 * @param {string} username - Contextual user to associate with the task.
 * @param {boolean} isAdmin - Admin flag for the signer payload.
 * @param {object} SERVICES - Service registry for URL lookups.
 * @param {object} keypair - Router's identity for Level 3 signing.
 * @param {object} redisClient - For error persistence.
 * @param {string} sourceService - The service that originated the task request.
 * @param {object} CAPABILITY_MAP - The global capability map for schema validation.
 *
 * @why Enables downstream services to request side-effects (e.g., sending a push notice)
 *      without making the primary API request wait for those side-effects to complete.
 * @attention
 *   1. ISOLATION: Tasks are executed using an isolated Level 3 auth payload with `context: 'task'`.
 *   2. SECURITY: Strictly enforces whitelist to prevent unauthorized service calls.
 *   3. VALIDATION: Enforces schema validation on internal tasks to prevent chain OOM/logic errors.
 *   4. DELIVERY: Callers (router/index.js) still call this without awaiting it, so the
 *      primary request's response latency is unaffected — this function's internal
 *      await/retry only bounds how long a task keeps trying in the background, it does
 *      not change the overall at-most-once delivery semantics (still no durable queue).
 */
async function processTasks(tasks, username, isAdmin, SERVICES, keypair, redisClient, sourceService, CAPABILITY_MAP, traceCtx = null, constraints = null, principalMeta = null) {
    if (!Array.isArray(tasks) || tasks.length === 0) return;

    console.log(`[Tasks] Dispatching ${tasks.length} background operations from ${sourceService}...`);

    /**
     * Persist a "this task will never run" verdict to ERROR:QUEUE:router.
     *
     * @why Everything below that stops a task used to fall into one of two camps, in the
     *   SAME function: a schema-validation failure was written to ERROR:QUEUE, while every
     *   security/whitelist rejection got a bare console.warn and vanished. That asymmetry
     *   had it exactly backwards — a delivery failure is an ops problem, but a task blocked
     *   by policy is a **配置与设计不匹配**, and nobody can discover it: `_tasks` is deleted
     *   from the response before the client sees it (forward.js), processTasks is not
     *   awaited, and the whitelist is consulted AFTER res.json() has already returned 200.
     *   So the caller sees a clean success, the state machine advances, and the business
     *   action simply never happens. Reported twice from downstream (fulfillment dispatch,
     *   browser-extension AI extraction) — both times only found by reading router source.
     *   (docs/feedback/done/fulfillment-actions-have-no-business-egress.md §五.1)
     *
     * Purely additive: same queue, same envelope shape as TASK_VALIDATION_ERROR (`stamp`
     * stays ISO to keep one readable shape per queue), never throws, never changes whether
     * a task runs. `gate` says which of the three checks fired, so an operator can go
     * straight to the right half of setting.task.update.
     */
    async function recordBlocked({ gate, targetService, method, error }) {
        await persistTaskQueueEntry(redisClient, {
            code: 'TASK_BLOCKED',
            gate,
            service: targetService,   // keep `service` — TASK_VALIDATION_ERROR consumers read it
            sourceService,
            targetService,
            method,
            error: sanitizeTaskErrorMessage(error),
            stamp: new Date().toISOString()
        });
    }

    async function dispatchOne(task) {
        try {
            if (!task || typeof task !== 'object') return;
            const { service: targetService, method, params } = task;

            // --- SECURITY: WHITELIST CHECK ---
            const whitelist = await getWhitelist(redisClient);
            const rule = hasOwn(whitelist, targetService) ? whitelist[targetService] : null;

            if (!rule) {
                console.warn(`[Security] BLOCKED task: Target '${targetService}' is not in the task whitelist.`);
                await recordBlocked({
                    gate: 'target', targetService, method,
                    error: `Target '${targetService}' is not in the task whitelist. Add it with setting.task.update (read setting.task.get first — it replaces the WHOLE map).`
                });
                return;
            }

            // Check Source Restriction
            const allowedSources = rule.allowFrom || [];
            if (!allowedSources.includes('*') && !allowedSources.includes(sourceService)) {
                console.warn(`[Security] BLOCKED task: Source '${sourceService}' is not allowed to trigger '${targetService}'.`);
                await recordBlocked({
                    gate: 'source', targetService, method,
                    error: `Source '${sourceService}' is not in allowFrom for '${targetService}' (${JSON.stringify(allowedSources)}).`
                });
                return;
            }

            // Check Method Restriction
            const allowedMethods = rule.allowMethods || [];
            if (!allowedMethods.includes('*') && !allowedMethods.includes(method)) {
                console.warn(`[Security] BLOCKED task: Method '${method}' is not allowed for '${targetService}'.`);
                await recordBlocked({
                    gate: 'method', targetService, method,
                    error: `Method '${method}' is not in allowMethods for '${targetService}' (${JSON.stringify(allowedMethods)}).`
                });
                return;
            }

            // --- RESOLUTION ---
            const targetSvcConfig = hasOwn(SERVICES, targetService) ? SERVICES[targetService] : null;
            if (!targetSvcConfig) {
                console.warn(`[Tasks] Target service not found: ${targetService}`);
                // Same silence, different cause: the target passed the whitelist but is not
                // in SERVICES — a whitelist entry naming a service this deployment does not
                // run. Left un-persisted this looks identical to "it worked".
                await recordBlocked({
                    gate: 'resolution', targetService, method,
                    error: `Target service '${targetService}' is whitelisted but not registered in this deployment (deploy/services.json).`
                });
                return;
            }

            // --- VALIDATION: Internal Schema Gate ---
            // Even internal tasks must follow the contract to prevent propagation of malformed data.
            const capDecl = (CAPABILITY_MAP && hasOwn(CAPABILITY_MAP, method)) ? CAPABILITY_MAP[method] : null;
            const svcDecl = (!capDecl && Array.isArray(targetSvcConfig.methods))
                ? targetSvcConfig.methods.find((m) => m && m.name === method)
                : null;
            const methodSchema = (capDecl && capDecl.params) || (svcDecl && svcDecl.params) || null;
            if (methodSchema) {
                const validationError = validator.validateParams(params, methodSchema);
                if (validationError) {
                    console.error(`[Security] BLOCKED task: Parameters for '${method}' failed schema validation:`, validationError.message);
                    await persistTaskQueueEntry(redisClient, {
                        code: 'TASK_VALIDATION_ERROR',
                        service: targetService,
                        sourceService,
                        targetService,
                        method,
                        error: sanitizeTaskErrorMessage(validationError.message),
                        stamp: new Date().toISOString()
                    });
                    return;
                }
            }

            // --- EXECUTION ---
            // Generate "Task Context" Authorization
            const effFulfillmentId = (typeof task.fulfillmentId === 'string' && FULFILLMENT_ID_RE.test(task.fulfillmentId))
                ? task.fulfillmentId
                : (traceCtx && traceCtx.fulfillmentId) || null;
            const effProfileId = (typeof task.profileId === 'string' && FULFILLMENT_PROFILE_RE.test(task.profileId))
                ? task.profileId
                : (traceCtx && traceCtx.profileId) || null;
            const taskMeta = {};
            if (traceCtx) {
                taskMeta.trace = traceCtx.trace;
                taskMeta.depth = traceCtx.depth;
            }
            if (effFulfillmentId) taskMeta.fulfillmentId = effFulfillmentId;
            if (effProfileId) taskMeta.profileId = effProfileId;

            const hasTaskOwner = sourceService === 'fulfillment'
                && task._owner
                && typeof task._owner === 'object'
                && typeof task._owner.field === 'string'
                && task._owner.field.length > 0;
            const effectiveIsAdmin = hasTaskOwner ? false : isAdmin;
            const effectiveConstraints = hasTaskOwner
                ? ((constraints && constraints.$owner) ? constraints : { ...(constraints || {}), $owner: task._owner })
                : constraints;

            const VALID_PRINCIPAL_TYPES = new Set(['human', 'system', 'integrator', 'passport', 'guest']);
            const rawUserName = (principalMeta && typeof principalMeta.userName === 'string')
                ? principalMeta.userName.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').trim().slice(0, 128)
                : '';
            let effectivePrincipalType = (principalMeta && typeof principalMeta.principalType === 'string' && VALID_PRINCIPAL_TYPES.has(principalMeta.principalType))
                ? principalMeta.principalType
                : null;
            // When fulfillment downgrades an unscoped system/admin caller to a tenant $owner scope,
            // never forward principalType='system' alongside constraints.$owner.
            if (hasTaskOwner && effectivePrincipalType === 'system') {
                effectivePrincipalType = 'passport';
            }

            const baseAuthPayload = {
                iss: 'router',
                user: username,
                ...(rawUserName ? { userName: rawUserName } : {}),
                ...(effectivePrincipalType ? { principalType: effectivePrincipalType } : {}),
                permit: effectiveIsAdmin ? 'admin' : 'user',
                context: 'task',
                ...(effectiveConstraints && typeof effectiveConstraints === 'object' && Object.keys(effectiveConstraints).length ? { constraints: effectiveConstraints } : {}),
                // Chain correlation: the async task belongs to the request's chain —
                // same trace, same depth (a _task is an RPC hop, not an event hop), plus optional fulfillment attribution.
                ...(Object.keys(taskMeta).length ? { meta: taskMeta } : {})
            };

            const buildHeaders = () => {
                const payloadStr = JSON.stringify({
                    ...baseAuthPayload,
                    iat: Date.now(),
                });
                const payloadBytes = new TextEncoder().encode(payloadStr);
                const signature = tweetnacl.sign.detached(payloadBytes, keypair.secretKey);
                return {
                    'Content-Type': 'application/json',
                    'X-Router-Token': bs58.encode(Buffer.from(payloadStr)),
                    'X-Router-Signature': bs58.encode(signature),
                };
            };

            const rpcBody = {
                jsonrpc: '2.0',
                method: method,
                params: params,
                id: `task-${Date.now()}`
            };

            const timeoutMs = resolveTaskTimeoutMs(task, method, targetService, SERVICES, CAPABILITY_MAP);
            await postWithRetry(targetSvcConfig.url, rpcBody, buildHeaders, redisClient, targetService, method, {
                sourceService,
                timeoutMs
            });

        } catch (e) {
            console.error(`[Tasks] Internal dispatcher error:`, e.message);
        }
    }

    if (tasks.length <= MAX_CONCURRENT_TASKS) {
        await Promise.all(tasks.map(dispatchOne));
    } else {
        let cursor = 0;
        const workers = Array.from({ length: MAX_CONCURRENT_TASKS }, async () => {
            while (cursor < tasks.length) {
                const idx = cursor++;
                await dispatchOne(tasks[idx]);
            }
        });
        await Promise.all(workers);
    }
}

/**
 * Invalidate the in-process whitelist cache so the next getWhitelist() re-reads Redis
 * immediately (instead of up to CACHE_TTL later). Called by system.js right after an admin
 * whitelist write. Purely additive: the read path (getWhitelist) is unchanged and the 60s
 * TTL fallback still self-heals if this is never called.
 */
function invalidate() {
    CACHED_WHITELIST = null;
    LAST_FETCH = 0;
}

module.exports = { processTasks, invalidate };
