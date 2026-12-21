/**
 * Production Gemini Image 3 / 2.5 REST Client & Post-Processor (`api/core/agent/lib/geminiImageClient.js`)
 *
 * Zero-dependency implementation supporting:
 *   1. `imageConfig`: `aspectRatio` ('1:1' | '4:5' | '3:4' | '2:3' | '9:16' | '5:4' | '4:3' | '3:2' | '16:9' | '21:9')
 *      and `imageSize` ('1K' | '2K' | '4K'), plus `responseModalities` ('IMAGE' | ['TEXT', 'IMAGE']).
 *   2. Short model alias mapping (`gemini-3.1-flash-image` -> `gemini-3.1-flash-image-preview`,
 *      `gemini-3-pro-image` -> `gemini-3-pro-image-preview`, etc.), automatic HTTP 400 `imageSize`
 *      strip-and-retry (sticky across `n > 1`), and optional HTTP 404 fallback to `gemini-2.5-flash-image`.
 *   3. Multi-image reference inputs (`image`, `images[]`, `mask`) with Data-URI / magic-byte MIME detection
 *      (preserving PNG alpha / WebP / JPEG instead of hardcoding `image/jpeg`) and strict size caps.
 *   4. Configurable `postProcess`: `'none'` (default: lossless original model pixels, zero grey border or
 *      800x800 downscale), `'pad_800'`, or `'white_square'` with customizable `background` (default `#FFFFFF`).
 *   5. Outbound HTTP/HTTPS proxy tunneling (`GEMINI_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY`, honoring `NO_PROXY`)
 *      via Node built-in `http` + `tls` CONNECT — zero external npm dependencies required.
 */

const http = require('http');
const https = require('https');
const tls = require('tls');
const jsonrpc = require('../handlers/jsonrpc');

const GEMINI_API_HOST = 'generativelanguage.googleapis.com';
const DEFAULT_TIMEOUT_MS = 95000;
const MAX_RESPONSE_BYTES = 30 * 1024 * 1024; // 30 MiB cap per generateContent call
const MAX_INPUT_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_INPUT_B64_CHARS = Math.ceil((MAX_INPUT_IMAGE_BYTES * 4) / 3) + 256;
const SHARP_MAX_INPUT_PIXELS = 67108864; // 64 megapixels (~8192x8192) pixel-bomb guard
const MAX_REF_IMAGES = 6;
const MAX_CANDIDATES_N = 4;

const VALID_ASPECT_RATIOS = new Set(['1:1', '4:5', '3:4', '2:3', '9:16', '5:4', '4:3', '3:2', '16:9', '21:9']);
const VALID_IMAGE_SIZES = new Set(['1K', '2K', '4K']);
const VALID_POST_PROCESS = new Set(['none', 'pad_800', 'white_square']);

const GEMINI_IMAGE_ALIASES = Object.freeze({
    'gemini-3.1-flash-image':      'gemini-3.1-flash-image-preview',
    'gemini-3-pro-image':          'gemini-3-pro-image-preview',
    'gemini-3.1-flash-lite-image': 'gemini-3.1-flash-lite-image-preview',
    'gemini-nano-banana-2.1':      'gemini-3.1-flash-image-preview',
});

function stripGeminiPrefix(rawModel, fallback = 'gemini-2.5-flash-image') {
    const cleaned = String(rawModel || '').trim().replace(/^gemini[/:]/i, '').trim();
    if (!cleaned || cleaned.toLowerCase() === 'gemini') return fallback;
    if (!/^[A-Za-z0-9._-]+$/.test(cleaned)) {
        throw jsonrpc.INVALID_PARAMS(`Invalid Gemini model identifier: "${cleaned}"`);
    }
    return cleaned;
}

