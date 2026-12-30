/**
 * Feishu / Lark (飞书) custom group robot (加签 Webhook) protocol adapter for `gateway.webhook.send`
 * (`target: 'feishu'`).
 *
 * Kept flat under `api/core/gateway/logic/` so every `autocheck` static rule scans it.
 *
 * Signing protocol (official Feishu custom bot spec — NOTE how it differs from DingTalk!):
 *   - `timestamp` = Unix epoch SECONDS string (`Math.floor(sentAt / 1000)`)
 *   - `sign` = Base64(HMAC-SHA256(key = `${timestamp}\n${secret}`, message = ""))
 *   - Both `timestamp` and `sign` are placed at the TOP LEVEL of the JSON request body
 *     (NOT URL query params, and NOT URL-encoded).
 */
const crypto = require('crypto');

const FEISHU_ALLOWED_HOSTS = new Set(['open.feishu.cn', 'open.larksuite.com']);
const FEISHU_PATH_RE = /^\/open-apis\/bot\/v2\/hook\/([A-Za-z0-9_-]{8,128})$/;
const ALLOWED_MSG_TYPES = new Set(['interactive', 'text', 'post', 'share_chat']);
const MAX_ERRMSG_LEN = 200;
const MAX_CLONE_DEPTH = 10;
const FEISHU_USERID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function makeError(message, httpStatus, code) {
    const err = new Error(message);
    if (httpStatus !== undefined) err.httpStatus = httpStatus;
    if (code !== undefined) err.code = code;
    return err;
}

/**
 * Validate a Feishu / Lark robot webhook URL (fail-closed).
 * - Production: MUST be https://open.feishu.cn/open-apis/bot/v2/hook/<token>
 *   (or https://open.larksuite.com/open-apis/bot/v2/hook/<token>), default port 443,
 *   exact host without trailing dot, no userinfo, valid hook token segment.
 * - Loopback escape hatch (`allowLoopback === true`): allows loopback http/https URLs while
 *   still requiring `/open-apis/bot/v2/hook/<token>` path format.
 */
function validateFeishuTarget(target, { allowLoopback = false, isLoopbackHost } = {}) {
    const rawHost = String(target.hostname || '').toLowerCase();
    const isLoopback = isLoopbackHost ? isLoopbackHost(target.hostname) : false;

    if (target.username !== '' || target.password !== '') {
        throw makeError('webhook.send (feishu): URL userinfo is not allowed', 400, -32602);
    }

    if (!(allowLoopback && isLoopback)) {
        if (target.protocol !== 'https:') {
            throw makeError('webhook.send (feishu): https protocol is required', 400, -32602);
        }
        if (!FEISHU_ALLOWED_HOSTS.has(rawHost)) {
            throw makeError("webhook.send (feishu): host must be 'open.feishu.cn' or 'open.larksuite.com'", 400, -32602);
        }
        if (target.port !== '') {
            throw makeError('webhook.send (feishu): non-standard port is not allowed', 400, -32602);
        }
        if (target.search !== '' || target.hash !== '') {
            throw makeError('webhook.send (feishu): unexpected query or fragment in webhook URL', 400, -32602);
        }
    }

    if (!FEISHU_PATH_RE.test(target.pathname)) {
        throw makeError("webhook.send (feishu): path must match '/open-apis/bot/v2/hook/<token>'", 400, -32602);
    }
}

/**
 * Compute Feishu custom bot HMAC-SHA256 signature:
 *   sign = Base64(HMAC-SHA256(key = `${timestampSec}\n${secret}`, message = ""))
 */
