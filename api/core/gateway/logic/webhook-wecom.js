/**
 * WeCom (企业微信) custom group robot protocol adapter for `gateway.webhook.send`
 * (`target: 'wecom'`).
 *
 * Kept flat under `api/core/gateway/logic/` so every `autocheck` static rule scans it.
 * Mirrors `webhook-dingtalk.js`: validateTarget → buildBody → parseResponse.
 */

const WECOM_ALLOWED_HOST = 'qyapi.weixin.qq.com';
const WECOM_ALLOWED_PATH = '/cgi-bin/webhook/send';
const ALLOWED_MSGTYPES = new Set(['markdown', 'markdown_v2', 'text', 'news', 'template_card']);
const MAX_ERRMSG_LEN = 200;
const MAX_NEWS_ARTICLES = 8;
const MAX_CLONE_DEPTH = 10;
const WECOM_USERID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const WECOM_MOBILE_RE = /^\+?[0-9-]{3,20}$/;

function makeError(message, httpStatus, code) {
    const err = new Error(message);
    if (httpStatus !== undefined) err.httpStatus = httpStatus;
    if (code !== undefined) err.code = code;
    return err;
}

/**
 * Validate a WeCom robot webhook URL (fail-closed).
 * - Production: MUST be https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=... (default port 443,
 *   exact host without trailing dot, no userinfo, single non-empty `key`).
 * - Loopback escape hatch (`allowLoopback === true`): allows loopback http/https URLs while still
 *   requiring a single non-empty `key` query parameter.
 */
function validateWecomTarget(target, { allowLoopback = false, isLoopbackHost } = {}) {
    const rawHost = String(target.hostname || '').toLowerCase();
    const isLoopback = isLoopbackHost ? isLoopbackHost(target.hostname) : false;

    if (target.username !== '' || target.password !== '') {
        throw makeError('webhook.send (wecom): URL userinfo is not allowed', 400, -32602);
    }

    if (!(allowLoopback && isLoopback)) {
        if (target.protocol !== 'https:') {
            throw makeError('webhook.send (wecom): https protocol is required', 400, -32602);
        }
        if (rawHost !== WECOM_ALLOWED_HOST) {
            throw makeError(`webhook.send (wecom): host must be '${WECOM_ALLOWED_HOST}'`, 400, -32602);
        }
        if (target.port !== '') {
            throw makeError('webhook.send (wecom): non-standard port is not allowed', 400, -32602);
        }
        if (target.pathname !== WECOM_ALLOWED_PATH) {
            throw makeError(`webhook.send (wecom): path must be '${WECOM_ALLOWED_PATH}'`, 400, -32602);
        }
    }

    const keys = target.searchParams.getAll('key');
    if (keys.length !== 1 || !keys[0] || !keys[0].trim()) {
        throw makeError('webhook.send (wecom): exactly one non-empty key query parameter is required', 400, -32602);
    }
}