function resolveCandidateModels(rawModel, { allowModelFallback = true } = {}) {
    const base = stripGeminiPrefix(rawModel, 'gemini-2.5-flash-image');
    const primary = Object.prototype.hasOwnProperty.call(GEMINI_IMAGE_ALIASES, base)
        ? GEMINI_IMAGE_ALIASES[base]
        : base;
    const candidates = [primary];
    if (base !== primary) candidates.push(base);
    if (allowModelFallback !== false && !candidates.includes('gemini-2.5-flash-image')) {
        candidates.push('gemini-2.5-flash-image');
    }
    return { requestedModel: base, primaryModel: primary, candidates };
}

function sniffMimeType(buf, fallback = 'image/png') {
    if (!Buffer.isBuffer(buf) || buf.length < 12) return fallback;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (
        buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
        && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) {
        return 'image/webp';
    }
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
    return fallback;
}

function parseImageDimensionsFromHeader(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 24) return { width: null, height: null };
    // PNG IHDR
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // JPEG SOF markers (stops at SOS 0xDA; skips standalone length-less markers)
    if (buf[0] === 0xff && buf[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 < buf.length) {
            if (buf[offset] !== 0xff) { offset += 1; continue; }
            const marker = buf[offset + 1];
            if (marker === 0xff) { offset += 1; continue; }
            if (marker === 0xda || marker === 0xd9) break;
            if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
                offset += 2;
                continue;
            }
            const segLen = buf.readUInt16BE(offset + 2);
            if (segLen < 2) break;
            if (
                (marker >= 0xc0 && marker <= 0xc3)
                || (marker >= 0xc5 && marker <= 0xc7)
                || (marker >= 0xc9 && marker <= 0xcb)
                || (marker >= 0xcd && marker <= 0xcf)
            ) {
                return {
                    height: buf.readUInt16BE(offset + 5),
                    width: buf.readUInt16BE(offset + 7),
                };
            }
            offset += 2 + segLen;
        }
    }
    // WebP VP8X / VP8L
    if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP' && buf.length >= 30) {
        const chunk = buf.slice(12, 16).toString('ascii');
        if (chunk === 'VP8X') {
            return {
                width: 1 + buf.readUIntLE(24, 3),
                height: 1 + buf.readUIntLE(27, 3),
            };
        }
        if (chunk === 'VP8L') {
            const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
            return {
                width: 1 + (((b1 & 0x3f) << 8) | b0),
                height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
            };
        }
    }
    return { width: null, height: null };
}

async function detectImageDimensions(buf) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) return { width: null, height: null };
    const fromHdr = parseImageDimensionsFromHeader(buf);
    if (fromHdr.width && fromHdr.height) return fromHdr;
    try {
        const sharp = require('sharp');
        const meta = await sharp(buf, { limitInputPixels: SHARP_MAX_INPUT_PIXELS }).metadata();
        return { width: meta.width || null, height: meta.height || null };
    } catch (_) {
        return { width: null, height: null };
    }
}

