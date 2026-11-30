/**
 * Zero-dependency 5-field calendar cron, IANA timezone, active_window, and misfire resolver
 * for `@solo/nexus` (`api/core/nexus/logic/cron.js`).
 */
const jsonrpc = require('../handlers/jsonrpc');

const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const VALID_MISFIRE_POLICIES = new Set(['fire_once_within_window', 'skip_to_next']);
const DEFAULT_MISFIRE_THRESHOLD_MS = 15 * 60 * 1000; // 15 minutes
const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const MAX_DAYS_IN_MONTH = { 1: 31, 2: 29, 3: 31, 4: 30, 5: 31, 6: 30, 7: 31, 8: 31, 9: 30, 10: 31, 11: 30, 12: 31 };

const formatterCache = new Map();

function getFormatter(tz) {
    let fmt = formatterCache.get(tz);
    if (!fmt) {
        try {
            fmt = new Intl.DateTimeFormat('en-US', {
                timeZone: tz,
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
                hour: 'numeric',
                minute: 'numeric',
                weekday: 'short',
                hourCycle: 'h23',
            });
        } catch (_) {
            throw jsonrpc.INVALID_PARAMS(`Invalid IANA timezone: '${String(tz)}'`);
        }
        if (formatterCache.size > 128) formatterCache.clear();
        formatterCache.set(tz, fmt);
    }
    return fmt;
}

function validateTimezone(tz) {
    if (!tz || typeof tz !== 'string' || tz.length > 64) {
        throw jsonrpc.INVALID_PARAMS('timezone must be a valid IANA timezone string');
    }
    getFormatter(tz);
    return tz;
}

function getPartsInTz(tsMs, tz = DEFAULT_TIMEZONE) {
    const fmt = getFormatter(tz);
    const parts = fmt.formatToParts(new Date(tsMs));
    let year = 0, month = 0, day = 0, hour = 0, minute = 0, weekday = 0;
    for (const p of parts) {
        if (p.type === 'year') year = parseInt(p.value, 10);
        else if (p.type === 'month') month = parseInt(p.value, 10);
        else if (p.type === 'day') day = parseInt(p.value, 10);
        else if (p.type === 'hour') hour = parseInt(p.value, 10) % 24;
        else if (p.type === 'minute') minute = parseInt(p.value, 10);
        else if (p.type === 'weekday') weekday = WEEKDAY_MAP[p.value] ?? 0;
    }
    return { year, month, day, hour, minute, weekday };
}

function parseField(spec, min, max, isDow = false) {
    if (spec === '*') {
        const set = new Set();
        for (let v = min; v <= (isDow ? 6 : max); v++) set.add(v);
        return { set, sorted: [...set].sort((a, b) => a - b), isStar: true };
    }
    const set = new Set();
    const tokens = spec.split(',');
    if (tokens.length > 64) throw jsonrpc.INVALID_PARAMS('cron field has too many list items');

    for (const rawTok of tokens) {
        const tok = rawTok.trim();
        if (!tok) throw jsonrpc.INVALID_PARAMS(`Invalid empty token in cron field '${spec}'`);
        const slashParts = tok.split('/');
        if (slashParts.length > 2) throw jsonrpc.INVALID_PARAMS(`Invalid step syntax in cron field '${spec}'`);
        const rangePart = slashParts[0];
        const step = slashParts.length === 2 ? Number(slashParts[1]) : 1;
        const maxStep = isDow ? 6 : max;
        if (!Number.isInteger(step) || step <= 0 || step > maxStep) {
            throw jsonrpc.INVALID_PARAMS(`Invalid step '${slashParts[1]}' in cron field '${spec}'`);
        }

        let start, end;
        if (rangePart === '*') {
            start = min;
            end = max;
        } else if (rangePart.includes('-')) {
            const [aStr, bStr, extra] = rangePart.split('-');
            if (extra !== undefined || !/^\d+$/.test(aStr) || !/^\d+$/.test(bStr)) {
                throw jsonrpc.INVALID_PARAMS(`Invalid range '${rangePart}' in cron field '${spec}'`);
            }
            start = parseInt(aStr, 10);
            end = parseInt(bStr, 10);
            if (start < min || end > max || start > end) {
                throw jsonrpc.INVALID_PARAMS(`Out-of-bounds range '${rangePart}' in cron field '${spec}'`);
            }
        } else {
            if (!/^\d+$/.test(rangePart)) {
                throw jsonrpc.INVALID_PARAMS(`Invalid value '${rangePart}' in cron field '${spec}'`);
            }
            const val = parseInt(rangePart, 10);
            if (val < min || val > max) {
                throw jsonrpc.INVALID_PARAMS(`Value ${val} out of bounds [${min}-${max}] in cron field '${spec}'`);
            }
            if (slashParts.length === 2) {
                start = val;
                end = max;
            } else {
                set.add(isDow && val === 7 ? 0 : val);
                continue;
            }
        }

        for (let v = start; v <= end; v += step) {
            set.add(isDow && v === 7 ? 0 : v);
        }
    }

    if (set.size === 0) throw jsonrpc.INVALID_PARAMS(`Empty value set in cron field '${spec}'`);
    return { set, sorted: [...set].sort((a, b) => a - b), isStar: false };
}