function normalizeStringArray(val) {
    if (!Array.isArray(val)) return [];
    const seen = new Set();
    const out = [];
    for (const item of val) {
        if (typeof item !== 'string') continue;
        const s = item.trim();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}

function mergeUnique(primary, secondary) {
    const seen = new Set();
    const out = [];
    for (const item of [...primary, ...secondary]) {
        if (!seen.has(item)) {
            seen.add(item);
            out.push(item);
        }
    }
    return out;
}

/**
 * Strip prototype-polluting keys when copying structured pass-through payloads (e.g. template_card).
 */
function cloneSafe(val, depth = 0, seen = new Set()) {
    if (val === null || typeof val !== 'object') return val;
    if (depth > MAX_CLONE_DEPTH) {
        throw makeError(`webhook.send (wecom): payload exceeds maximum nesting depth (${MAX_CLONE_DEPTH})`, 400, -32602);
    }
    if (seen.has(val)) {
        throw makeError('webhook.send (wecom): circular object reference in payload is not allowed', 400, -32602);
    }
    seen.add(val);
    try {
        if (Array.isArray(val)) return val.map((v) => cloneSafe(v, depth + 1, seen));
        const out = {};
        for (const [k, v] of Object.entries(val)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            out[k] = cloneSafe(v, depth + 1, seen);
        }
        return out;
    } finally {
        seen.delete(val);
    }
}

function validateHttpUrl(raw, fieldName) {
    let parsed;
    try {
        parsed = new URL(raw);
    } catch (_) {
        throw makeError(`webhook.send (wecom): ${fieldName} must be a valid http/https URL`, 400, -32602);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw makeError(`webhook.send (wecom): ${fieldName} must use http or https protocol`, 400, -32602);
    }
    return raw;
}

/**
 * Resolve WeCom @mentions from rule-level defaults and message-level overrides.
 * Supports both SOLO unified fields (`atMobiles`, `atUserIds`, `isAtAll`, `payload.at`)
 * and native WeCom fields (`mentioned_list`, `mentioned_mobile_list`).
 */
function resolveMentions({ ruleAtMobiles, ruleAtUserIds, ruleIsAtAll, payload }) {
    const pObj = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
    const pAt = (pObj.at && typeof pObj.at === 'object' && !Array.isArray(pObj.at)) ? pObj.at : {};
    const pText = (pObj.text && typeof pObj.text === 'object' && !Array.isArray(pObj.text)) ? pObj.text : {};

    const msgMobilesSrc = Array.isArray(pText.mentioned_mobile_list) ? pText.mentioned_mobile_list
        : (Array.isArray(pAt.atMobiles) ? pAt.atMobiles
            : (Array.isArray(pObj.atMobiles) ? pObj.atMobiles : null));
    const msgUserIdsSrc = Array.isArray(pText.mentioned_list) ? pText.mentioned_list
        : (Array.isArray(pAt.atUserIds) ? pAt.atUserIds
            : (Array.isArray(pObj.atUserIds) ? pObj.atUserIds : null));

    const ruleMobiles = normalizeStringArray(ruleAtMobiles);
    const ruleUserIds = normalizeStringArray(ruleAtUserIds);

    const mobiles = msgMobilesSrc !== null
        ? (msgMobilesSrc.length === 0 ? [] : mergeUnique(normalizeStringArray(msgMobilesSrc), ruleMobiles))
        : ruleMobiles;
    const userIds = msgUserIdsSrc !== null
        ? (msgUserIdsSrc.length === 0 ? [] : mergeUnique(normalizeStringArray(msgUserIdsSrc), ruleUserIds))
        : ruleUserIds;

    let isAtAll = ruleIsAtAll === true;
    if (typeof pAt.isAtAll === 'boolean') isAtAll = pAt.isAtAll;
    else if (typeof pObj.isAtAll === 'boolean') isAtAll = pObj.isAtAll;

    // Validate IDs against strict syntax (prevents `<@userid>` markdown injection and `@all` bypass when isAtAll=false)
    const safeUserIds = [];
    for (const uid of userIds) {
        if (uid.toLowerCase() === '@all') {
            if (isAtAll) safeUserIds.push('@all');
            continue;
        }
        if (!WECOM_USERID_RE.test(uid)) {
            throw makeError('webhook.send (wecom): invalid userId in atUserIds/mentioned_list', 400, -32602);
        }
        safeUserIds.push(uid);
    }

    const safeMobiles = [];
    for (const mob of mobiles) {
        if (mob.toLowerCase() === '@all') {
            if (isAtAll) safeMobiles.push('@all');
            continue;
        }
        if (!WECOM_MOBILE_RE.test(mob)) {
            throw makeError('webhook.send (wecom): invalid mobile in atMobiles/mentioned_mobile_list', 400, -32602);
        }
        safeMobiles.push(mob);
    }

    return { mobiles: safeMobiles, userIds: safeUserIds, isAtAll };
}

function formatFallbackMarkdown(type, payload) {
    if (payload === null || payload === undefined) return `[${type || 'notification'}]`;
    if (typeof payload !== 'object') return String(payload);
    const json = JSON.stringify(payload, null, 2);
    return `### ${type || 'notification'}\n\`\`\`json\n${json}\n\`\`\``;
}

/**
 * Adapt SOLO notification/webhook payload into a WeCom group robot JSON message body.
 * Supports:
 *   - Explicit `msgtype`: 'markdown' | 'markdown_v2' | 'text' | 'news' | 'template_card'
 *   - Shorthand markdown: `{ title?, text, atUserIds? }` (WeCom markdown supports `<@userid>` inline)
 *   - Generic notification degradation: `{ subject, content }` or arbitrary JSON objects
 */
function buildWecomBody({ payload, type, atMobiles, atUserIds, isAtAll }) {
    const pObj = (payload && typeof payload === 'object' && !Array.isArray(payload))
        ? payload
        : (payload === undefined || payload === null ? {} : { text: typeof payload === 'string' ? payload : JSON.stringify(payload) });

    const explicitType = pObj.msgtype;
    if (explicitType !== undefined && (typeof explicitType !== 'string' || !ALLOWED_MSGTYPES.has(explicitType))) {
        throw makeError(
            `webhook.send (wecom): unsupported msgtype "${String(explicitType)}" (allowed: markdown, markdown_v2, text, news, template_card)`,
            400,
            -32602
        );
    }

    const msgtype = explicitType || 'markdown';
    const mentions = resolveMentions({ ruleAtMobiles: atMobiles, ruleAtUserIds: atUserIds, ruleIsAtAll: isAtAll, payload: pObj });

    if (msgtype === 'markdown' || msgtype === 'markdown_v2') {
        const mdObj = (pObj[msgtype] && typeof pObj[msgtype] === 'object' && !Array.isArray(pObj[msgtype])) ? pObj[msgtype] : null;
        let content;
        if (mdObj && typeof mdObj.content === 'string' && mdObj.content.length > 0) {
            content = mdObj.content;
        } else {
            const title = typeof pObj.title === 'string' && pObj.title.trim()
                ? pObj.title.trim()
                : (typeof pObj.subject === 'string' && pObj.subject.trim() ? pObj.subject.trim() : '');
            const bodyText = (typeof pObj.text === 'string' && pObj.text.length > 0)
                ? pObj.text
                : (typeof pObj.content === 'string' && pObj.content.length > 0
                    ? pObj.content
                    : formatFallbackMarkdown(type, payload));
            content = (title && !bodyText.includes(title)) ? `### ${title}\n${bodyText}` : bodyText;
        }
        // WeCom markdown supports inline `<@userid>` mentions (NOT mobile numbers).
        if (msgtype === 'markdown' && mentions.userIds.length > 0) {
            const missingTags = mentions.userIds
                .filter((uid) => uid !== '@all' && !content.includes(`<@${uid}>`))
                .map((uid) => `<@${uid}>`);
            if (missingTags.length > 0) {
                content = `${content}\n${missingTags.join(' ')}`;
            }
        }
        return { msgtype, [msgtype]: { content } };
    }

    if (msgtype === 'text') {
        const txtObj = (pObj.text && typeof pObj.text === 'object' && !Array.isArray(pObj.text)) ? pObj.text : null;
        const content = (txtObj && typeof txtObj.content === 'string')
            ? txtObj.content
            : (typeof pObj.text === 'string' ? pObj.text : (typeof pObj.content === 'string' ? pObj.content : ''));
        if (!content) {
            throw makeError('webhook.send (wecom): text.content is required for msgtype="text"', 400, -32602);
        }
        const textBody = { content };
        const mentionedList = [...mentions.userIds];
        const mentionedMobileList = [...mentions.mobiles];
        if (mentions.isAtAll && !mentionedList.includes('@all') && !mentionedMobileList.includes('@all')) {
            mentionedList.push('@all');
        }
        if (mentionedList.length > 0) textBody.mentioned_list = mentionedList;
        if (mentionedMobileList.length > 0) textBody.mentioned_mobile_list = mentionedMobileList;
        return { msgtype: 'text', text: textBody };
    }

    if (msgtype === 'news') {
        const newsObj = (pObj.news && typeof pObj.news === 'object' && !Array.isArray(pObj.news)) ? pObj.news : pObj;
        if (!Array.isArray(newsObj.articles) || newsObj.articles.length === 0) {
            throw makeError('webhook.send (wecom): news.articles must be a non-empty array', 400, -32602);
        }
        if (newsObj.articles.length > MAX_NEWS_ARTICLES) {
            throw makeError(`webhook.send (wecom): news.articles supports at most ${MAX_NEWS_ARTICLES} items`, 400, -32602);
        }
        const articles = newsObj.articles.map((a) => {
            if (!a || typeof a !== 'object' || typeof a.title !== 'string' || !a.title || typeof a.url !== 'string' || !a.url) {
                throw makeError('webhook.send (wecom): each news article requires title and url', 400, -32602);
            }
            const item = { title: a.title, url: validateHttpUrl(a.url, 'news.articles[].url') };
            if (typeof a.description === 'string' && a.description) item.description = a.description;
            if (typeof a.picurl === 'string' && a.picurl) item.picurl = validateHttpUrl(a.picurl, 'news.articles[].picurl');
            return item;
        });
        return { msgtype: 'news', news: { articles } };
    }

    // msgtype === 'template_card'
    const card = (pObj.template_card && typeof pObj.template_card === 'object' && !Array.isArray(pObj.template_card))
        ? pObj.template_card
        : null;
    if (!card || typeof card.card_type !== 'string' || !card.card_type.trim()) {
        throw makeError('webhook.send (wecom): template_card object with card_type is required', 400, -32602);
    }
    return { msgtype: 'template_card', template_card: cloneSafe(card) };
}

/**
 * Parse WeCom robot response and map business errcodes onto BOTH `httpStatus` and
 * standard JSON-RPC `code` so permanent failures route straight to DLQ while rate limits
 * (45009) and transient upstream errors retry with exponential backoff.
 */
function parseWecomResponse(statusCode, rawBody, sentAt) {
    if (statusCode >= 300 && statusCode < 400) {
        throw makeError(`webhook.send (wecom): unexpected redirect HTTP ${statusCode}`, 502);
    }
    if (statusCode >= 500) {
        throw makeError(`webhook.send (wecom): upstream responded HTTP ${statusCode}`, statusCode);
    }
    if (statusCode === 408) {
        throw makeError('webhook.send (wecom): upstream request timeout (HTTP 408)', 408, -32007);
    }
    if (statusCode === 429) {
        throw makeError('webhook.send (wecom): upstream rate limited (HTTP 429)', 429, -32029);
    }
    if (statusCode < 200 || statusCode >= 300) {
        const rpcCode = statusCode === 401 ? -32001 : statusCode === 403 ? -32003 : -32602;
        throw makeError(`webhook.send (wecom): upstream responded HTTP ${statusCode}`, statusCode, rpcCode);
    }

    let parsed;
    try {
        parsed = JSON.parse(rawBody);
    } catch (_) {
        throw makeError('webhook.send (wecom): upstream returned invalid JSON', 502);
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.errcode !== 'number') {
        throw makeError('webhook.send (wecom): upstream response missing numeric errcode', 502);
    }

    if (parsed.errcode === 0) {
        return {
            success: true,
            status: 200,
            provider: 'wecom',
            messageId: `wc-${sentAt}`,
        };
    }

    const errcode = parsed.errcode;
    const errmsg = String(parsed.errmsg || 'unknown error').slice(0, MAX_ERRMSG_LEN);
    const msg = `webhook.send (wecom): errcode=${errcode} ${errmsg}`;

    if (errcode === 45009) {
        // Rate limit (20 messages/min per robot) — transient, retryable
        throw makeError(msg, 429, -32029);
    }
    if (errcode === -1) {
        // System busy — transient, retryable
        throw makeError(msg, 502);
    }
    if (errcode === 93000) {
        // Invalid webhook key — permanent
        throw makeError(msg, 401, -32001);
    }
    if (errcode === 93004 || errcode === 93008) {
        // Robot disabled / removed from chat — permanent
        throw makeError(msg, 403, -32003);
    }
    // Other client/payload errors (e.g. 40008, 40058) — permanent
    throw makeError(msg, 400, -32602);
}

module.exports = {
    WECOM_ALLOWED_HOST,
    WECOM_ALLOWED_PATH,
    ALLOWED_MSGTYPES,
    validateWecomTarget,
    buildWecomBody,
    parseWecomResponse,
};