function normalizeInputImagePart(rawItem, explicitMime = null) {
    if (!rawItem) return null;
    if (Buffer.isBuffer(rawItem)) {
        if (rawItem.length > MAX_INPUT_IMAGE_BYTES) {
            throw jsonrpc.INVALID_PARAMS(`Input reference image exceeds ${MAX_INPUT_IMAGE_BYTES} bytes limit`);
        }
        const mime = explicitMime || sniffMimeType(rawItem, 'image/png');
        return { inline_data: { mime_type: mime, data: rawItem.toString('base64') } };
    }
    let dataStr = '';
    let itemMime = explicitMime || null;
    if (typeof rawItem === 'string') {
        dataStr = rawItem.trim();
    } else if (typeof rawItem === 'object') {
        if (rawItem.url) {
            throw jsonrpc.INVALID_PARAMS('images[].url is not accepted directly; pass assetId, sourceAssetId, or base64 data');
        }
        if (Buffer.isBuffer(rawItem.buffer)) {
            if (rawItem.buffer.length > MAX_INPUT_IMAGE_BYTES) {
                throw jsonrpc.INVALID_PARAMS(`Input reference image exceeds ${MAX_INPUT_IMAGE_BYTES} bytes limit`);
            }
            const mime = rawItem.mimeType || explicitMime || sniffMimeType(rawItem.buffer, 'image/png');
            return { inline_data: { mime_type: mime, data: rawItem.buffer.toString('base64') } };
        }
        dataStr = String(rawItem.data || rawItem.image || '').trim();
        if (typeof rawItem.mimeType === 'string' && rawItem.mimeType.trim()) {
            itemMime = rawItem.mimeType.trim();
        }
    }
    if (!dataStr) return null;

    let cleanB64 = dataStr;
    if (dataStr.startsWith('data:')) {
        const sepIdx = dataStr.indexOf(';base64,');
        if (sepIdx > 5 && sepIdx < 128) {
            const headerMime = dataStr.slice(5, sepIdx).trim().toLowerCase();
            if (!itemMime && /^image\/[a-z0-9.+-]+$/.test(headerMime)) {
                itemMime = headerMime;
            }
            cleanB64 = dataStr.slice(sepIdx + 8).trim();
        }
    }
    if (cleanB64.length > MAX_INPUT_B64_CHARS) {
        throw jsonrpc.INVALID_PARAMS(`Input reference image Base64 exceeds maximum size limit`);
    }
    const sampleBuf = Buffer.from(cleanB64.slice(0, 64), 'base64');
    const resolvedMime = itemMime || sniffMimeType(sampleBuf, 'image/jpeg');
    return {
        inline_data: {
            mime_type: resolvedMime,
            data: cleanB64,
        },
    };
}

