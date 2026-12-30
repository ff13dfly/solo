const crypto = require('crypto');
const { URL } = require('url');
const jsonrpc = require('../handlers/jsonrpc');
const { redactUrl, isSensitiveQueryParam } = require('../../../library/logger');

const SECRET_MASK = '********';
const ALLOWED_WEBHOOK_TARGETS = new Set(['webhook', 'solo', 'dingtalk', 'wecom', 'feishu']);
const DINGTALK_HOST = 'oapi.dingtalk.com';
const DINGTALK_PATH = '/robot/send';
const WECOM_HOST = 'qyapi.weixin.qq.com';
const WECOM_PATH = '/cgi-bin/webhook/send';
const FEISHU_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
const FEISHU_PATH_RE = /^\/open-apis\/bot\/v2\/hook\/([A-Za-z0-9_-]{8,128})$/;
const FEISHU_MASKED_PATH_RE = /\/open-apis\/bot\/v2\/hook\/[^/?#]*\*\*\*[^/?#]*/i;
const IPV4_LOOPBACK_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const URL_FORBIDDEN_CHARS_RE = /[\r\n\t\x00-\x1f\x7f]/;

function normalizeLoopbackHostname(hostname) {
    let h = String(hostname || '').trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    if (!h) return '';
    const mappedHex = h.match(/^(?:::ffff:|(?:0+:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16);
        const lo = parseInt(mappedHex[2], 16);
        h = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    } else {
        const mappedDot = h.match(/^(?:::ffff:|(?:0+:){5}ffff:)(\d+\.\d+\.\d+\.\d+)$/);
        if (mappedDot) h = mappedDot[1];
    }
    return h;
}

function isLoopbackHost(hostname) {
    const h = normalizeLoopbackHostname(hostname);
    return h === 'localhost' || h === '::1' || /^(?:0+:){7}0*1$/.test(h) || IPV4_LOOPBACK_RE.test(h);
}

function urlFingerprint(rawUrl) {
    return crypto.createHash('sha256').update(String(rawUrl || '')).digest('hex').slice(0, 12);
}

function hasMaskedCredentialInUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.username.includes('***') || parsed.password.includes('***')) return true;
        let decodedPath = parsed.pathname;
        try { decodedPath = decodeURIComponent(parsed.pathname); } catch (_) { /* keep raw */ }
        if (FEISHU_MASKED_PATH_RE.test(decodedPath.replace(/\/+/g, '/'))) return true;
        for (const [k, v] of parsed.searchParams.entries()) {
            if (isSensitiveQueryParam(k) && v.includes('***')) {
                return true;
            }
        }
    } catch (_) { /* validated elsewhere */ }
    return false;
}

function redactParamsForDisplay(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return params;
    const out = { ...params };
    let hasRedacted = false;
    if (typeof out.url === 'string') {
        const redacted = redactUrl(out.url);
        if (redacted !== out.url) {
            out.urlFingerprint = urlFingerprint(out.url);
            hasRedacted = true;
        }
        out.url = redacted;
    }
    if (typeof out.secret === 'string' && out.secret.length > 0) {
        out.secret = SECRET_MASK;
        out.hasSecret = true;
        if (!hasRedacted && typeof params.url === 'string') {
            out.urlFingerprint = urlFingerprint(params.url);
        }
    }
    return out;
}

function redactRuleForDisplay(rule) {
    if (!rule || typeof rule !== 'object') return rule;
    if (!rule.params || typeof rule.params !== 'object') return rule;
    return { ...rule, params: redactParamsForDisplay(rule.params) };
}

function validateCommonBotFields(label, params) {
    if (params.secret !== undefined && typeof params.secret !== 'string') {
        throw jsonrpc.INVALID_PARAMS(`${label} webhook rule params.secret must be a string`);
    }
    for (const field of ['atMobiles', 'atUserIds']) {
        if (params[field] !== undefined) {
            if (!Array.isArray(params[field]) || params[field].some((v) => typeof v !== 'string')) {
                throw jsonrpc.INVALID_PARAMS(`${label} webhook rule params.${field} must be an array of strings`);
            }
        }
    }
    if (params.isAtAll !== undefined && typeof params.isAtAll !== 'boolean') {
        throw jsonrpc.INVALID_PARAMS(`${label} webhook rule params.isAtAll must be a boolean`);
    }
}

