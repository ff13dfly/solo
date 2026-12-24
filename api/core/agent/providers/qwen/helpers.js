/**
 * Shared pure helpers for Qwen & multimodal providers:
 *   - Image URI normalization (public http/https URLs, data:image/* URIs, Buffers, bare Base64 with MIME sniff)
 *   - Multi-image input collection (`image` + `images[]` with per-image & aggregate byte caps)
 *   - Linear-time resilient JSON extraction (strips `<think>...</think>` blocks and markdown fences)
 *   - DashScope OpenAI-compatible response text & token usage extraction
 */

const { isInternalOrReservedHost } = require('../../../../library/ssrf');

const MAX_IMAGES_PER_REQUEST = 16;
const MAX_URL_LENGTH = 4096;
const MAX_SINGLE_IMAGE_CHARS = 10 * 1024 * 1024;  // 10MB base64 per image
const MAX_TOTAL_IMAGE_CHARS = 24 * 1024 * 1024;   // 24MB aggregate base64 per request
const MAX_UNWRAP_DEPTH = 2;

const SAFE_IMAGE_MIME_RE = /^image\/(jpeg|jpg|png|webp|gif|bmp|avif|tiff)$/i;
const SAFE_DATA_IMAGE_HEADER_RE = /^data:(image\/(jpeg|jpg|png|webp|gif|bmp|avif|tiff));base64$/i;
const INVALID_B64_CHARS_RE = /[^A-Za-z0-9+/=\s]/;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function sanitizeMimeType(mimeType, fallback = 'image/jpeg') {
    const raw = String(mimeType || '').trim().toLowerCase();
    if (SAFE_IMAGE_MIME_RE.test(raw)) {
        return raw === 'image/jpg' ? 'image/jpeg' : raw;
    }
    return fallback;
}

function detectMimeFromBuffer(buf, fallback = 'image/jpeg') {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return fallback;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
    if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    return fallback;
}

function detectMimeFromBase64(b64, fallback = 'image/jpeg') {
    if (typeof b64 !== 'string' || !b64) return fallback;
    if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
    if (b64.startsWith('/9j/')) return 'image/jpeg';
    if (b64.startsWith('UklGR')) return 'image/webp';
    if (b64.startsWith('R0lGOD')) return 'image/gif';
    return fallback;
}

function assertBase64Payload(rawPayload, context = 'image payload') {
    if (typeof rawPayload !== 'string' || !rawPayload) {
        throw new Error(`Invalid ${context}: empty base64 payload`);
    }
    if (rawPayload.length > MAX_SINGLE_IMAGE_CHARS) {
        throw new Error(`Invalid ${context}: exceeds maximum size of ${MAX_SINGLE_IMAGE_CHARS} chars`);
    }
    if (INVALID_B64_CHARS_RE.test(rawPayload)) {
        throw new Error(`Invalid ${context}: contains non-base64 characters`);
    }
    const clean = rawPayload.replace(/\s+/g, '');
    if (!clean) {
        throw new Error(`Invalid ${context}: empty base64 payload`);
    }
    if (clean.length > MAX_SINGLE_IMAGE_CHARS) {
        throw new Error(`Invalid ${context}: exceeds maximum size of ${MAX_SINGLE_IMAGE_CHARS} chars`);
    }
    if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
        throw new Error(`Invalid ${context}: malformed base64 encoding`);
    }
    return clean;
}

/**
 * Normalize a single image input into a public HTTP(S) URL or `data:image/<mime>;base64,...` URI.
 * Rejects non-http(s)/non-image URI schemes, internal/reserved hosts (SSRF defense),
 * embedded URL credentials, non-base64 garbage, and oversized payloads.
 */