function computeFeishuSign(secret, timestampSec) {
    const trimmed = String(secret).trim();
    const key = `${timestampSec}\n${trimmed}`;
    return crypto.createHmac('sha256', key).update('').digest('base64');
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

function cloneSafe(val, depth = 0, seen = new Set()) {
    if (val === null || typeof val !== 'object') return val;
    if (depth > MAX_CLONE_DEPTH) {
        throw makeError(`webhook.send (feishu): payload exceeds maximum nesting depth (${MAX_CLONE_DEPTH})`, 400, -32602);
    }
    if (seen.has(val)) {
        throw makeError('webhook.send (feishu): circular object reference in payload is not allowed', 400, -32602);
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

function resolveFeishuAt({ ruleAtUserIds, ruleIsAtAll, payload }) {
    const pObj = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
    const pAt = (pObj.at && typeof pObj.at === 'object' && !Array.isArray(pObj.at)) ? pObj.at : {};

    const msgUserIdsSrc = Array.isArray(pAt.atUserIds) ? pAt.atUserIds
        : (Array.isArray(pObj.atUserIds) ? pObj.atUserIds : null);

    const ruleUserIds = normalizeStringArray(ruleAtUserIds);
    const userIds = msgUserIdsSrc !== null
        ? (msgUserIdsSrc.length === 0 ? [] : mergeUnique(normalizeStringArray(msgUserIdsSrc), ruleUserIds))
        : ruleUserIds;

    let isAtAll = ruleIsAtAll === true;
    if (typeof pAt.isAtAll === 'boolean') isAtAll = pAt.isAtAll;
    else if (typeof pObj.isAtAll === 'boolean') isAtAll = pObj.isAtAll;

    // Validate IDs against strict syntax (prevents `<at id=...>` tag/markdown injection & `all` bypass)
    const safeUserIds = [];
    for (const uid of userIds) {
        if (uid.toLowerCase() === 'all') {
            continue; // `all` must be controlled solely via `isAtAll: true`
        }
        if (!FEISHU_USERID_RE.test(uid)) {
            throw makeError('webhook.send (feishu): invalid userId in atUserIds', 400, -32602);
        }
        safeUserIds.push(uid);
    }

    return { userIds: safeUserIds, isAtAll };
}

function formatFallbackMarkdown(type, payload) {
    if (payload === null || payload === undefined) return `[${type || 'notification'}]`;
    if (typeof payload !== 'object') return String(payload);
    const json = JSON.stringify(payload, null, 2);
    return `\`\`\`json\n${json}\n\`\`\``;
}

/**
 * Adapt SOLO notification/webhook payload into a Feishu custom robot JSON body, injecting
 * top-level `timestamp` (epoch seconds) and `sign` when `secret` is provided.
 *
 * Supports:
 *   - Explicit `msg_type` (or `msgtype` alias): 'interactive' | 'text' | 'post' | 'share_chat'
 *   - Shorthand Markdown / generic `{ title, text }` / `{ subject, content }` / arbitrary JSON →
 *     auto-rendered as a Feishu `interactive` card with a `markdown` element.
 */
function buildFeishuBody({ payload, type, secret, sentAt, atUserIds, isAtAll }) {
    const pObj = (payload && typeof payload === 'object' && !Array.isArray(payload))
        ? payload
        : (payload === undefined || payload === null ? {} : { text: typeof payload === 'string' ? payload : JSON.stringify(payload) });

    const rawType = pObj.msg_type !== undefined ? pObj.msg_type : pObj.msgtype;
    // Allow shorthand `msg_type: 'markdown'` to map seamlessly onto Feishu `interactive` markdown card
    const normalizedType = rawType === 'markdown' ? 'interactive' : rawType;
    if (normalizedType !== undefined && (typeof normalizedType !== 'string' || !ALLOWED_MSG_TYPES.has(normalizedType))) {
        throw makeError(
            `webhook.send (feishu): unsupported msg_type "${String(rawType)}" (allowed: interactive, text, post, share_chat, markdown)`,
            400,
            -32602
        );
    }

    const msgType = normalizedType || 'interactive';
    const mentions = resolveFeishuAt({ ruleAtUserIds: atUserIds, ruleIsAtAll: isAtAll, payload: pObj });
    let body;

    if (msgType === 'interactive') {
        if (pObj.card && typeof pObj.card === 'object' && !Array.isArray(pObj.card)) {
            body = { msg_type: 'interactive', card: cloneSafe(pObj.card) };
        } else {
            const md = (pObj.markdown && typeof pObj.markdown === 'object' && !Array.isArray(pObj.markdown)) ? pObj.markdown : null;
            const title = String((md && md.title) || pObj.title || pObj.subject || `[${type || 'notification'}]`).slice(0, 128);
            let content;
            if (md && typeof md.text === 'string' && md.text.length > 0) {
                content = md.text;
            } else if (typeof pObj.text === 'string' && pObj.text.length > 0) {
                content = pObj.text;
            } else if (typeof pObj.content === 'string' && pObj.content.length > 0) {
                content = pObj.content;
            } else {
                content = formatFallbackMarkdown(type, payload);
            }

            const atTags = [];
            for (const uid of mentions.userIds) {
                const tag = `<at id=${uid}></at>`;
                if (!content.includes(tag)) atTags.push(tag);
            }
            if (mentions.isAtAll && !content.includes('<at id=all></at>')) {
                atTags.push('<at id=all></at>');
            }
            if (atTags.length > 0) {
                content = `${content}\n${atTags.join(' ')}`;
            }

            body = {
                msg_type: 'interactive',
                card: {
                    config: { wide_screen_mode: true },
                    header: {
                        title: { tag: 'plain_text', content: title },
                    },
                    elements: [
                        { tag: 'markdown', content },
                    ],
                },
            };
        }
    } else if (msgType === 'text') {
        const contentObj = (pObj.content && typeof pObj.content === 'object' && !Array.isArray(pObj.content)) ? pObj.content : null;
        let text = (contentObj && typeof contentObj.text === 'string')
            ? contentObj.text
            : (typeof pObj.text === 'string' ? pObj.text : (typeof pObj.content === 'string' ? pObj.content : ''));
        if (!text) {
            throw makeError('webhook.send (feishu): content.text is required for msg_type="text"', 400, -32602);
        }
        const atTags = [];
        for (const uid of mentions.userIds) {
            const tag = `<at user_id="${uid}"></at>`;
            if (!text.includes(tag)) atTags.push(tag);
        }
        if (mentions.isAtAll && !text.includes('<at user_id="all"></at>')) {
            atTags.push('<at user_id="all"></at>');
        }
        if (atTags.length > 0) {
            text = `${text}\n${atTags.join(' ')}`;
        }
        body = { msg_type: 'text', content: { text } };
    } else if (msgType === 'post') {
        const contentObj = (pObj.content && typeof pObj.content === 'object' && !Array.isArray(pObj.content)) ? pObj.content : null;
        const postObj = (contentObj && contentObj.post && typeof contentObj.post === 'object' && !Array.isArray(contentObj.post))
            ? contentObj.post
            : ((pObj.post && typeof pObj.post === 'object' && !Array.isArray(pObj.post)) ? pObj.post : null);
        if (!postObj) {
            throw makeError('webhook.send (feishu): content.post object is required for msg_type="post"', 400, -32602);
        }
        body = { msg_type: 'post', content: { post: cloneSafe(postObj) } };
    } else {
        // msg_type === 'share_chat'
        const contentObj = (pObj.content && typeof pObj.content === 'object' && !Array.isArray(pObj.content)) ? pObj.content : pObj;
        const shareChatId = typeof contentObj.share_chat_id === 'string' ? contentObj.share_chat_id.trim() : '';
        if (!shareChatId) {
            throw makeError('webhook.send (feishu): content.share_chat_id is required for msg_type="share_chat"', 400, -32602);
        }
        body = { msg_type: 'share_chat', content: { share_chat_id: shareChatId } };
    }

    const trimmedSecret = (typeof secret === 'string') ? secret.trim() : '';
    if (trimmedSecret) {
        const timestampSec = String(Math.floor(sentAt / 1000));
        body = {
            timestamp: timestampSec,
            sign: computeFeishuSign(trimmedSecret, timestampSec),
            ...body,
        };
    }

    return body;
}

/**
 * Parse Feishu / Lark robot response and map business codes onto BOTH `httpStatus` and
 * standard JSON-RPC `code`. Supports both v2 (`code` / `msg`) and legacy (`StatusCode` / `StatusMessage`).
 */
function parseFeishuResponse(statusCode, rawBody, sentAt) {
    if (statusCode >= 300 && statusCode < 400) {
        throw makeError(`webhook.send (feishu): unexpected redirect HTTP ${statusCode}`, 502);
    }
    if (statusCode >= 500) {
        throw makeError(`webhook.send (feishu): upstream responded HTTP ${statusCode}`, statusCode);
    }
    if (statusCode === 408) {
        throw makeError('webhook.send (feishu): upstream request timeout (HTTP 408)', 408, -32007);
    }
    if (statusCode === 429) {
        throw makeError('webhook.send (feishu): upstream rate limited (HTTP 429)', 429, -32029);
    }
    if (statusCode < 200 || statusCode >= 300) {
        const rpcCode = statusCode === 401 ? -32001 : statusCode === 403 ? -32003 : -32602;
        throw makeError(`webhook.send (feishu): upstream responded HTTP ${statusCode}`, statusCode, rpcCode);
    }

    let parsed;
    try {
        parsed = JSON.parse(rawBody);
    } catch (_) {
        throw makeError('webhook.send (feishu): upstream returned invalid JSON', 502);
    }
    if (!parsed || typeof parsed !== 'object') {
        throw makeError('webhook.send (feishu): upstream returned empty JSON', 502);
    }

    const codeNum = typeof parsed.code === 'number'
        ? parsed.code
        : (typeof parsed.StatusCode === 'number' ? parsed.StatusCode : null);

    if (codeNum === null) {
        throw makeError('webhook.send (feishu): upstream response missing numeric code', 502);
    }

    if (codeNum === 0) {
        return {
            success: true,
            status: 200,
            provider: 'feishu',
            messageId: `fs-${sentAt}`,
        };
    }

    const errmsg = String(parsed.msg || parsed.StatusMessage || 'unknown error').slice(0, MAX_ERRMSG_LEN);
    const msg = `webhook.send (feishu): code=${codeNum} ${errmsg}`;

    if (codeNum === 11232 || codeNum === 99991400) {
        // Rate limit exceeded — transient, retryable (NOTE: 9499 is Bad Request → permanent 400/-32602)
        throw makeError(msg, 429, -32029);
    }
    if (codeNum === -1) {
        // System busy — transient, retryable
        throw makeError(msg, 502);
    }
    if (codeNum === 19001) {
        // Invalid webhook token / bot does not exist — permanent
        throw makeError(msg, 401, -32001);
    }
    if (codeNum === 19021 || codeNum === 19022 || codeNum === 19024) {
        // Signature / IP whitelist / keyword rejection — permanent
        throw makeError(msg, 403, -32003);
    }
    // Other client/payload errors — permanent
    throw makeError(msg, 400, -32602);
}

module.exports = {
    FEISHU_ALLOWED_HOSTS,
    FEISHU_PATH_RE,
    ALLOWED_MSG_TYPES,
    validateFeishuTarget,
    computeFeishuSign,
    buildFeishuBody,
    parseFeishuResponse,
};