function validateDingtalkParams(params) {
    let parsed;
    try {
        parsed = new URL(params.url);
    } catch (_) {
        throw jsonrpc.INVALID_PARAMS('dingtalk webhook rule requires a valid URL');
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw jsonrpc.INVALID_PARAMS('dingtalk webhook rule URL must not include userinfo');
    }
    const allowLoopback = process.env.WEBHOOK_ALLOW_LOOPBACK === '1' && isLoopbackHost(parsed.hostname);
    if (!allowLoopback) {
        const rawHost = parsed.hostname.toLowerCase();
        if (parsed.protocol !== 'https:' || rawHost !== DINGTALK_HOST || parsed.port !== '' || parsed.pathname !== DINGTALK_PATH) {
            throw jsonrpc.INVALID_PARAMS('dingtalk webhook rule url must be https://oapi.dingtalk.com/robot/send');
        }
    }
    const tokens = parsed.searchParams.getAll('access_token');
    if (tokens.length !== 1 || !tokens[0] || !tokens[0].trim()) {
        throw jsonrpc.INVALID_PARAMS('dingtalk webhook rule url requires exactly one non-empty access_token query parameter');
    }
    if (tokens[0].includes('***')) {
        throw jsonrpc.INVALID_PARAMS('dingtalk webhook rule access_token appears redacted; supply the full webhook URL');
    }
    validateCommonBotFields('dingtalk', params);
}

function validateWecomParams(params) {
    let parsed;
    try {
        parsed = new URL(params.url);
    } catch (_) {
        throw jsonrpc.INVALID_PARAMS('wecom webhook rule requires a valid URL');
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw jsonrpc.INVALID_PARAMS('wecom webhook rule URL must not include userinfo');
    }
    const allowLoopback = process.env.WEBHOOK_ALLOW_LOOPBACK === '1' && isLoopbackHost(parsed.hostname);
    if (!allowLoopback) {
        const rawHost = parsed.hostname.toLowerCase();
        if (parsed.protocol !== 'https:' || rawHost !== WECOM_HOST || parsed.port !== '' || parsed.pathname !== WECOM_PATH) {
            throw jsonrpc.INVALID_PARAMS('wecom webhook rule url must be https://qyapi.weixin.qq.com/cgi-bin/webhook/send');
        }
    }
    const keys = parsed.searchParams.getAll('key');
    if (keys.length !== 1 || !keys[0] || !keys[0].trim()) {
        throw jsonrpc.INVALID_PARAMS('wecom webhook rule url requires exactly one non-empty key query parameter');
    }
    if (keys[0].includes('***')) {
        throw jsonrpc.INVALID_PARAMS('wecom webhook rule key appears redacted; supply the full webhook URL');
    }
    validateCommonBotFields('wecom', params);
}

function validateFeishuParams(params) {
    let parsed;
    try {
        parsed = new URL(params.url);
    } catch (_) {
        throw jsonrpc.INVALID_PARAMS('feishu webhook rule requires a valid URL');
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw jsonrpc.INVALID_PARAMS('feishu webhook rule URL must not include userinfo');
    }
    const allowLoopback = process.env.WEBHOOK_ALLOW_LOOPBACK === '1' && isLoopbackHost(parsed.hostname);
    if (!allowLoopback) {
        const rawHost = parsed.hostname.toLowerCase();
        if (parsed.protocol !== 'https:' || !FEISHU_HOSTS.has(rawHost) || parsed.port !== '') {
            throw jsonrpc.INVALID_PARAMS('feishu webhook rule url must be https://open.feishu.cn/open-apis/bot/v2/hook/<token> (or open.larksuite.com)');
        }
        if (parsed.search !== '' || parsed.hash !== '') {
            throw jsonrpc.INVALID_PARAMS('feishu webhook rule url must not include query or fragment');
        }
    }
    if (FEISHU_MASKED_PATH_RE.test(parsed.pathname)) {
        throw jsonrpc.INVALID_PARAMS('feishu webhook rule token appears redacted; supply the full webhook URL');
    }
    if (!FEISHU_PATH_RE.test(parsed.pathname)) {
        throw jsonrpc.INVALID_PARAMS('feishu webhook rule path must match /open-apis/bot/v2/hook/<token>');
    }
    validateCommonBotFields('feishu', params);
}