function normalizeImageUri(raw, mimeType, depth = 0) {
    if (raw === null || raw === undefined) return null;
    if (depth > MAX_UNWRAP_DEPTH) {
        throw new Error('Invalid image input: nested object exceeds maximum depth');
    }

    if (Buffer.isBuffer(raw)) {
        if (raw.length === 0) return null;
        if (raw.length * 4 / 3 > MAX_SINGLE_IMAGE_CHARS) {
            throw new Error(`Invalid image buffer: exceeds maximum size`);
        }
        const mime = mimeType ? sanitizeMimeType(mimeType) : detectMimeFromBuffer(raw);
        return `data:${mime};base64,${raw.toString('base64')}`;
    }

    if (typeof raw === 'object') {
        const inner = raw.url ?? raw.data ?? raw.image;
        return normalizeImageUri(inner, raw.mimeType || mimeType, depth + 1);
    }

    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    if (/^https?:\/\//i.test(trimmed)) {
        if (trimmed.length > MAX_URL_LENGTH) {
            throw new Error(`Invalid image URL: exceeds maximum length of ${MAX_URL_LENGTH} chars`);
        }
        if (/[\r\n\x00-\x1f\x7f]/.test(trimmed)) {
            throw new Error('Invalid image URL: contains control characters');
        }
        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch (_) {
            throw new Error('Invalid image URL');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`Unsupported image URL scheme: ${parsed.protocol}`);
        }
        if (parsed.username || parsed.password) {
            throw new Error('Invalid image URL: embedded credentials are not allowed');
        }
        if (isInternalOrReservedHost(parsed.hostname)) {
            throw new Error('Invalid image URL: internal or reserved host is not allowed');
        }
        return trimmed;
    }

    if (/^data:/i.test(trimmed)) {
        const commaIdx = trimmed.indexOf(',');
        const header = commaIdx !== -1 ? trimmed.slice(0, commaIdx) : '';
        const bodyRaw = commaIdx !== -1 ? trimmed.slice(commaIdx + 1) : '';
        const headerMatch = header.match(SAFE_DATA_IMAGE_HEADER_RE);
        if (!headerMatch) {
            throw new Error('Invalid image Data URI: only base64-encoded image/* Data URIs are allowed');
        }
        const cleanBody = assertBase64Payload(bodyRaw, 'image Data URI');
        return `data:${sanitizeMimeType(headerMatch[1])};base64,${cleanBody}`;
    }

    if (URI_SCHEME_RE.test(trimmed)) {
        throw new Error('Unsupported image URI scheme');
    }

    const cleanB64 = assertBase64Payload(trimmed, 'base64 image');
    const mime = mimeType ? sanitizeMimeType(mimeType) : detectMimeFromBase64(cleanB64);
    return `data:${mime};base64,${cleanB64}`;
}

/**
 * Normalize a single image input into `{ data: rawBase64, mimeType }` (for Gemini/Ollama inline inputs).
 * Rejects URLs, non-image Data URIs, non-base64 payloads, deep nesting, and oversized payloads.
 */
function normalizeInlineImage(raw, mimeType, depth = 0) {
    if (raw === null || raw === undefined) return null;
    if (depth > MAX_UNWRAP_DEPTH) {
        throw new Error('Invalid image input: nested object exceeds maximum depth');
    }

    if (Buffer.isBuffer(raw)) {
        if (raw.length === 0) return null;
        if (raw.length * 4 / 3 > MAX_SINGLE_IMAGE_CHARS) {
            throw new Error('Invalid image buffer: exceeds maximum size');
        }
        const mime = mimeType ? sanitizeMimeType(mimeType) : detectMimeFromBuffer(raw);
        return { data: raw.toString('base64'), mimeType: mime };
    }

    if (typeof raw === 'object') {
        const inner = raw.data ?? raw.image ?? raw.url;
        return normalizeInlineImage(inner, raw.mimeType || mimeType, depth + 1);
    }

    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    if (/^data:/i.test(trimmed)) {
        const commaIdx = trimmed.indexOf(',');
        const header = commaIdx !== -1 ? trimmed.slice(0, commaIdx) : '';
        const bodyRaw = commaIdx !== -1 ? trimmed.slice(commaIdx + 1) : '';
        const headerMatch = header.match(SAFE_DATA_IMAGE_HEADER_RE);
        if (!headerMatch) {
            throw new Error('Invalid image Data URI: only base64-encoded image/* Data URIs are allowed');
        }
        const cleanBody = assertBase64Payload(bodyRaw, 'image Data URI');
        return {
            data: cleanBody,
            mimeType: sanitizeMimeType(headerMatch[1]),
        };
    }

    if (URI_SCHEME_RE.test(trimmed)) {
        throw new Error('Inline image input requires base64 or Data URI (URLs are not supported for inlineData)');
    }

    const cleanB64 = assertBase64Payload(trimmed, 'base64 image');
    const mime = mimeType ? sanitizeMimeType(mimeType) : detectMimeFromBase64(cleanB64);
    return { data: cleanB64, mimeType: mime };
}

/**
 * Collect and normalize `image` + `images[]` into a bounded list of image URIs.
 */
function collectImageInputs({ image, images, mimeType, maxImages = MAX_IMAGES_PER_REQUEST } = {}) {
    const out = [];
    let totalChars = 0;
    const cap = Math.max(1, Math.min(MAX_IMAGES_PER_REQUEST, Math.trunc(Number(maxImages) || MAX_IMAGES_PER_REQUEST)));
    const pushOne = (item) => {
        if (out.length >= cap) return;
        const uri = normalizeImageUri(item, mimeType);
        if (!uri) return;
        totalChars += uri.length;
        if (totalChars > MAX_TOTAL_IMAGE_CHARS) {
            throw new Error(`Total image payload exceeds maximum limit of ${MAX_TOTAL_IMAGE_CHARS} chars`);
        }
        out.push(uri);
    };
    if (image !== undefined && image !== null) pushOne(image);
    if (Array.isArray(images)) {
        for (const img of images) {
            if (out.length >= cap) break;
            pushOne(img);
        }
    }
    return out;
}

/**
 * Collect and normalize `image` + `images[]` into `{ data, mimeType }[]` for inlineData providers.
 */
