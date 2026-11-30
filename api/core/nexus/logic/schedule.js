/**
 * Schedule CRUD — event.md §6.2 / §11.2 (nexus management area).
 *
 * A schedule entry defines WHEN and WHAT to fire:
 *   - fire_at:        absolute timestamp (ms) for the next trigger (auto-computed when `cron` is given)
 *   - cron:           optional 5-field calendar cron expression (e.g. '0 10 * * *')
 *   - timezone:       optional IANA timezone (default 'Asia/Shanghai' when cron/active_window used)
 *   - recurrence_ms:  optional repeat interval in ms (null = one-shot when cron is also absent)
 *   - misfire_policy: 'fire_once_within_window' (default) | 'skip_to_next'
 *   - active_window:  optional { start: 'HH:mm', end: 'HH:mm', timezone? }
 *   - action.kind:    'run_command' | 'emit_event' | 'call_method'
 *
 * Storage:
 *   NEXUS:SCHEDULE              zset   score=fire_at, member=schedule_id
 *   NEXUS:SCHEDULE:DEF:{id}     JSON   full definition
 */
const jsonrpc = require('../handlers/jsonrpc');
const clock = require('../../../library/clock');
const cronLib = require('./cron');

const VALID_KINDS = ['run_command', 'emit_event', 'call_method'];
const RPC_METHOD_RE = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){1,3}$/;
const FORBIDDEN_SCHEDULE_METHOD_RE = /^(?:setting|administrator|admin|nexus|orchestrator)\.|^user\.(?:permit|bot|role|password|token|passport|account)\.|^user\.account\.(?:destroy|remove)|\.token\.(?:set|clear|issue)$/;
const MIN_RECURRENCE_MS = 1000;
const MAX_RECURRENCE_MS = 366 * 86400 * 1000;
const MUTABLE_UPDATE_FIELDS = new Set(['fire_at', 'recurrence_ms', 'cron', 'timezone', 'misfire_policy', 'active_window', 'action', 'enabled']);

function validateRecurrenceMs(val) {
    if (val === undefined || val === null) return null;
    if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val < MIN_RECURRENCE_MS || val > MAX_RECURRENCE_MS) {
        throw jsonrpc.INVALID_PARAMS(`recurrence_ms must be null or an integer between ${MIN_RECURRENCE_MS} and ${MAX_RECURRENCE_MS}`);
    }
    return val;
}

function validateAction(action) {
    if (!action || typeof action !== 'object') throw jsonrpc.INVALID_PARAMS('action must be an object');
    if (!VALID_KINDS.includes(action.kind)) throw jsonrpc.INVALID_PARAMS(`action.kind must be one of: ${VALID_KINDS.join(', ')}`);
    if (action.kind === 'run_command' && !action.workflow_id)
        throw jsonrpc.INVALID_PARAMS('action.workflow_id required for run_command');
    if (action.kind === 'emit_event' && (!action.stream || !action.type))
        throw jsonrpc.INVALID_PARAMS('action.stream + action.type required for emit_event');
    if (action.kind === 'call_method') {
        if (!action.method || typeof action.method !== 'string' || !RPC_METHOD_RE.test(action.method)) {
            throw jsonrpc.INVALID_PARAMS('action.method must be a valid 2-4 segment lowercase dot-separated RPC method name');
        }
        if (FORBIDDEN_SCHEDULE_METHOD_RE.test(action.method)) {
            throw jsonrpc.FORBIDDEN(`action.method '${action.method}' is forbidden in scheduled actions`);
        }
        if (action.params !== undefined && (action.params === null || typeof action.params !== 'object' || Array.isArray(action.params))) {
            throw jsonrpc.INVALID_PARAMS('action.params must be a plain object when provided');
        }
    }
}

function assertBotScheduleScope(callerCtx, scheduleId, existingOwner, action) {
    if (!callerCtx || callerCtx.isAdmin) return;
    const u = callerCtx.user;
    if (!u || typeof u !== 'string' || !u.startsWith('system.') || callerCtx.owner) {
        throw jsonrpc.UNAUTHORIZED();
    }
    const svc = u.slice('system.'.length);
    if (scheduleId && !(scheduleId.startsWith(`${svc}:`) || scheduleId.startsWith(`${svc}.`) || scheduleId.startsWith(`${svc}-`))) {
        throw jsonrpc.FORBIDDEN(`Service bot '${u}' must prefix schedule_id with '${svc}:' / '${svc}.' / '${svc}-'`);
    }
    if (existingOwner !== undefined && existingOwner !== u) {
        throw jsonrpc.FORBIDDEN(`Service bot '${u}' can only access or mutate its own schedules`);
    }
    if (action) {
        if (action.kind !== 'call_method') {
            throw jsonrpc.FORBIDDEN(`Service bot '${u}' can only schedule call_method actions`);
        }
        if (typeof action.method !== 'string' || !action.method.startsWith(`${svc}.`)) {
            throw jsonrpc.FORBIDDEN(`Service bot '${u}' can only schedule call_method within '${svc}.*'`);
        }
    }
}