function parseBackgroundRgb(bg) {
    if (!bg) return { r: 255, g: 255, b: 255 };
    if (
        typeof bg === 'object'
        && Number.isFinite(bg.r)
        && Number.isFinite(bg.g)
        && Number.isFinite(bg.b)
    ) {
        return {
            r: Math.max(0, Math.min(255, Math.round(bg.r))),
            g: Math.max(0, Math.min(255, Math.round(bg.g))),
            b: Math.max(0, Math.min(255, Math.round(bg.b))),
        };
    }
    if (typeof bg === 'string') {
        const hex = bg.trim().replace(/^#/, '');
        if (/^[0-9a-fA-F]{6}$/.test(hex)) {
            return {
                r: parseInt(hex.slice(0, 2), 16),
                g: parseInt(hex.slice(2, 4), 16),
                b: parseInt(hex.slice(4, 6), 16),
            };
        }
        if (/^[0-9a-fA-F]{3}$/.test(hex)) {
            return {
                r: parseInt(hex[0] + hex[0], 16),
                g: parseInt(hex[1] + hex[1], 16),
                b: parseInt(hex[2] + hex[2], 16),
            };
        }
    }
    throw jsonrpc.INVALID_PARAMS('background must be a hex color (#RRGGBB) or finite { r, g, b } object');
}

async function applyPostProcess(rawBuf, rawMime, { postProcess = 'none', background = '#FFFFFF', targetSize = null } = {}) {
    const mode = postProcess || 'none';
    if (!VALID_POST_PROCESS.has(mode)) {
        throw jsonrpc.INVALID_PARAMS(`postProcess must be one of: ${Array.from(VALID_POST_PROCESS).join(', ')}`);
    }
    if (mode === 'none') {
        const dims = await detectImageDimensions(rawBuf);
        return {
            buffer: rawBuf,
            mimeType: rawMime || sniffMimeType(rawBuf, 'image/png'),
            width: dims.width,
            height: dims.height,
        };
    }

    const bg = parseBackgroundRgb(background);
    const defaultSide = mode === 'pad_800' ? 800 : 1600;
    const rawSide = (targetSize !== undefined && targetSize !== null) ? Number(targetSize) : defaultSide;
    if (!Number.isFinite(rawSide) || rawSide < 64 || rawSide > 4096) {
        throw jsonrpc.INVALID_PARAMS('targetSize must be a number between 64 and 4096');
    }
    const side = Math.max(256, Math.min(4096, Math.trunc(rawSide)));

    let sharp;
    try {
        sharp = require('sharp');
    } catch (_) {
        throw jsonrpc.INTERNAL_ERROR('sharp image processor is unavailable on this node');
    }

    try {
        const sharpOpts = { limitInputPixels: SHARP_MAX_INPUT_PIXELS };
        let workingBuf = rawBuf;
        try {
            workingBuf = await sharp(rawBuf, sharpOpts).trim({ threshold: 15 }).toBuffer();
        } catch (_) {
            // Uniform solid-color image cannot be trimmed cleanly — keep full image buffer
            workingBuf = rawBuf;
        }
        const { width, height } = await sharp(workingBuf, sharpOpts).metadata();
        const pad = Math.round(Math.max(width || side, height || side) * 0.08);
        const finalBuf = await sharp(workingBuf, sharpOpts)
            .extend({ top: pad, bottom: pad, left: pad, right: pad, background: bg })
            .resize(side, side, { fit: 'contain', background: bg })
            .sharpen({ sigma: 0.8, m1: 1.5, m2: 2.0 })
            .jpeg({ quality: 92 })
            .toBuffer();
        return {
            buffer: finalBuf,
            mimeType: 'image/jpeg',
            width: side,
            height: side,
        };
    } catch (err) {
        if (err && Number.isInteger(err.code)) throw err;
        throw jsonrpc.INVALID_PARAMS(`Image post-processing failed: ${err.message}`);
    }
}

function shouldBypassProxy(hostname, noProxyEnv) {
    const raw = String(noProxyEnv || process.env.NO_PROXY || process.env.no_proxy || '').trim();
    if (!raw) return false;
    const h = String(hostname || '').toLowerCase();
    for (const token of raw.split(',')) {
        const pat = token.trim().toLowerCase();
        if (!pat) continue;
        if (pat === '*') return true;
        const cleanPat = pat.replace(/^\./, '');
        if (h === cleanPat || h.endsWith(`.${cleanPat}`)) return true;
    }
    return false;
}

function normalizeGeminiBaseUrl(raw) {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') {
        throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL configuration');
    }
    if (/[\x00-\x1f\x7f]/.test(raw)) {
        throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL configuration');
    }
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/[?#\\]/.test(trimmed)) {
        throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL configuration: query, hash, and backslashes are not allowed');
    }
    const schemeSep = trimmed.indexOf('://');
    if (schemeSep > 0) {
        const authority = trimmed.slice(schemeSep + 3).split('/')[0];
        if (authority.includes('@')) {
            throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL configuration: embedded credentials are not supported');
        }
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch (_) {
        throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL configuration');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL protocol: must be http or https');
    }
    if (parsed.username || parsed.password) {
        throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL configuration: embedded credentials are not supported');
    }
    if (parsed.search || parsed.hash) {
        throw jsonrpc.INTERNAL_ERROR('Invalid GEMINI_BASE_URL configuration: query and hash are not allowed');
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
}

function resolveGeminiBaseUrl(config = {}, explicitBaseUrl = '') {
    const candidates = [explicitBaseUrl, config && config.geminiBaseUrl, process.env.GEMINI_BASE_URL];
    for (const candidate of candidates) {
        const normalized = normalizeGeminiBaseUrl(candidate);
        if (normalized) return normalized;
    }
    return '';
}

function resolveOutboundProxyUrl(config = {}, targetHostname = GEMINI_API_HOST) {
    if (shouldBypassProxy(targetHostname, config.noProxy)) return '';
    const candidates = [
        config.geminiProxy,
        process.env.GEMINI_PROXY,
        process.env.HTTPS_PROXY,
        process.env.https_proxy,
        process.env.HTTP_PROXY,
        process.env.http_proxy,
    ];
    for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) {
            let u;
            try {
                u = new URL(c.trim());
            } catch (_) {
                throw jsonrpc.INTERNAL_ERROR('Invalid outbound proxy URL configuration');
            }
            if (u.protocol === 'http:' || u.protocol === 'https:') {
                return u.toString();
            }
        }
    }
    return '';
}

