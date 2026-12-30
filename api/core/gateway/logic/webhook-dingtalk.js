/**
 * DingTalk custom group robot (加签 Webhook) protocol adapter for `gateway.webhook.send`
 * (`target: 'dingtalk'`).
 *
 * Kept flat under `api/core/gateway/logic/` so every `autocheck` static rule scans it.
 * Sibling chat-ops adapters (e.g. feishu / wecom) can follow the exact same pure-helper
 * contract: validateTarget → buildBody → buildSignedPath → parseResponse.
 */
const crypto = require('crypto');
const { URL } = require('url');

const DINGTALK_ALLOWED_HOST = 'oapi.dingtalk.com';
const DINGTALK_ALLOWED_PATH = '/robot/send';
const ALLOWED_MSGTYPES = new Set(['markdown', 'text', 'link', 'actionCard']);
const MAX_ERRMSG_LEN = 200;

function makeError(message, httpStatus, code) {
    const err = new Error(message);
    if (httpStatus !== undefined) err.httpStatus = httpStatus;
    if (code !== undefined) err.code = code;
    return err;
}

/**
 * Validate a DingTalk robot webhook URL (fail-closed).
 * - Production: MUST be https://oapi.dingtalk.com/robot/send?access_token=... with no userinfo.
 * - Loopback escape hatch (`allowLoopback === true` for unit/e2e mock servers): allows loopback
 *   http/https URLs while still requiring a non-empty `access_token` query parameter.
 */
function validateDingtalkTarget(target, { allowLoopback = false, isLoopbackHost } = {}) {
    const rawHost = String(target.hostname || '').toLowerCase();
    const isLoopback = isLoopbackHost ? isLoopbackHost(target.hostname) : false;

    if (target.username !== '' || target.password !== '') {
        throw makeError('webhook.send (dingtalk): URL userinfo is not allowed', 400, -32602);
    }

    if (!(allowLoopback && isLoopback)) {
        if (target.protocol !== 'https:') {
            throw makeError('webhook.send (dingtalk): https protocol is required', 400, -32602);
        }
        // Exact host match (rejects trailing dots like `oapi.dingtalk.com.`) and default port only
        // (WHATWG URL normalizes explicit `:443` on https to `""`, so any non-empty port is non-443).
        if (rawHost !== DINGTALK_ALLOWED_HOST) {
            throw makeError(`webhook.send (dingtalk): host must be '${DINGTALK_ALLOWED_HOST}'`, 400, -32602);
        }
        if (target.port !== '') {
            throw makeError('webhook.send (dingtalk): non-standard port is not allowed', 400, -32602);
        }
        if (target.pathname !== DINGTALK_ALLOWED_PATH) {
            throw makeError(`webhook.send (dingtalk): path must be '${DINGTALK_ALLOWED_PATH}'`, 400, -32602);
        }
    }

    const tokens = target.searchParams.getAll('access_token');
    if (tokens.length !== 1 || !tokens[0] || !tokens[0].trim()) {
        throw makeError('webhook.send (dingtalk): exactly one non-empty access_token query parameter is required', 400, -32602);
    }
}

/**
 * Compute DingTalk robot HMAC-SHA256 signature:
 *   sign = encodeURIComponent(Base64(HMAC-SHA256(secret, `${timestamp}\n${secret}`)))
 */
function computeDingtalkSign(secret, timestamp) {
    const trimmed = String(secret).trim();
    const stringToSign = `${timestamp}\n${trimmed}`;
    const digest = crypto.createHmac('sha256', trimmed).update(stringToSign).digest('base64');
    return encodeURIComponent(digest);
}

/**
 * Build request path + query for DingTalk robot POST.
 * Strips any pre-existing `timestamp` / `sign` params before injecting fresh signature params
 * when `secret` is provided, preventing duplicate/stale signature query keys.
 */