module.exports = (redis, config) => {
    const R = config.redis;

    function restoreMaskedRules(incomingRules, existingRules) {
        if (!Array.isArray(incomingRules)) return incomingRules;
        const usedExisting = new Set();

        return incomingRules.map((rule) => {
            if (!rule || typeof rule !== 'object' || rule.channel !== 'webhook' || !rule.params || typeof rule.params !== 'object' || Array.isArray(rule.params)) {
                return rule;
            }
            const nextParams = { ...rule.params };
            const incomingTarget = nextParams.target || 'webhook';
            const hasSecretFlag = nextParams.hasSecret === true;
            const incomingFp = typeof nextParams.urlFingerprint === 'string' ? nextParams.urlFingerprint : null;
            delete nextParams.hasSecret;
            delete nextParams.urlFingerprint;

            const needsRestore = (
                nextParams.secret === SECRET_MASK
                || (nextParams.secret === undefined && hasSecretFlag)
                || (typeof nextParams.url === 'string' && hasMaskedCredentialInUrl(nextParams.url))
            );

            // Match an existing rule with the same (type, channel, target, redacted url) —
            // disambiguated by urlFingerprint when multiple rules collide after redaction.
            // Never copy credentials across distinct URLs; fail-closed on ambiguous matches.
            let matchedIdx = -1;
            if (Array.isArray(existingRules) && typeof nextParams.url === 'string') {
                const candidates = [];
                for (let idx = 0; idx < existingRules.length; idx++) {
                    if (usedExisting.has(idx)) continue;
                    const ex = existingRules[idx];
                    if (
                        ex && ex.channel === 'webhook'
                        && ex.type === rule.type
                        && ex.params && typeof ex.params.url === 'string'
                        && (ex.params.target || 'webhook') === incomingTarget
                        && redactUrl(ex.params.url) === nextParams.url
                    ) {
                        candidates.push(idx);
                    }
                }
                if (incomingFp) {
                    const fpMatches = candidates.filter((idx) => urlFingerprint(existingRules[idx].params.url) === incomingFp);
                    if (fpMatches.length === 1) {
                        matchedIdx = fpMatches[0];
                    } else if (fpMatches.length > 1) {
                        // Multiple rules may legitimately share the exact same bot (url + secret) with different atUserIds
                        const firstCred = existingRules[fpMatches[0]].params;
                        const allIdenticalCreds = fpMatches.every((idx) => (
                            existingRules[idx].params.url === firstCred.url
                            && (existingRules[idx].params.secret || '') === (firstCred.secret || '')
                        ));
                        if (allIdenticalCreds) {
                            matchedIdx = fpMatches[0];
                        } else if (needsRestore) {
                            throw jsonrpc.INVALID_PARAMS('ambiguous redacted webhook rule match; supply the full URL and secret');
                        }
                    }
                } else if (candidates.length === 1) {
                    matchedIdx = candidates[0];
                } else if (candidates.length > 1) {
                    const firstCred = existingRules[candidates[0]].params;
                    const allIdenticalCreds = candidates.every((idx) => (
                        existingRules[idx].params.url === firstCred.url
                        && (existingRules[idx].params.secret || '') === (firstCred.secret || '')
                    ));
                    if (allIdenticalCreds) {
                        matchedIdx = candidates[0];
                    } else if (needsRestore) {
                        throw jsonrpc.INVALID_PARAMS('ambiguous redacted webhook rule match (missing urlFingerprint); supply the full URL and secret');
                    }
                }
            }

            if (matchedIdx >= 0) {
                usedExisting.add(matchedIdx);
                const existingParams = existingRules[matchedIdx].params;
                if (existingParams.url !== nextParams.url && redactUrl(existingParams.url) === nextParams.url) {
                    nextParams.url = existingParams.url;
                }
                if (
                    (nextParams.secret === SECRET_MASK || (nextParams.secret === undefined && hasSecretFlag))
                    && typeof existingParams.secret === 'string' && existingParams.secret.length > 0
                ) {
                    nextParams.secret = existingParams.secret;
                }
            } else if (hasSecretFlag && nextParams.secret === undefined) {
                throw jsonrpc.INVALID_PARAMS('webhook rule hasSecret=true without secret requires a matching existing rule');
            }

            if (nextParams.secret === SECRET_MASK) {
                throw jsonrpc.INVALID_PARAMS('webhook rule secret cannot be the redaction mask without a matching existing rule');
            }

            return { ...rule, params: nextParams };
        });
    }

    function validateRules(rules) {
        if (!Array.isArray(rules)) throw jsonrpc.INVALID_PARAMS('rules must be an array');
        const allowed = new Set(['email', 'sms', 'webhook', 'none']);
        for (const r of rules) {
            if (!r || typeof r !== 'object') throw jsonrpc.INVALID_PARAMS('each rule must be an object');
            if (!r.type)                     throw jsonrpc.INVALID_PARAMS('rule.type required');
            // sse fail-closed: no gateway.sse.send exists — rejecting at config time is
            // honest; accepting used to mean every matching message silently dead-lettered.
            if (r.channel === 'sse') {
                throw jsonrpc.INVALID_PARAMS("channel 'sse' is not implemented — use inbox (default) or webhook");
            }
            if (!allowed.has(r.channel)) throw jsonrpc.INVALID_PARAMS(`rule.channel invalid: ${r.channel}`);
            // webhook targets are machines, not users — no profile to fall back to,
            // so the URL must be configured up front.
            if (r.channel === 'webhook') {
                const rawUrl = r.params && r.params.url;
                if (typeof rawUrl !== 'string' || rawUrl !== rawUrl.trim() || URL_FORBIDDEN_CHARS_RE.test(rawUrl) || !/^https?:\/\//.test(rawUrl)) {
                    throw jsonrpc.INVALID_PARAMS('webhook rule requires a clean params.url (http/https, no whitespace or control characters)');
                }
                if (hasMaskedCredentialInUrl(rawUrl)) {
                    throw jsonrpc.INVALID_PARAMS('webhook rule params.url contains a redacted credential; supply the full URL');
                }
                const targetMode = r.params.target || 'webhook';
                if (typeof targetMode !== 'string' || !ALLOWED_WEBHOOK_TARGETS.has(targetMode)) {
                    throw jsonrpc.INVALID_PARAMS(`webhook rule params.target invalid: ${String(targetMode)} (expected webhook, solo, dingtalk, wecom, or feishu)`);
                }
                if (targetMode === 'dingtalk') {
                    validateDingtalkParams(r.params);
                } else if (targetMode === 'wecom') {
                    validateWecomParams(r.params);
                } else if (targetMode === 'feishu') {
                    validateFeishuParams(r.params);
                }
            }
        }
    }

    async function set({ targetId, rules } = {}) {
        if (!targetId) throw jsonrpc.MISSING_PARAM('targetId');
        let existingRules = [];
        const existingRaw = await redis.get(R.configPrefix + targetId);
        if (existingRaw) {
            try {
                const parsed = JSON.parse(existingRaw);
                if (Array.isArray(parsed.rules)) existingRules = parsed.rules;
            } catch (_) { /* ignore malformed existing record */ }
        }
        const resolvedRules = restoreMaskedRules(rules, existingRules);
        validateRules(resolvedRules);
        const payload = { targetId, rules: resolvedRules, updatedAt: Date.now() };
        await redis.set(R.configPrefix + targetId, JSON.stringify(payload));
        return { targetId };
    }

    async function get({ targetId } = {}) {
        if (!targetId) throw jsonrpc.MISSING_PARAM('targetId');
        const raw = await redis.get(R.configPrefix + targetId);
        if (!raw) return { targetId, rules: [] };
        const cfg = JSON.parse(raw);
        const rules = Array.isArray(cfg.rules) ? cfg.rules.map(redactRuleForDisplay) : [];
        return { targetId, rules };
    }

    return { set, get };
};

module.exports.SECRET_MASK = SECRET_MASK;
module.exports.redactParamsForDisplay = redactParamsForDisplay;
module.exports.redactRuleForDisplay = redactRuleForDisplay;