function postJsonViaConnectProxy(targetUrlStr, proxyUrlStr, headers, bodyBuffer, timeoutMs) {
    const targetUrl = new URL(targetUrlStr);
    let proxyUrl;
    try {
        proxyUrl = new URL(proxyUrlStr);
    } catch (_) {
        return Promise.reject(jsonrpc.INTERNAL_ERROR('Invalid outbound proxy URL configuration'));
    }
    const targetPort = Number(targetUrl.port) || 443;
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
    const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
        let settled = false;
        let connectReq = null;
        let rawTunnelSocket = null;
        let tlsSocket = null;
        let innerReq = null;

        const destroyAll = () => {
            if (innerReq) { try { innerReq.destroy(); } catch (_) {} }
            if (tlsSocket) { try { tlsSocket.destroy(); } catch (_) {} }
            if (rawTunnelSocket) { try { rawTunnelSocket.destroy(); } catch (_) {} }
            if (connectReq) { try { connectReq.destroy(); } catch (_) {} }
        };

        const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
                destroyAll();
                reject(err);
            } else {
                resolve(val);
            }
        };

        const timer = setTimeout(() => {
            const err = new Error(`Gemini proxy request timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            finish(err);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        const connectHeaders = {
            Host: `${targetUrl.hostname}:${targetPort}`,
        };
        if (proxyUrl.username || proxyUrl.password) {
            const creds = `${decodeURIComponent(proxyUrl.username || '')}:${decodeURIComponent(proxyUrl.password || '')}`;
            connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(creds).toString('base64')}`;
        }

        connectReq = proxyTransport.request({
            hostname: proxyUrl.hostname,
            port: proxyPort,
            method: 'CONNECT',
            path: `${targetUrl.hostname}:${targetPort}`,
            headers: connectHeaders,
        });

        connectReq.on('connect', (res, socket, head) => {
            rawTunnelSocket = socket;
            if (res.statusCode !== 200) {
                finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
                return;
            }
            if (head && head.length > 0) {
                socket.unshift(head);
            }
            tlsSocket = tls.connect({
                socket,
                servername: targetUrl.hostname,
            });
            tlsSocket.on('error', (err) => finish(err));

            innerReq = https.request({
                hostname: targetUrl.hostname,
                port: targetPort,
                path: targetUrl.pathname + (targetUrl.search || ''),
                method: 'POST',
                headers: {
                    ...headers,
                    'Content-Length': bodyBuffer.length,
                },
                createConnection: () => tlsSocket,
            }, (httpRes) => {
                const chunks = [];
                let total = 0;
                httpRes.on('data', (chunk) => {
                    total += chunk.length;
                    if (total > MAX_RESPONSE_BYTES) {
                        finish(new Error(`Gemini response exceeded ${MAX_RESPONSE_BYTES} bytes cap`));
                        return;
                    }
                    chunks.push(chunk);
                });
                httpRes.on('end', () => {
                    const rawText = Buffer.concat(chunks).toString('utf8');
                    let parsed = null;
                    try { parsed = JSON.parse(rawText); } catch (_) { parsed = { raw: rawText.slice(0, 400) }; }
                    finish(null, { status: httpRes.statusCode || 0, json: parsed });
                });
                httpRes.on('error', (err) => finish(err));
            });
            innerReq.on('error', (err) => finish(err));
            innerReq.write(bodyBuffer);
            innerReq.end();
        });

        connectReq.on('error', (err) => finish(err));
        connectReq.end();
    });
}