function parseCron(expr) {
    if (!expr || typeof expr !== 'string' || expr.length > 128) {
        throw jsonrpc.INVALID_PARAMS('cron must be a non-empty 5-field string (max 128 chars)');
    }
    const fields = expr.trim().split(/\s+/);
    if (fields.length !== 5) {
        throw jsonrpc.INVALID_PARAMS(`cron must have exactly 5 fields (minute hour dom month dow), got ${fields.length}`);
    }
    const minutes = parseField(fields[0], 0, 59, false);
    const hours   = parseField(fields[1], 0, 23, false);
    const doms    = parseField(fields[2], 1, 31, false);
    const months  = parseField(fields[3], 1, 12, false);
    const dows    = parseField(fields[4], 0, 7, true);

    // Reject impossible calendar combinations in O(1) (e.g. "0 0 31 2 *" or "0 0 31 4 *")
    // when day-of-week is '*' (or when neither dom nor dow can match if dom is impossible).
    if (!doms.isStar && dows.isStar) {
        let reachable = false;
        for (const m of months.sorted) {
            const maxDay = MAX_DAYS_IN_MONTH[m] || 31;
            if (doms.sorted.some((d) => d <= maxDay)) {
                reachable = true;
                break;
            }
        }
        if (!reachable) {
            throw jsonrpc.INVALID_PARAMS(`Impossible day-of-month/month combination in cron '${expr}'`);
        }
    }

    return { minutes, hours, doms, months, dows };
}

/**
 * Compute the earliest timestamp strictly after `afterMs` matching `expr` in `timezone`.
 */
function nextCronTimestamp(expr, timezone = DEFAULT_TIMEZONE, afterMs = Date.now(), budget = null) {
    const tz = validateTimezone(timezone || DEFAULT_TIMEZONE);
    const parsed = parseCron(expr);
    let t = (Math.floor(afterMs / 60000) + 1) * 60000;
    const stepBudget = budget && typeof budget.remaining === 'number' ? budget : { remaining: 15000 };

    while (stepBudget.remaining > 0) {
        stepBudget.remaining -= 1;
        const p = getPartsInTz(t, tz);

        if (!parsed.months.set.has(p.month)) {
            // Safe DST-aware jump toward end of current local day, then 1h step across midnight
            t += p.hour < 22 ? (22 - p.hour) * 3600000 - p.minute * 60000 : (60 - p.minute) * 60000;
            continue;
        }

        const domMatch = parsed.doms.set.has(p.day);
        const dowMatch = parsed.dows.set.has(p.weekday);
        const dayOk = (parsed.doms.isStar && parsed.dows.isStar)
            ? true
            : parsed.doms.isStar
                ? dowMatch
                : parsed.dows.isStar
                    ? domMatch
                    : (domMatch || dowMatch);

        if (!dayOk) {
            t += p.hour < 22 ? (22 - p.hour) * 3600000 - p.minute * 60000 : (60 - p.minute) * 60000;
            continue;
        }

        if (!parsed.hours.set.has(p.hour)) {
            t += (60 - p.minute) * 60000;
            continue;
        }

        if (!parsed.minutes.set.has(p.minute)) {
            const nextMin = parsed.minutes.sorted.find((m) => m > p.minute);
            t += nextMin !== undefined ? (nextMin - p.minute) * 60000 : (60 - p.minute) * 60000;
            continue;
        }

        return t;
    }

    throw jsonrpc.INVALID_PARAMS(`Unable to resolve next occurrence within search horizon for cron '${expr}'`);
}

function parseHhMm(str, label) {
    if (typeof str !== 'string' || !HHMM_RE.test(str)) {
        throw jsonrpc.INVALID_PARAMS(`${label} must match HH:mm (00:00-23:59)`);
    }
    const [h, m] = str.split(':').map((n) => parseInt(n, 10));
    return h * 60 + m;
}

