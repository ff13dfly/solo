/**
 * Outbound webhook channel — gateway is the OUTBOUND adapter layer (ingress is the
 * inbound mirror). Targets are machines (third-party callbacks, chat-ops bots), so
 * the URL comes from the caller (notification rule params / nexus sentinel profile),
 * never from a user profile.
 *
 * Authenticity: when a `secret` is configured the JSON body is signed with
 * HMAC-SHA256 → `X-Solo-Signature: sha256=<hex>` (+ `X-Solo-Timestamp`), the same
 * scheme third parties use to verify, mirroring ingress's API-key trust direction.
 *
 * SSRF note: URLs are admin-configured (notification.config.set / sentinel update
 * are permit-gated), not end-user input. Plain-IP loopback targets are still
 * refused as a guardrail — internal services talk via the Router, never via
 * gateway webhooks.
 */
const http = require('http');
const https = require('https');
const dns = require('dns');
const crypto = require('crypto');
const { URL } = require('url');
const clock = require('../../../library/clock');
const { redactUrl, redactUrlsInText } = require('../../../library/logger');
const { isInternalOrReservedHost: sharedIsInternalOrReservedHost } = require('../../../library/ssrf');
const {
    validateDingtalkTarget,
    buildSignedPath: buildDingtalkSignedPath,
    buildDingtalkBody,
    parseDingtalkResponse,
} = require('./webhook-dingtalk');
const {
    validateWecomTarget,
    buildWecomBody,
    parseWecomResponse,
} = require('./webhook-wecom');
const {
    validateFeishuTarget,
    buildFeishuBody,
    parseFeishuResponse,
} = require('./webhook-feishu');

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_SOLO_HOPS = 3;
const PATTERNS_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IPV4_LOOPBACK_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const URL_FORBIDDEN_CHARS_RE = /[\r\n\t\x00-\x1f\x7f]/;