function normalizeCalendarConfig({ cron, timezone, misfire_policy, active_window }) {
    let normCron = null;
    if (cron !== undefined && cron !== null && cron !== '') {
        cronLib.parseCron(cron);
        normCron = cron.trim();
    }
    let normTz = null;
    if (timezone !== undefined && timezone !== null && timezone !== '') {
        normTz = cronLib.validateTimezone(timezone);
    } else if (normCron) {
        normTz = cronLib.DEFAULT_TIMEZONE;
    }

    const normMisfire = cronLib.validateMisfirePolicy(misfire_policy);

    let normWindow = null;
    if (active_window !== undefined && active_window !== null) {
        const w = cronLib.validateActiveWindow(active_window, normTz || cronLib.DEFAULT_TIMEZONE);
        normWindow = { start: w.start, end: w.end, timezone: w.timezone };
    }

    return { cron: normCron, timezone: normTz, misfire_policy: normMisfire, active_window: normWindow };
}

module.exports = (redis, { config }) => {
    const R = config.redis;
    const scheduleIdsSet = R.scheduleIdsSet || `${R.scheduleZset}:IDS`;

    function defKey(id) { return `${R.scheduleDefPrefix}${id}`; }

    async function create({
        schedule_id,
        fire_at,
        recurrence_ms = null,
        cron = null,
        timezone = null,
        misfire_policy,
        active_window = null,
        action,
        enabled = true,
        owner = null,
    } = {}, callerCtx = null) {
        if (!schedule_id || typeof schedule_id !== 'string')
            throw jsonrpc.MISSING_PARAM('schedule_id');
        if (!/^[\w.:\-]{1,128}$/.test(schedule_id))
            throw jsonrpc.INVALID_PARAMS('schedule_id must be 1-128 chars of [A-Za-z0-9_.:-]');

        const cal = normalizeCalendarConfig({ cron, timezone, misfire_policy, active_window });
        const hasExplicitFireAt = typeof fire_at === 'number' && Number.isFinite(fire_at) && fire_at > 0;
        if (!hasExplicitFireAt && !cal.cron) {
            throw jsonrpc.INVALID_PARAMS('fire_at must be a ms timestamp (or provide a 5-field cron expression)');
        }
        if (fire_at !== undefined && fire_at !== null && !hasExplicitFireAt) {
            throw jsonrpc.INVALID_PARAMS('fire_at must be a positive ms timestamp');
        }

        if (enabled !== undefined && typeof enabled !== 'boolean') {
            throw jsonrpc.INVALID_PARAMS('enabled must be a boolean');
        }
        const normRecurrence = validateRecurrenceMs(recurrence_ms);

        validateAction(action);
        const effectiveOwner = (callerCtx && !callerCtx.isAdmin && callerCtx.user) ? callerCtx.user : (owner || null);
        assertBotScheduleScope(callerCtx, schedule_id, effectiveOwner, action);

        const existing = await redis.json.get(defKey(schedule_id));
        if (existing) throw jsonrpc.INVALID_PARAMS(`Schedule '${schedule_id}' already exists`);

        const now = clock.now();

        // Validate cron <-> active_window compatibility & resolve initial fire_at when omitted
        const candidateDef = {
            cron: cal.cron,
            timezone: cal.timezone,
            active_window: cal.active_window,
            recurrence_ms: normRecurrence,
            fire_at: hasExplicitFireAt ? fire_at : null,
        };
        const computedFirstFireAt = cal.cron ? cronLib.computeNextFutureFireAt(candidateDef, now) : null;
        const effectiveFireAt = hasExplicitFireAt ? fire_at : computedFirstFireAt;

        const def = {
            schedule_id,
            fire_at: effectiveFireAt,
            recurrence_ms: normRecurrence,
            ...(cal.cron ? { cron: cal.cron } : {}),
            ...(cal.timezone ? { timezone: cal.timezone } : {}),
            ...(misfire_policy !== undefined || cal.cron || cal.active_window ? { misfire_policy: cal.misfire_policy } : {}),
            ...(cal.active_window ? { active_window: cal.active_window } : {}),
            action,
            enabled: enabled !== false,
            owner: effectiveOwner,
            created_at: now,
            last_fired_at: null,
        };

        await redis.json.set(defKey(schedule_id), '$', def);
        await redis.zAdd(R.scheduleZset, { score: effectiveFireAt, value: schedule_id });
        if (typeof redis.sAdd === 'function') {
            await redis.sAdd(scheduleIdsSet, schedule_id);
        }
        return def;
    }

    async function get(id, callerCtx = null) {
        if (!id) throw jsonrpc.MISSING_PARAM('schedule_id');
        const def = await redis.json.get(defKey(id));
        if (!def) throw jsonrpc.NOT_FOUND('Schedule');
        assertBotScheduleScope(callerCtx, id, def.owner, def.action);
        return def;
    }

    async function list(callerCtx = null) {
        const zIds = await redis.zRange(R.scheduleZset, 0, -1); // SAFE: small (schedule definitions, not executions)
        const sIds = typeof redis.sMembers === 'function' ? await redis.sMembers(scheduleIdsSet) : [];
        const ids = Array.from(new Set([...(zIds || []), ...(sIds || [])]));
        if (!ids.length) return [];
        const raws = await redis.json.mGet(ids.map(defKey), '$');
        const items = raws.map((r) => (r ? r[0] : null)).filter(Boolean);
        items.sort((a, b) => (a.fire_at || 0) - (b.fire_at || 0));
        if (callerCtx && !callerCtx.isAdmin) {
            return items.filter((d) => d && d.owner === callerCtx.user);
        }
        return items;
    }

    async function update(id, changes = {}, callerCtx = null) {
        if (!id) throw jsonrpc.MISSING_PARAM('schedule_id');
        if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
            throw jsonrpc.INVALID_PARAMS('changes must be an object');
        }
        const existing = await redis.json.get(defKey(id));
        if (!existing) throw jsonrpc.NOT_FOUND('Schedule');
        assertBotScheduleScope(callerCtx, id, existing.owner, changes.action !== undefined ? changes.action : existing.action);

        if (changes.action !== undefined) validateAction(changes.action);
        if (changes.recurrence_ms !== undefined) validateRecurrenceMs(changes.recurrence_ms);
        if (changes.fire_at !== undefined && (typeof changes.fire_at !== 'number' || !Number.isFinite(changes.fire_at) || changes.fire_at <= 0))
            throw jsonrpc.INVALID_PARAMS('fire_at must be a positive ms timestamp');
        if (changes.enabled !== undefined && typeof changes.enabled !== 'boolean') {
            throw jsonrpc.INVALID_PARAMS('enabled must be a boolean');
        }

        const safeChanges = {};
        for (const k of Object.keys(changes)) {
            if (MUTABLE_UPDATE_FIELDS.has(k)) {
                safeChanges[k] = changes[k];
            }
        }

        const mergedCron = safeChanges.cron !== undefined ? safeChanges.cron : existing.cron;
        const mergedTz = safeChanges.timezone !== undefined ? safeChanges.timezone : existing.timezone;
        const mergedMisfire = safeChanges.misfire_policy !== undefined ? safeChanges.misfire_policy : existing.misfire_policy;
        const mergedWindow = safeChanges.active_window !== undefined ? safeChanges.active_window : existing.active_window;

        const cal = normalizeCalendarConfig({
            cron: mergedCron,
            timezone: mergedTz,
            misfire_policy: mergedMisfire,
            active_window: mergedWindow,
        });

        const updated = {
            ...existing,
            ...safeChanges,
            schedule_id: id,
            created_at: existing.created_at,
            owner: existing.owner,
        };

        if (cal.cron) updated.cron = cal.cron; else delete updated.cron;
        if (cal.timezone) updated.timezone = cal.timezone; else delete updated.timezone;
        if (cal.active_window) updated.active_window = cal.active_window; else delete updated.active_window;
        if (mergedMisfire !== undefined || cal.cron || cal.active_window) {
            updated.misfire_policy = cal.misfire_policy;
        }

        const now = clock.now();
        const calendarChanged = safeChanges.cron !== undefined || safeChanges.timezone !== undefined || safeChanges.active_window !== undefined;
        const reEnabledRecurring = existing.enabled === false
            && updated.enabled === true
            && Boolean(updated.cron || (typeof updated.recurrence_ms === 'number' && updated.recurrence_ms > 0))
            && (typeof existing.fire_at !== 'number' || existing.fire_at <= now);

        let newFireAt = safeChanges.fire_at !== undefined ? safeChanges.fire_at : existing.fire_at;
        if (safeChanges.fire_at === undefined && calendarChanged && updated.cron) {
            newFireAt = cronLib.computeNextFutureFireAt(updated, now);
        } else if (safeChanges.fire_at === undefined && reEnabledRecurring) {
            newFireAt = cronLib.computeNextFutureFireAt(updated, now);
        } else if (updated.cron && updated.active_window) {
            // Ensure updated cron + window pair has at least one reachable slot
            cronLib.computeNextFutureFireAt(updated, now);
        }
        updated.fire_at = newFireAt;

        await redis.json.set(defKey(id), '$', updated);
        await redis.zAdd(R.scheduleZset, { score: newFireAt, value: id });
        if (typeof redis.sAdd === 'function') {
            await redis.sAdd(scheduleIdsSet, id);
        }

        return updated;
    }

    async function del(id, callerCtx = null) {
        if (!id) throw jsonrpc.MISSING_PARAM('schedule_id');
        const existing = await redis.json.get(defKey(id));
        if (!existing) throw jsonrpc.NOT_FOUND('Schedule');
        assertBotScheduleScope(callerCtx, id, existing.owner, existing.action);
        await redis.zRem(R.scheduleZset, id);
        if (typeof redis.sRem === 'function') {
            await redis.sRem(scheduleIdsSet, id);
        }
        await redis.json.del(defKey(id));
        return { ok: true };
    }

    return { create, get, list, update, delete: del };
};
