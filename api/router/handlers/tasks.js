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

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * POSTs one internal task RPC with bounded retry + exponential backoff. Only after
 * exhausting attempts does it persist to ERROR:QUEUE:router — already a real,
 * admin-queryable/clearable queue (administrator's error.list/listAll/clear), not a
 * new mechanism. Replaces the prior single-shot non-awaited axios.post, which could
 * silently drop a task (no retry, no trace at all if the process exited before the
 * in-flight request settled).
 */
async function postWithRetry(url, rpcBody, headers, redisClient, targetService, method) {
    const { maxAttempts, retryBaseMs } = config.tasks;
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            await axios.post(url, rpcBody, { headers, timeout: 5000 });
            return;
        } catch (e) {
            lastErr = e;
            console.error(`[Tasks] Execution failed for ${targetService}.${method} (attempt ${attempt}/${maxAttempts}):`, e.message);
            if (attempt < maxAttempts) await sleep(retryBaseMs * (2 ** (attempt - 1)));
        }
    }

    if (redisClient && redisClient.isOpen) {
        const errorLog = {
            code: 'TASK_ERROR',
            service: targetService,
            method,
            error: lastErr.message,
            attempts: maxAttempts,
            stamp: new Date().toISOString()
        };
        await redisClient.rPush(`${config.redis.errorQueuePrefix}router`, JSON.stringify(errorLog));
    }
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
async function processTasks(tasks, username, isAdmin, SERVICES, keypair, redisClient, sourceService, CAPABILITY_MAP, traceCtx = null, constraints = null) {
    if (!tasks || tasks.length === 0) return;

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
        if (!redisClient || !redisClient.isOpen) return;
        try {
            await redisClient.rPush(`${config.redis.errorQueuePrefix}router`, JSON.stringify({
                code: 'TASK_BLOCKED',
                gate,
                service: targetService,   // keep `service` — TASK_VALIDATION_ERROR consumers read it
                sourceService,
                targetService,
                method,
                error,
                stamp: new Date().toISOString()
            }));
        } catch (e) {
            // Never let bookkeeping break dispatch; the console.warn above already fired.
            console.warn('[Tasks] Could not persist TASK_BLOCKED to the error queue:', e.message);
        }
    }

    async function dispatchOne(task) {
        try {
            const { service: targetService, method, params } = task;

            // --- SECURITY: WHITELIST CHECK ---
            const whitelist = await getWhitelist(redisClient);
            const rule = whitelist[targetService];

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
            const targetSvcConfig = SERVICES[targetService];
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
            if (CAPABILITY_MAP && CAPABILITY_MAP[method]) {
                const methodSchema = CAPABILITY_MAP[method].params;
                const validationError = validator.validateParams(params, methodSchema);
                if (validationError) {
                    console.error(`[Security] BLOCKED task: Parameters for '${method}' failed schema validation:`, validationError.message);

                    if (redisClient && redisClient.isOpen) {
                        await redisClient.rPush(`${config.redis.errorQueuePrefix}router`, JSON.stringify({
                            code: 'TASK_VALIDATION_ERROR',
                            service: targetService,
                            method,
                            error: validationError.message,
                            stamp: new Date().toISOString()
                        }));
                    }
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

            const authPayload = {
                iss: 'router',
                iat: Date.now(),
                user: username,
                permit: effectiveIsAdmin ? 'admin' : 'user',
                context: 'task',
                ...(effectiveConstraints && typeof effectiveConstraints === 'object' && Object.keys(effectiveConstraints).length ? { constraints: effectiveConstraints } : {}),
                // Chain correlation: the async task belongs to the request's chain —
                // same trace, same depth (a _task is an RPC hop, not an event hop), plus optional fulfillment attribution.
                ...(Object.keys(taskMeta).length ? { meta: taskMeta } : {})
            };

            const payloadStr = JSON.stringify(authPayload);
            const payloadBytes = new TextEncoder().encode(payloadStr);
            const signature = tweetnacl.sign.detached(payloadBytes, keypair.secretKey);

            const headers = {
                'Content-Type': 'application/json',
                'X-Router-Token': bs58.encode(Buffer.from(payloadStr)),
                'X-Router-Signature': bs58.encode(signature)
            };

            const rpcBody = {
                jsonrpc: '2.0',
                method: method,
                params: params,
                id: `task-${Date.now()}`
            };

            await postWithRetry(targetSvcConfig.url, rpcBody, headers, redisClient, targetService, method);

        } catch (e) {
            console.error(`[Tasks] Internal dispatcher error:`, e.message);
        }
    }

    await Promise.all(tasks.map(dispatchOne));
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
