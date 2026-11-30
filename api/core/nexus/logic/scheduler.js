/**
 * Nexus time-driven scheduler (event.md §6.2, decision D6).
 *
 * Supports both fixed-step `recurrence_ms` and 5-field calendar `cron` + IANA `timezone`,
 * plus `active_window` blackout guards and `misfire_policy` ('fire_once_within_window' | 'skip_to_next').
 */
const crypto = require('crypto');
const { createLogger } = require('../../../library/logger');
const clock = require('../../../library/clock');
const cronLib = require('./cron');

// toFix §6.2② — stable event_id for emitted slot events. Must satisfy the
// Router's EVENT_ID_RE (/^[A-Za-z0-9_-]{8,64}$/): squash other chars, clamp, pad.
function stableEventId(s) {
    const cleaned = String(s).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
    return cleaned.length >= 8 ? cleaned : (cleaned + '--------').slice(0, 8);
}

module.exports = (redis, { config, relay, control = null }) => {
    const logger = createLogger('nexus-scheduler');
    const C = config.scheduler;
    const R = config.redis;

    let stopRequested = false;

    // ── Action execution ───────────────────────────────────────────────────────

    async function executeAction(def, firedAt) {
        const { action, schedule_id } = def;
        const triggerId = `${schedule_id}:${firedAt}`;

        if (action.kind === 'run_command') {
            const cmd = JSON.stringify({
                runId:         'run_' + crypto.randomBytes(6).toString('hex'),
                workflowId:    action.workflow_id,
                input:         action.input || {},
                triggerSource: `cron:${schedule_id}`,
                triggerId,
                enqueuedAt:    clock.now(),
                attempts:      0,
            });
            await redis.lPush(R.orchRunQueuePending, cmd);
            logger.info('scheduler.run_command', { schedule_id, workflowId: action.workflow_id, triggerId });

        } else if (action.kind === 'emit_event') {
            await relay.call('event.emit', {
                stream:   action.stream,
                type:     action.type,
                actor:    `cron:${schedule_id}`,
                event_id: stableEventId(`sch-${schedule_id}-${firedAt}`),
                payload:  action.payload || {},
            });
            logger.info('scheduler.emit_event', { schedule_id, stream: action.stream, triggerId });
        } else if (action.kind === 'call_method') {
            const baseParams = (action.params && typeof action.params === 'object') ? action.params : {};
            const rpcParams = {
                ...baseParams,
                idempotency_key: baseParams.idempotency_key || triggerId,
            };
            await relay.call(action.method, rpcParams);
            logger.info('scheduler.call_method', { schedule_id, method: action.method, triggerId });
        } else {
            logger.warn('scheduler.unknown_action_kind', { schedule_id, kind: action.kind });
        }
    }

    // ── One tick ───────────────────────────────────────────────────────────────

    async function tick(now = clock.now()) {
        if (control && await control.isPaused()) return 0;
        let items;
        let usedDueRange = false;
        if (typeof redis.zRangeWithScores === 'function') {
            items = await redis.zRangeWithScores(R.scheduleZset, 0, now, {
                BY: 'SCORE',
                LIMIT: { offset: 0, count: 100 },
            });
            usedDueRange = true;
        } else {
            items = await redis.zPopMinCount(R.scheduleZset, 100);
        }
        if (!items || items.length === 0) return 0;

        const future = [];
        let fired = 0;

        for (const { value: scheduleId, score: firedAt } of items) {
            if (firedAt > now) {
                if (!usedDueRange) future.push({ score: firedAt, value: scheduleId });
                continue;
            }
            if (usedDueRange && typeof redis.zRem === 'function') {
                const claimed = await redis.zRem(R.scheduleZset, scheduleId);
                if (!claimed) continue;
            }

            try {
                const def = await redis.json.get(`${R.scheduleDefPrefix}${scheduleId}`);
                if (!def) {
                    logger.warn('scheduler.def.missing', { scheduleId });
                    continue;
                }
                if (!def.enabled) {
                    logger.debug('scheduler.skip.disabled', { scheduleId });
                    continue;
                }

                const isRecurring = Boolean(def.cron || (typeof def.recurrence_ms === 'number' && def.recurrence_ms > 0));
                const misfirePolicy = def.misfire_policy || 'fire_once_within_window';
                const misfireThreshold = typeof def.misfire_threshold_ms === 'number' && def.misfire_threshold_ms > 0
                    ? def.misfire_threshold_ms
                    : cronLib.DEFAULT_MISFIRE_THRESHOLD_MS;

                // 1) Misfire skip check ('skip_to_next')
                if (misfirePolicy === 'skip_to_next' && (now - firedAt) > misfireThreshold) {
                    if (isRecurring) {
                        const nextFireAt = cronLib.computeNextFutureFireAt({ ...def, fire_at: firedAt }, now);
                        def.fire_at = nextFireAt;
                        await redis.json.set(`${R.scheduleDefPrefix}${scheduleId}`, '$', def);
                        await redis.zAdd(R.scheduleZset, { score: nextFireAt, value: scheduleId });
                        logger.info('scheduler.skipped_misfire', { scheduleId, missedFireAt: firedAt, nextFireAt });
                    } else {
                        logger.info('scheduler.skipped_misfire.oneshot', { scheduleId, missedFireAt: firedAt });
                    }
                    continue;
                }

                // 2) Active window blackout guard ('active_window')
                if (def.active_window && !cronLib.isWithinActiveWindow(now, def.active_window, def.timezone)) {
                    const nextFireAt = isRecurring
                        ? cronLib.computeNextFutureFireAt({ ...def, fire_at: firedAt }, now)
                        : cronLib.nextActiveWindowStart(now, def.active_window, def.timezone);
                    def.fire_at = nextFireAt;
                    await redis.json.set(`${R.scheduleDefPrefix}${scheduleId}`, '$', def);
                    await redis.zAdd(R.scheduleZset, { score: nextFireAt, value: scheduleId });
                    logger.info('scheduler.deferred_outside_window', { scheduleId, deferredFrom: now, nextFireAt });
                    continue;
                }

                // 3) Execute at most ONCE for this due slot / outage recovery
                let actionError = null;
                try {
                    await executeAction(def, firedAt);
                    fired++;
                } catch (err) {
                    actionError = err;
                    logger.error('scheduler.action.failed', { scheduleId, kind: def.action && def.action.kind, error: err.message });
                }

                def.last_fired_at = now;

                if (isRecurring) {
                    // Always advance strictly past `now` (prevents multi-slot catch-up storms and eliminates cron drift)
                    const nextFireAt = cronLib.computeNextFutureFireAt({ ...def, fire_at: firedAt }, now);
                    def.fire_at = nextFireAt;
                    await redis.json.set(`${R.scheduleDefPrefix}${scheduleId}`, '$', def);
                    await redis.zAdd(R.scheduleZset, { score: nextFireAt, value: scheduleId });
                    logger.info('scheduler.rescheduled', { scheduleId, nextFireAt, afterError: !!actionError });
                } else {
                    await redis.json.set(`${R.scheduleDefPrefix}${scheduleId}`, '$', def);
                    logger.info('scheduler.fired.oneshot', { scheduleId, firedAt, afterError: !!actionError });
                }
            } catch (err) {
                logger.error(`scheduler.entry.failed ${scheduleId}:`, err.message);
            }
        }

        for (const item of future) {
            await redis.zAdd(R.scheduleZset, item);
        }

        return fired;
    }

    // ── Start / Stop ───────────────────────────────────────────────────────────

    async function start() {
        logger.info('Scheduler started', { tickMs: C.tickMs });

        const loop = async () => {
            while (!stopRequested) {
                try {
                    await tick();
                } catch (err) {
                    logger.error('scheduler.loop.error:', err.message);
                }
                await new Promise(r => setTimeout(r, C.tickMs));
            }
            logger.info('Scheduler stopped');
        };

        loop().catch(err => logger.error('scheduler.loop.crashed:', err.message));
    }

    function stop() {
        stopRequested = true;
    }

    return { start, stop, tick };
};