function collectInlineImageInputs({ image, images, mimeType, maxImages = MAX_IMAGES_PER_REQUEST } = {}) {
    const out = [];
    let totalChars = 0;
    const cap = Math.max(1, Math.min(MAX_IMAGES_PER_REQUEST, Math.trunc(Number(maxImages) || MAX_IMAGES_PER_REQUEST)));
    const pushOne = (item) => {
        if (out.length >= cap) return;
        const inline = normalizeInlineImage(item, mimeType);
        if (!inline) return;
        totalChars += inline.data.length;
        if (totalChars > MAX_TOTAL_IMAGE_CHARS) {
            throw new Error(`Total image payload exceeds maximum limit of ${MAX_TOTAL_IMAGE_CHARS} chars`);
        }
        out.push(inline);
    };
    if (image !== undefined && image !== null) pushOne(image);
    if (Array.isArray(images)) {
        for (const img of images) {
            if (out.length >= cap) break;
            pushOne(img);
        }
    }
    return out;
}

/**
 * Strip `<think>...</think>` reasoning blocks in linear O(n) time (no catastrophic backtracking).
 * Also handles truncated unclosed `<think>...` and leading orphan `...reasoning...</think>`.
 */
function stripThinkBlocks(input) {
    if (typeof input !== 'string' || !input) return '';
    const lower = input.toLowerCase();
    const openTag = '<think>';
    const closeTag = '</think>';

    // Handle leading orphan closing tag (prompt-prefilled `<think>` omitted from output)
    let startPos = 0;
    const firstOpen = lower.indexOf(openTag);
    const firstClose = lower.indexOf(closeTag);
    if (firstClose !== -1 && (firstOpen === -1 || firstClose < firstOpen)) {
        startPos = firstClose + closeTag.length;
    }

    let out = '';
    let pos = startPos;
    while (pos < input.length) {
        const openIdx = lower.indexOf(openTag, pos);
        if (openIdx === -1) {
            out += input.slice(pos);
            break;
        }
        out += input.slice(pos, openIdx);
        const closeIdx = lower.indexOf(closeTag, openIdx + openTag.length);
        if (closeIdx === -1) {
            // Unclosed <think> block (e.g. truncated reasoning): drop trailing reasoning
            break;
        }
        pos = closeIdx + closeTag.length;
    }
    return out;
}

/**
 * Resiliently extract a JSON object or array from LLM output.
 * Strips `<think>...</think>` reasoning blocks (linear time) and markdown code fences before parsing.
 */
function extractJsonObject(rawText) {
    if (typeof rawText !== 'string') return null;
    const cleaned = stripThinkBlocks(rawText)
        .replace(/```(?:json)?\s*/gi, '')
        .replace(/```/g, '')
        .trim();

    if (!cleaned) return null;

    try {
        const direct = JSON.parse(cleaned);
        if (direct && typeof direct === 'object') return direct;
    } catch (_) { }

    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    const firstBracket = cleaned.indexOf('[');
    const lastBracket = cleaned.lastIndexOf(']');

    const candidates = [];
    if (firstBrace !== -1 && lastBrace > firstBrace) {
        candidates.push({ start: firstBrace, text: cleaned.slice(firstBrace, lastBrace + 1) });
    }
    if (firstBracket !== -1 && lastBracket > firstBracket) {
        candidates.push({ start: firstBracket, text: cleaned.slice(firstBracket, lastBracket + 1) });
    }
    candidates.sort((a, b) => a.start - b.start);

    for (const c of candidates) {
        try {
            const parsed = JSON.parse(c.text);
            if (parsed && typeof parsed === 'object') return parsed;
        } catch (_) { }
    }
    return null;
}

/**
 * Extract plain text from either an OpenAI-compatible response (`choices[0].message.content`)
 * or a DashScope native response (`output.choices[0].message.content`).
 */
function extractCompatContent(response) {
    const choice = response?.choices?.[0] || response?.output?.choices?.[0];
    if (!choice) return null;
    const content = choice.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
            .join('');
    }
    return '';
}

/**
 * Normalize token usage from OpenAI-compatible (`prompt_tokens`/`completion_tokens`)
 * or DashScope native (`input_tokens`/`output_tokens`) responses.
 */
function extractCompatUsage(response) {
    const u = response?.usage;
    if (!u || typeof u !== 'object') return null;
    const inputTokens = Number(u.prompt_tokens ?? u.input_tokens) || 0;
    const outputTokens = Number(u.completion_tokens ?? u.output_tokens) || 0;
    const totalTokens = Number(u.total_tokens) || (inputTokens + outputTokens);
    return { inputTokens, outputTokens, totalTokens };
}

module.exports = {
    MAX_IMAGES_PER_REQUEST,
    MAX_URL_LENGTH,
    MAX_SINGLE_IMAGE_CHARS,
    MAX_TOTAL_IMAGE_CHARS,
    sanitizeMimeType,
    detectMimeFromBuffer,
    detectMimeFromBase64,
    normalizeImageUri,
    normalizeInlineImage,
    collectImageInputs,
    collectInlineImageInputs,
    stripThinkBlocks,
    extractJsonObject,
    extractCompatContent,
    extractCompatUsage,
};