function postJsonDirect(targetUrlStr, headers, bodyBuffer, timeoutMs) {
    const targetUrl = new URL(targetUrlStr);
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
                try { req.destroy(); } catch (_) {}
                reject(err);
            } else {
                resolve(val);
            }
        };

        const req = transport.request({
            protocol: targetUrl.protocol,
            hostname: targetUrl.hostname,
            port: targetUrl.port ? Number(targetUrl.port) : (isHttps ? 443 : 80),
            path: targetUrl.pathname + (targetUrl.search || ''),
            method: 'POST',
            headers: {
                ...headers,
                'Content-Length': bodyBuffer.length,
            },
        }, (res) => {
            const chunks = [];
            let total = 0;
            res.on('data', (chunk) => {
                total += chunk.length;
                if (total > MAX_RESPONSE_BYTES) {
                    finish(new Error(`Gemini response exceeded ${MAX_RESPONSE_BYTES} bytes cap`));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => {
                const rawText = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try { parsed = JSON.parse(rawText); } catch (_) { parsed = { raw: rawText.slice(0, 400) }; }
                finish(null, { status: res.statusCode || 0, json: parsed });
            });
            res.on('error', (err) => finish(err));
        });

        const timer = setTimeout(() => {
            const err = new Error(`Gemini request timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            finish(err);
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        req.on('error', (err) => finish(err));
        req.write(bodyBuffer);
        req.end();
    });
}

async function callGeminiGenerateContent({
    apiKey,
    apiBaseUrl = '',
    apiModel,
    parts,
    generationConfig,
    serializedBody = null,
    config = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
    if (!apiKey || typeof apiKey !== 'string') {
        throw jsonrpc.INTERNAL_ERROR('GEMINI_API_KEY is not configured');
    }
    const base = resolveGeminiBaseUrl(config, apiBaseUrl) || `https://${GEMINI_API_HOST}`;
    const url = `${base}/v1beta/models/${encodeURIComponent(apiModel)}:generateContent`;
    const bodyStr = serializedBody || JSON.stringify({
        contents: [{ parts }],
        generationConfig,
    });
    const headers = {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
    };

    if (typeof config.fetchFn === 'function') {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        try {
            const res = await config.fetchFn(url, {
                method: 'POST',
                headers,
                body: bodyStr,
                redirect: 'error',
                signal: controller.signal,
            });
            const text = await res.text();
            if (text.length > MAX_RESPONSE_BYTES) {
                throw new Error(`Gemini response exceeded ${MAX_RESPONSE_BYTES} bytes cap`);
            }
            let parsed = null;
            try { parsed = JSON.parse(text); } catch (_) { parsed = { raw: text.slice(0, 400) }; }
            return { status: res.status, json: parsed };
        } finally {
            clearTimeout(timer);
        }
    }

    const bodyBuf = Buffer.from(bodyStr, 'utf8');
    const parsedTarget = new URL(url);
    const targetHost = parsedTarget.hostname;
    const proxyUrl = resolveOutboundProxyUrl(config, targetHost);
    if (proxyUrl && parsedTarget.protocol === 'https:') {
        return postJsonViaConnectProxy(url, proxyUrl, headers, bodyBuf, timeoutMs);
    }
    return postJsonDirect(url, headers, bodyBuf, timeoutMs);
}

function buildGenerationConfig({ aspectRatio, imageSize, responseModalities }) {
    if (aspectRatio !== undefined && aspectRatio !== null && aspectRatio !== '') {
        if (typeof aspectRatio !== 'string' || !VALID_ASPECT_RATIOS.has(aspectRatio)) {
            throw jsonrpc.INVALID_PARAMS(`aspectRatio must be one of: ${Array.from(VALID_ASPECT_RATIOS).join(', ')}`);
        }
    }
    if (imageSize !== undefined && imageSize !== null && imageSize !== '') {
        if (typeof imageSize !== 'string' || !VALID_IMAGE_SIZES.has(imageSize)) {
            throw jsonrpc.INVALID_PARAMS(`imageSize must be one of: ${Array.from(VALID_IMAGE_SIZES).join(', ')}`);
        }
    }
    let modalities = ['IMAGE'];
    if (Array.isArray(responseModalities) && responseModalities.length > 0) {
        const clean = responseModalities.map((m) => String(m || '').toUpperCase()).filter((m) => m === 'IMAGE' || m === 'TEXT');
        if (!clean.includes('IMAGE')) {
            throw jsonrpc.INVALID_PARAMS('responseModalities must include "IMAGE"');
        }
        modalities = Array.from(new Set(clean));
    }

    const imageConfig = {};
    if (aspectRatio) imageConfig.aspectRatio = aspectRatio;
    if (imageSize) imageConfig.imageSize = imageSize;

    const generationConfig = { responseModalities: modalities };
    if (Object.keys(imageConfig).length > 0) {
        generationConfig.imageConfig = imageConfig;
    }
    return generationConfig;
}

/**
 * Run 1..N image generation / editing calls against Gemini `v1beta` with automatic
 * short-alias expansion, sticky HTTP 400 `imageSize` strip-and-retry, and post-processing.
 */
async function runGeminiImageGeneration({
    config = {},
    prompt,
    model,
    image,
    mimeType,
    images,
    mask,
    aspectRatio,
    imageSize,
    responseModalities,
    n = 1,
    postProcess = 'none',
    background = '#FFFFFF',
    targetSize = null,
    allowModelFallback = true,
}) {
    const numN = n === undefined || n === null ? 1 : Number(n);
    if (!Number.isInteger(numN) || numN < 1 || numN > MAX_CANDIDATES_N) {
        throw jsonrpc.INVALID_PARAMS(`n must be an integer between 1 and ${MAX_CANDIDATES_N}`);
    }
    const count = numN;

    let activeGenCfg = buildGenerationConfig({ aspectRatio, imageSize, responseModalities });
    const { requestedModel, candidates } = resolveCandidateModels(model, { allowModelFallback });

    const inputParts = [{ text: prompt }];
    const refList = [];
    if (image !== undefined && image !== null && image !== '') {
        const p = normalizeInputImagePart(image, mimeType || null);
        if (p) refList.push(p);
    }
    if (Array.isArray(images)) {
        if (images.length > MAX_REF_IMAGES) {
            throw jsonrpc.INVALID_PARAMS(`images exceeds maximum reference count of ${MAX_REF_IMAGES}`);
        }
        for (const item of images) {
            const p = normalizeInputImagePart(item, null);
            if (p) refList.push(p);
        }
    }
    if (refList.length > MAX_REF_IMAGES) {
        throw jsonrpc.INVALID_PARAMS(`Total reference images exceeds maximum count of ${MAX_REF_IMAGES}`);
    }
    if (mask !== undefined && mask !== null && mask !== '') {
        const mp = normalizeInputImagePart(mask, null);
        if (mp) refList.push(mp);
    }
    inputParts.push(...refList);

    const timeoutMs = Number(config.geminiImageTimeoutMs || process.env.GEMINI_IMAGE_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
    const apiBaseUrl = resolveGeminiBaseUrl(config) || `https://${GEMINI_API_HOST}`;

    const generated = [];
    let totalPromptTokens = 0;
    let totalCandidateTokens = 0;
    let activeCandidates = [...candidates];
    let effectiveModel = activeCandidates[0];
    let strippedImageSize = false;
    let cachedBodyStr = JSON.stringify({ contents: [{ parts: inputParts }], generationConfig: activeGenCfg });
    let lastErrorMsg = null;

    for (let idx = 0; idx < count; idx++) {
        let callRes = null;
        let usedModel = activeCandidates[0];

        for (let cIdx = 0; cIdx < activeCandidates.length; cIdx++) {
            const candModel = activeCandidates[cIdx];
            usedModel = candModel;
            callRes = await callGeminiGenerateContent({
                apiKey: config.geminiApiKey,
                apiBaseUrl,
                apiModel: candModel,
                parts: inputParts,
                generationConfig: activeGenCfg,
                serializedBody: cachedBodyStr,
                config,
                timeoutMs,
            });

            // Sticky fallback when lightweight/preview model rejects imageConfig.imageSize with 400
            if (callRes.status === 400 && activeGenCfg.imageConfig && activeGenCfg.imageConfig.imageSize) {
                const retryCfg = { responseModalities: activeGenCfg.responseModalities };
                if (activeGenCfg.imageConfig.aspectRatio) {
                    retryCfg.imageConfig = { aspectRatio: activeGenCfg.imageConfig.aspectRatio };
                }
                activeGenCfg = retryCfg;
                strippedImageSize = true;
                cachedBodyStr = JSON.stringify({ contents: [{ parts: inputParts }], generationConfig: activeGenCfg });
                callRes = await callGeminiGenerateContent({
                    apiKey: config.geminiApiKey,
                    apiBaseUrl,
                    apiModel: candModel,
                    parts: inputParts,
                    generationConfig: activeGenCfg,
                    serializedBody: cachedBodyStr,
                    config,
                    timeoutMs,
                });
            }

            if (callRes.status === 404) {
                continue;
            }
            // Pin resolved working candidate list so subsequent n>1 iterations skip known-404 models!
            if (cIdx > 0 && callRes.status >= 200 && callRes.status < 300) {
                activeCandidates = activeCandidates.slice(cIdx);
            }
            break;
        }

        if (!callRes || callRes.status < 200 || callRes.status >= 300) {
            const status = callRes ? callRes.status : 0;
            const errDetail = (callRes && callRes.json && (callRes.json.error?.message || JSON.stringify(callRes.json))) || 'Unknown Gemini error';
            const cleanMsg = `Gemini HTTP ${status}: ${String(errDetail).slice(0, 300)}`;
            // Abort immediately on non-transient / rate-limit / upstream errors instead of hammering n times
            if (status === 429 || status === 502 || status === 503 || status === 504) {
                throw jsonrpc.RETRY_LATER(cleanMsg, { retryable: true, retryAfter: 3000, status });
            }
            if (status === 400) {
                throw jsonrpc.INVALID_PARAMS(cleanMsg);
            }
            if (status === 401 || status === 403) {
                throw jsonrpc.INTERNAL_ERROR(cleanMsg);
            }
            lastErrorMsg = cleanMsg;
            break;
        }

        effectiveModel = usedModel;
        const usage = callRes.json && callRes.json.usageMetadata;
        if (usage) {
            totalPromptTokens += Number(usage.promptTokenCount || 0);
            totalCandidateTokens += Number(usage.candidatesTokenCount || 0);
        }

        let extractedInTurn = false;
        const respCandidates = (callRes.json && callRes.json.candidates) || [];
        for (const c of respCandidates) {
            const cParts = (c && c.content && c.content.parts) || [];
            for (const p of cParts) {
                const inline = p && (p.inlineData || p.inline_data);
                if (inline && inline.data) {
                    const rawBuf = Buffer.from(inline.data, 'base64');
                    const rawMime = inline.mimeType || inline.mime_type || sniffMimeType(rawBuf, 'image/png');
                    const processed = await applyPostProcess(rawBuf, rawMime, { postProcess, background, targetSize });
                    generated.push(processed);
                    extractedInTurn = true;
                    break;
                }
            }
            if (extractedInTurn) break;
        }

        if (!extractedInTurn) {
            lastErrorMsg = 'No image inlineData returned in Gemini response';
        }
    }

    if (generated.length === 0) {
        throw jsonrpc.INTERNAL_ERROR(lastErrorMsg || 'Gemini image generation returned no images');
    }

    return {
        requestedModel,
        effectiveModel,
        strippedImageSize,
        items: generated,
        usage: {
            inputTokens: totalPromptTokens,
            outputTokens: totalCandidateTokens,
            totalTokens: totalPromptTokens + totalCandidateTokens,
        },
    };
}

module.exports = {
    VALID_ASPECT_RATIOS,
    VALID_IMAGE_SIZES,
    VALID_POST_PROCESS,
    GEMINI_IMAGE_ALIASES,
    stripGeminiPrefix,
    resolveCandidateModels,
    sniffMimeType,
    detectImageDimensions,
    normalizeInputImagePart,
    applyPostProcess,
    normalizeGeminiBaseUrl,
    resolveGeminiBaseUrl,
    resolveOutboundProxyUrl,
    callGeminiGenerateContent,
    runGeminiImageGeneration,
};