function clampTimeoutMs(val) {
    if (val === undefined || val === null) return DEFAULT_TIMEOUT_MS;
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return DEFAULT_TIMEOUT_MS;
    return Math.min(Math.max(Math.trunc(val), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

function clientError(message, httpStatus = 400, code = -32602) {
    const err = new Error(message);
    err.httpStatus = httpStatus;
    err.code = code;
    return err;
}

function normalizeHostname(hostname) {
    if (!hostname || typeof hostname !== 'string') return '';
    let h = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    if (!h) return '';

    // Unwrap IPv4-mapped IPv6 (dotted-quad or canonical hex from WHATWG URL parser)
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

/**
 * Narrow loopback check for Cross-Box Bridge (`target: 'solo'`) on `/jsonrpc`.
 * Matches ONLY localhost / 127.0.0.0/8 / ::1 (including IPv4-mapped loopback).
 * NEVER matches 0.0.0.0, ::, *.localhost, cloud metadata (169.254.*, 100.100.100.200,
 * metadata.google.internal), or RFC1918 LAN ranges.
 */
function isLoopbackHost(hostname) {
    const h = normalizeHostname(hostname);
    if (!h) return false;
    if (h === 'localhost' || h === '::1' || /^(?:0+:){7}0*1$/.test(h)) return true;
    if (IPV4_LOOPBACK_RE.test(h)) return true;
    return false;
}

function isInternalOrReservedHost(hostname) {
    const h = normalizeHostname(hostname);
    if (!h) return true;
    return sharedIsInternalOrReservedHost(h);
}

// Test/dev escape hatch: e2e harnesses and the dev mock listener ARE loopback
// targets. Default stays fail-closed for production posture.
const ALLOW_LOOPBACK = process.env.WEBHOOK_ALLOW_LOOPBACK === '1';

function mapSoloIngressErrorStatus(errorMsg) {
    const msg = String(errorMsg || '');
    if (/invalid api key/i.test(msg)) return 401;
    if (/source disabled/i.test(msg)) return 403;
    if (/event not delivered/i.test(msg)) return 502;
    return 400;
}

function send({ url, payload, type, targetId, secret, timeoutMs, target: targetMode, meta, idempotencyKey, atMobiles, atUserIds, isAtAll }) {
    return new Promise((resolve, reject) => {
        if (typeof url !== 'string' || url.length === 0 || url !== url.trim() || URL_FORBIDDEN_CHARS_RE.test(url)) {
            return reject(clientError('webhook.send: invalid url (must be a clean URL without surrounding whitespace or control characters)'));
        }
        let target;
        try {
            target = new URL(url);
        } catch (_) {
            const safePrefix = redactUrl(String(url)).split(/[?#]/)[0].slice(0, 64);
            return reject(clientError(`webhook.send: invalid url "${safePrefix}"`));
        }
        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
            return reject(clientError(`webhook.send: unsupported protocol "${target.protocol}"`));
        }

        const mode = targetMode || 'webhook';
        if (mode !== 'webhook' && mode !== 'solo' && mode !== 'dingtalk' && mode !== 'wecom' && mode !== 'feishu') {
            return reject(clientError(`webhook.send: unsupported target "${mode}" (expected 'webhook', 'solo', 'dingtalk', 'wecom', or 'feishu')`));
        }

        const effTimeoutMs = clampTimeoutMs(timeoutMs);
        const sentAt = clock.now();
        let body;
        let headers;
        let requestPath = target.pathname + (target.search || '');
        let requestId = null;

        if (mode === 'dingtalk') {
            try {
                validateDingtalkTarget(target, {
                    allowLoopback: ALLOW_LOOPBACK,
                    isLoopbackHost,
                });
                const dingtalkPayload = buildDingtalkBody({ payload, type, atMobiles, atUserIds, isAtAll });
                body = JSON.stringify(dingtalkPayload);
                requestPath = buildDingtalkSignedPath(target, secret, sentAt);
            } catch (err) {
                return reject(err);
            }
            headers = {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            };
        } else if (mode === 'wecom') {
            try {
                validateWecomTarget(target, {
                    allowLoopback: ALLOW_LOOPBACK,
                    isLoopbackHost,
                });
                const wecomPayload = buildWecomBody({ payload, type, atMobiles, atUserIds, isAtAll });
                body = JSON.stringify(wecomPayload);
            } catch (err) {
                return reject(err);
            }
            headers = {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            };
        } else if (mode === 'feishu') {
            try {
                validateFeishuTarget(target, {
                    allowLoopback: ALLOW_LOOPBACK,
                    isLoopbackHost,
                });
                const feishuPayload = buildFeishuBody({ payload, type, secret, sentAt, atUserIds, isAtAll });
                body = JSON.stringify(feishuPayload);
            } catch (err) {
                return reject(err);
            }
            headers = {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            };
        } else if (mode === 'solo') {
            if (target.pathname !== '/jsonrpc') {
                return reject(clientError(`webhook.send (solo): target url path must be '/jsonrpc', got '${target.pathname}'`));
            }
            if (!secret || typeof secret !== 'string' || !secret.trim()) {
                return reject(clientError('webhook.send (solo): secret (peer ingress source API key) is required'));
            }
            if (!ALLOW_LOOPBACK && isInternalOrReservedHost(target.hostname) && !isLoopbackHost(target.hostname)) {
                return reject(clientError('webhook.send: internal or reserved targets are not allowed'));
            }
            if (meta !== undefined && (typeof meta !== 'object' || meta === null || Array.isArray(meta))) {
                return reject(clientError('webhook.send (solo): meta must be an object'));
            }
            const inHop = (meta && meta.hop !== undefined) ? meta.hop : 0;
            if (!Number.isInteger(inHop) || inHop < 0) {
                return reject(clientError('webhook.send (solo): meta.hop must be a non-negative integer'));
            }
            if (inHop >= MAX_SOLO_HOPS) {
                return reject(clientError(`webhook.send (solo): federation hop limit reached (hop=${inHop}, max=${MAX_SOLO_HOPS})`));
            }

            const nextMeta = { ...(meta || {}), hop: inHop + 1 };
            if (type && nextMeta.type === undefined) nextMeta.type = type;
            if (targetId && nextMeta.targetId === undefined) nextMeta.targetId = targetId;

            if (idempotencyKey !== undefined && idempotencyKey !== null && String(idempotencyKey).length > 0) {
                const rawKey = String(idempotencyKey);
                if (PATTERNS_ID_RE.test(rawKey)) {
                    requestId = rawKey;
                } else {
                    requestId = 'idem_' + crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 32);
                    nextMeta.idempotency_key = rawKey;
                }
            } else {
                requestId = `brg_${sentAt}_${crypto.randomBytes(6).toString('hex')}`;
            }

            const data = (payload && typeof payload === 'object' && !Array.isArray(payload))
                ? payload
                : (payload === undefined || payload === null ? {} : { value: payload });

            body = JSON.stringify({
                jsonrpc: '2.0',
                id: requestId,
                method: 'ingress.ingest',
                params: {
                    request_id: requestId,
                    data,
                    meta: nextMeta,
                },
            });
            headers = {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                'Authorization': `ApiKey ${secret.trim()}`,
                'X-Solo-Timestamp': String(sentAt),
            };
        } else {
            if (isInternalOrReservedHost(target.hostname) && !(ALLOW_LOOPBACK && isLoopbackHost(target.hostname))) {
                return reject(clientError('webhook.send: loopback targets are not allowed (internal calls go via the Router)'));
            }
            body = JSON.stringify({ type: type || 'notification', targetId: targetId || null, payload: payload || {}, sent_at: sentAt });
            headers = {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
                'X-Solo-Timestamp': String(sentAt),
            };
            if (secret) {
                headers['X-Solo-Signature'] = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
            }
        }

        const safeLookup = (hostname, opts, cb) => {
            const callback = typeof opts === 'function' ? opts : cb;
            const options  = typeof opts === 'object' && opts !== null ? opts : {};
            dns.lookup(hostname, options, (err, address, family) => {
                if (err) return callback(err);
                const checkIp = (ip) => {
                    if (ALLOW_LOOPBACK && isLoopbackHost(ip)) return true;
                    if (mode === 'solo' && isLoopbackHost(ip)) return true;
                    return !isInternalOrReservedHost(ip);
                };
                if (Array.isArray(address)) {
                    for (const entry of address) {
                        if (!checkIp(entry && entry.address)) {
                            return callback(clientError(`webhook.send: resolved IP for "${hostname}" is internal or reserved`));
                        }
                    }
                } else if (!checkIp(address)) {
                    return callback(clientError(`webhook.send: resolved IP for "${hostname}" is internal or reserved`));
                }
                return callback(null, address, family);
            });
        };

        const client = target.protocol === 'https:' ? https : http;
        const req = client.request({
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: requestPath,
            method: 'POST',
            timeout: effTimeoutMs,
            headers,
            lookup: safeLookup,
        }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size <= MAX_RESPONSE_BYTES) chunks.push(c);   // SAFE: bounded
            });
            res.on('end', () => {
                if (mode === 'dingtalk') {
                    try {
                        const rawBody = Buffer.concat(chunks).toString('utf8');
                        return resolve(parseDingtalkResponse(res.statusCode, rawBody, sentAt));
                    } catch (err) {
                        return reject(err);
                    }
                }
                if (mode === 'wecom') {
                    try {
                        const rawBody = Buffer.concat(chunks).toString('utf8');
                        return resolve(parseWecomResponse(res.statusCode, rawBody, sentAt));
                    } catch (err) {
                        return reject(err);
                    }
                }
                if (mode === 'feishu') {
                    try {
                        const rawBody = Buffer.concat(chunks).toString('utf8');
                        return resolve(parseFeishuResponse(res.statusCode, rawBody, sentAt));
                    } catch (err) {
                        return reject(err);
                    }
                }
                if (mode === 'solo') {
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        const err = new Error(`solo bridge target responded ${res.statusCode}`);
                        err.httpStatus = res.statusCode;
                        return reject(err);
                    }
                    let rpc;
                    try {
                        rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    } catch (_) {
                        const err = new Error('webhook.send (solo): peer returned invalid JSON');
                        err.httpStatus = 502;
                        return reject(err);
                    }
                    if (!rpc || typeof rpc !== 'object') {
                        const err = new Error('webhook.send (solo): empty JSON-RPC envelope from peer');
                        err.httpStatus = 502;
                        return reject(err);
                    }
                    if (rpc.error) {
                        const code = rpc.error.code;
                        const err = new Error(`webhook.send (solo): peer RPC error (${code}): ${rpc.error.message || 'unknown'}`);
                        err.httpStatus = (code === -32600 || code === -32601 || code === -32602) ? 400
                            : code === -32001 ? 401
                            : code === -32003 ? 403
                            : 502;
                        return reject(err);
                    }
                    const r = rpc.result;
                    if (!r || typeof r !== 'object') {
                        const err = new Error('webhook.send (solo): missing result in peer JSON-RPC response');
                        err.httpStatus = 502;
                        return reject(err);
                    }
                    if (r.ok === true) {
                        const resolvedId = r.request_id || requestId;
                        return resolve({
                            success: true,
                            status: 200,
                            provider: 'solo',
                            messageId: resolvedId,
                            requestId: resolvedId,
                            duplicate: r.duplicate === true,
                            ...(typeof r.stream === 'string' ? { stream: r.stream } : {}),
                        });
                    }
                    if (r.ok === false && Array.isArray(r.violations)) {
                        const resolvedId = r.request_id || requestId;
                        return resolve({
                            success: false,
                            held: true,
                            status: 422,
                            provider: 'solo',
                            messageId: resolvedId,
                            requestId: resolvedId,
                            error: r.error || 'dataSchema violation — held for human review',
                            violations: r.violations,
                        });
                    }
                    const err = new Error(`webhook.send (solo): peer ingress rejected delivery: ${r.error || 'unknown error'}`);
                    err.httpStatus = mapSoloIngressErrorStatus(r.error);
                    return reject(err);
                }

                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve({ success: true, status: res.statusCode, provider: 'webhook', messageId: `wh-${sentAt}` });
                } else {
                    const err = new Error(`webhook target responded ${res.statusCode}`);
                    err.httpStatus = res.statusCode;
                    reject(err);
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error(`webhook.send: timed out after ${effTimeoutMs}ms`)));
        req.on('error', (e) => {
            if (e) {
                if (typeof e.message === 'string') {
                    const safeMsg = redactUrlsInText(e.message);
                    if (safeMsg !== e.message) e.message = safeMsg;
                }
                if (typeof e.stack === 'string') {
                    const safeStack = redactUrlsInText(e.stack);
                    if (safeStack !== e.stack) e.stack = safeStack;
                }
            }
            reject(e);
        });
        req.write(body);
        req.end();
    });
}

module.exports = { send, isInternalOrReservedHost, isLoopbackHost, normalizeHostname };