function validateActiveWindow(win, fallbackTz = DEFAULT_TIMEZONE) {
    if (!win || typeof win !== 'object' || Array.isArray(win)) {
        throw jsonrpc.INVALID_PARAMS('active_window must be an object { start: "HH:mm", end: "HH:mm", timezone? }');
    }
    const startMin = parseHhMm(win.start, 'active_window.start');
    const endMin = parseHhMm(win.end, 'active_window.end');
    if (startMin === endMin) {
        throw jsonrpc.INVALID_PARAMS('active_window.start and active_window.end cannot be identical');
    }
    const tz = validateTimezone(win.timezone || fallbackTz || DEFAULT_TIMEZONE);
    return { start: win.start, end: win.end, timezone: tz, startMin, endMin };
}

function isWithinActiveWindow(tsMs, win, fallbackTz = DEFAULT_TIMEZONE) {
    if (!win) return true;
    const { timezone, startMin, endMin } = validateActiveWindow(win, fallbackTz);
    const p = getPartsInTz(tsMs, timezone);
    const cur = p.hour * 60 + p.minute;
    if (startMin < endMin) {
        return cur >= startMin && cur <= endMin;
    }
    // Overnight window (e.g. 22:00 - 06:00)
    return cur >= startMin || cur <= endMin;
}

function nextActiveWindowStart(afterMs, win, fallbackTz = DEFAULT_TIMEZONE) {
    const { timezone, startMin } = validateActiveWindow(win, fallbackTz);
    // Step safely to the earliest minute strictly > afterMs that lands inside active_window
    // (survives DST spring-forward gaps where exact startH:startM is skipped).
    let t = (Math.floor(afterMs / 60000) + 1) * 60000;
    for (let guard = 0; guard < 2000; guard++) {
        if (isWithinActiveWindow(t, win, timezone)) {
            return t;
        }
        const p = getPartsInTz(t, timezone);
        const cur = p.hour * 60 + p.minute;
        const deltaMin = startMin > cur ? (startMin - cur) : (1440 - cur + startMin);
        t += Math.max(1, Math.min(deltaMin, 60)) * 60000;
    }
    throw jsonrpc.INVALID_PARAMS('Unable to resolve next active_window start');
}

function validateMisfirePolicy(policy) {
    if (policy === undefined || policy === null) return 'fire_once_within_window';
    if (typeof policy !== 'string' || !VALID_MISFIRE_POLICIES.has(policy)) {
        throw jsonrpc.INVALID_PARAMS(`misfire_policy must be one of: ${[...VALID_MISFIRE_POLICIES].join(', ')}`);
    }
    return policy;
}

/**
 * Compute next strictly-future (> baseNow) fire_at for either a `cron` schedule or a `recurrence_ms` schedule,
 * honoring optional `active_window` without cumulative time-of-day drift or catch-up storms.
 */
function computeNextFutureFireAt(def, baseNow) {
    const tz = def.timezone || DEFAULT_TIMEZONE;
    if (def.cron) {
        const sharedBudget = { remaining: 15000 };
        let candidate = nextCronTimestamp(def.cron, tz, baseNow, sharedBudget);
        if (def.active_window) {
            let guard = 0;
            while (!isWithinActiveWindow(candidate, def.active_window, tz)) {
                guard += 1;
                if (guard > 32) {
                    throw jsonrpc.INVALID_PARAMS(
                        `cron '${def.cron}' (${tz}) never falls inside active_window (${def.active_window.start}-${def.active_window.end})`
                    );
                }
                candidate = nextCronTimestamp(def.cron, tz, candidate, sharedBudget);
            }
        }
        return candidate;
    }

    if (typeof def.recurrence_ms === 'number' && def.recurrence_ms > 0) {
        const step = def.recurrence_ms;
        const anchor = typeof def.fire_at === 'number' ? def.fire_at : baseNow;
        let candidate = anchor > baseNow
            ? anchor
            : anchor + (Math.floor((baseNow - anchor) / step) + 1) * step;
        if (def.active_window && !isWithinActiveWindow(candidate, def.active_window, tz)) {
            candidate = nextActiveWindowStart(candidate, def.active_window, tz);
        }
        return candidate;
    }

    return null;
}

module.exports = {
    DEFAULT_TIMEZONE,
    DEFAULT_MISFIRE_THRESHOLD_MS,
    validateTimezone,
    parseCron,
    nextCronTimestamp,
    validateActiveWindow,
    isWithinActiveWindow,
    nextActiveWindowStart,
    validateMisfirePolicy,
    computeNextFutureFireAt,
};