function buildSignedPath(target, secret, sentAt) {
    const cloned = new URL(target.toString());
    cloned.searchParams.delete('timestamp');
    cloned.searchParams.delete('sign');

    const baseQuery = cloned.searchParams.toString();
    const trimmedSecret = (typeof secret === 'string') ? secret.trim() : '';
    if (!trimmedSecret) {
        return cloned.pathname + (baseQuery ? `?${baseQuery}` : '');
    }

    const timestamp = String(sentAt);
    const sign = computeDingtalkSign(trimmedSecret, timestamp);
    const sep = baseQuery ? '&' : '';
    return `${cloned.pathname}?${baseQuery}${sep}timestamp=${timestamp}&sign=${sign}`;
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
 * Merge message-level `at` with rule-level defaults (`params.atMobiles` / `params.atUserIds` / `params.isAtAll`).
 * Explicit empty arrays on the message (`payload.at.atMobiles = []` or `payload.atMobiles = []`)
 * override rule-level defaults so a single notification can suppress @mentions.
 */
function resolveAt({ ruleAtMobiles, ruleAtUserIds, ruleIsAtAll, payload }) {
    const pObj = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
    const pAt = (pObj.at && typeof pObj.at === 'object' && !Array.isArray(pObj.at)) ? pObj.at : {};

    const hasMsgMobiles = Array.isArray(pAt.atMobiles) || Array.isArray(pObj.atMobiles);
    const msgMobilesRaw = Array.isArray(pAt.atMobiles) ? pAt.atMobiles : (Array.isArray(pObj.atMobiles) ? pObj.atMobiles : []);
    const hasMsgUserIds = Array.isArray(pAt.atUserIds) || Array.isArray(pObj.atUserIds);
    const msgUserIdsRaw = Array.isArray(pAt.atUserIds) ? pAt.atUserIds : (Array.isArray(pObj.atUserIds) ? pObj.atUserIds : []);

    const ruleMobiles = normalizeStringArray(ruleAtMobiles);
    const ruleUserIds = normalizeStringArray(ruleAtUserIds);

    const atMobiles = hasMsgMobiles
        ? (msgMobilesRaw.length === 0 ? [] : mergeUnique(normalizeStringArray(msgMobilesRaw), ruleMobiles))
        : ruleMobiles;
    const atUserIds = hasMsgUserIds
        ? (msgUserIdsRaw.length === 0 ? [] : mergeUnique(normalizeStringArray(msgUserIdsRaw), ruleUserIds))
        : ruleUserIds;

    let isAtAll = ruleIsAtAll === true;
    if (typeof pAt.isAtAll === 'boolean') isAtAll = pAt.isAtAll;
    else if (typeof pObj.isAtAll === 'boolean') isAtAll = pObj.isAtAll;

    if (atMobiles.length === 0 && atUserIds.length === 0 && !isAtAll) {
        return null;
    }
    const at = { isAtAll };
    if (atMobiles.length > 0) at.atMobiles = atMobiles;
    if (atUserIds.length > 0) at.atUserIds = atUserIds;
    return at;
}

function formatFallbackMarkdown(type, payload) {
    if (payload === null || payload === undefined) return `[${type || 'notification'}]`;
    if (typeof payload !== 'object') return String(payload);
    const json = JSON.stringify(payload, null, 2);
    return `### ${type || 'notification'}\n\n\`\`\`json\n${json}\n\`\`\``;
}

/**
 * Adapt SOLO notification/webhook payload into a DingTalk robot JSON message body.
 * Supports:
 *   - Explicit `msgtype`: 'markdown' | 'text' | 'link' | 'actionCard'
 *   - Shorthand markdown: `{ title, text, at? / atMobiles? / atUserIds? / isAtAll? }`
 *   - Generic notification degradation: `{ subject, content }` or arbitrary JSON objects
 */
function buildDingtalkBody({ payload, type, atMobiles, atUserIds, isAtAll }) {
    const pObj = (payload && typeof payload === 'object' && !Array.isArray(payload))
        ? payload
        : (payload === undefined || payload === null ? {} : { text: typeof payload === 'string' ? payload : JSON.stringify(payload) });

    const explicitType = pObj.msgtype;
    if (explicitType !== undefined && (typeof explicitType !== 'string' || !ALLOWED_MSGTYPES.has(explicitType))) {
        throw makeError(
            `webhook.send (dingtalk): unsupported msgtype "${String(explicitType)}" (allowed: markdown, text, link, actionCard)`,
            400,
            -32602
        );
    }

    const msgtype = explicitType || 'markdown';
    const at = resolveAt({ ruleAtMobiles: atMobiles, ruleAtUserIds: atUserIds, ruleIsAtAll: isAtAll, payload: pObj });

    if (msgtype === 'markdown') {
        const md = (pObj.markdown && typeof pObj.markdown === 'object' && !Array.isArray(pObj.markdown)) ? pObj.markdown : null;
        const title = String((md && md.title) || pObj.title || pObj.subject || `[${type || 'notification'}]`).slice(0, 128);
        let text;
        if (md && typeof md.text === 'string' && md.text.length > 0) {
            text = md.text;
        } else if (typeof pObj.text === 'string' && pObj.text.length > 0) {
            text = pObj.text;
        } else if (typeof pObj.content === 'string' && pObj.content.length > 0) {
            text = pObj.content;
        } else {
            text = formatFallbackMarkdown(type, payload);
        }
        const out = { msgtype: 'markdown', markdown: { title, text } };
        if (at) out.at = at;
        return out;
    }

    if (msgtype === 'text') {
        const txtObj = (pObj.text && typeof pObj.text === 'object' && !Array.isArray(pObj.text)) ? pObj.text : null;
        const content = (txtObj && typeof txtObj.content === 'string')
            ? txtObj.content
            : (typeof pObj.text === 'string' ? pObj.text : (typeof pObj.content === 'string' ? pObj.content : ''));
        if (!content) {
            throw makeError('webhook.send (dingtalk): text.content is required for msgtype="text"', 400, -32602);
        }
        const out = { msgtype: 'text', text: { content } };
        if (at) out.at = at;
        return out;
    }

    if (msgtype === 'link') {
        const lnk = (pObj.link && typeof pObj.link === 'object' && !Array.isArray(pObj.link)) ? pObj.link : pObj;
        const title = typeof lnk.title === 'string' ? lnk.title : '';
        const text = typeof lnk.text === 'string' ? lnk.text : '';
        const messageUrl = typeof lnk.messageUrl === 'string' ? lnk.messageUrl : '';
        if (!title || !text || !messageUrl) {
            throw makeError('webhook.send (dingtalk): link requires title, text, and messageUrl', 400, -32602);
        }
        const linkBody = { title, text, messageUrl };
        if (typeof lnk.picUrl === 'string' && lnk.picUrl) linkBody.picUrl = lnk.picUrl;
        return { msgtype: 'link', link: linkBody };
    }

    // msgtype === 'actionCard'
    const card = (pObj.actionCard && typeof pObj.actionCard === 'object' && !Array.isArray(pObj.actionCard)) ? pObj.actionCard : pObj;
    const title = typeof card.title === 'string' ? card.title : '';
    const text = typeof card.text === 'string' ? card.text : '';
    if (!title || !text) {
        throw makeError('webhook.send (dingtalk): actionCard requires title and text', 400, -32602);
    }
    const cardBody = { title, text };
    if (card.btnOrientation !== undefined) cardBody.btnOrientation = String(card.btnOrientation);
    if (card.hideAvatar !== undefined) cardBody.hideAvatar = String(card.hideAvatar);
    if (Array.isArray(card.btns) && card.btns.length > 0) {
        const btns = card.btns
            .filter((b) => b && typeof b === 'object' && typeof b.title === 'string' && typeof b.actionURL === 'string')
            .map((b) => ({ title: b.title, actionURL: b.actionURL }));
        if (btns.length === 0) {
            throw makeError('webhook.send (dingtalk): actionCard.btns entries require title and actionURL', 400, -32602);
        }
        cardBody.btns = btns;
    } else if (typeof card.singleTitle === 'string' && card.singleTitle && typeof card.singleURL === 'string' && card.singleURL) {
        cardBody.singleTitle = card.singleTitle;
        cardBody.singleURL = card.singleURL;
    } else {
        throw makeError('webhook.send (dingtalk): actionCard requires singleTitle+singleURL or non-empty btns', 400, -32602);
    }
    return { msgtype: 'actionCard', actionCard: cardBody };
}

/**
 * Parse DingTalk robot response and map business errcodes onto BOTH `httpStatus` and
 * standard JSON-RPC `code` so permanent failures (invalid token / signature / params)
 * survive Router + Relay hops and route straight to DLQ while rate limits (130101)
 * and upstream 5xx / invalid JSON retry with exponential backoff.
 */
function parseDingtalkResponse(statusCode, rawBody, sentAt) {
    if (statusCode >= 300 && statusCode < 400) {
        throw makeError(`webhook.send (dingtalk): unexpected redirect HTTP ${statusCode}`, 502);
    }
    if (statusCode >= 500) {
        throw makeError(`webhook.send (dingtalk): upstream responded HTTP ${statusCode}`, statusCode);
    }
    if (statusCode === 408) {
        throw makeError('webhook.send (dingtalk): upstream request timeout (HTTP 408)', 408, -32007);
    }
    if (statusCode === 429) {
        throw makeError('webhook.send (dingtalk): upstream rate limited (HTTP 429)', 429, -32029);
    }
    if (statusCode < 200 || statusCode >= 300) {
        const rpcCode = statusCode === 401 ? -32001 : statusCode === 403 ? -32003 : -32602;
        throw makeError(`webhook.send (dingtalk): upstream responded HTTP ${statusCode}`, statusCode, rpcCode);
    }

    let parsed;
    try {
        parsed = JSON.parse(rawBody);
    } catch (_) {
        throw makeError('webhook.send (dingtalk): upstream returned invalid JSON', 502);
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.errcode !== 'number') {
        throw makeError('webhook.send (dingtalk): upstream response missing numeric errcode', 502);
    }

    if (parsed.errcode === 0) {
        return {
            success: true,
            status: 200,
            provider: 'dingtalk',
            messageId: `dt-${sentAt}`,
        };
    }

    const errcode = parsed.errcode;
    const errmsg = String(parsed.errmsg || 'unknown error').slice(0, MAX_ERRMSG_LEN);
    const msg = `webhook.send (dingtalk): errcode=${errcode} ${errmsg}`;

    if (errcode === 130101) {
        // Rate limit (20 messages/min per robot) — transient, retryable
        throw makeError(msg, 429, -32029);
    }
    if (errcode === -1) {
        // DingTalk system busy — transient, retryable
        throw makeError(msg, 502);
    }
    if (errcode === 300001) {
        // Invalid access_token — permanent
        throw makeError(msg, 401, -32001);
    }
    if (errcode === 310000) {
        // Signature / keyword / IP whitelist rejection — permanent
        throw makeError(msg, 403, -32003);
    }
    // Other client/payload errors — permanent
    throw makeError(msg, 400, -32602);
}

module.exports = {
    DINGTALK_ALLOWED_HOST,
    DINGTALK_ALLOWED_PATH,
    ALLOWED_MSGTYPES,
    validateDingtalkTarget,
    computeDingtalkSign,
    buildSignedPath,
    buildDingtalkBody,
    parseDingtalkResponse,
};
