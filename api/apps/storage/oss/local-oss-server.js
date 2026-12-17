/**
 * apps/storage/oss/local-oss-server.js — single-file, disk-backed OSS emulator.
 *
 * @why  Lets the storage service run the SAME OSS code path in dev/test as in
 *       prod: driver-local talks to this server exactly as driver-aliyun talks
 *       to real Aliyun OSS. It is NOT a Solo microservice — it has no Router
 *       auth, no introspection, no services.json entry. The storage service
 *       MOUNTS it in-process (apps/storage/index.js) when provider=local, so
 *       the default config needs no second process and no second port; it can
 *       still run standalone (deploy/local-oss.js) for a shared/external store.
 *
 * @model  Objects live at `${root}/${key}` (key opaque, '/'-separated → nested
 *         dirs). The key comes from apps/storage/oss/keying.js, which is
 *         byte-identical to filestore's 2/2/2 layout, so pointing `root` at the
 *         existing uploads/assets dir is a zero-copy cutover. Per-object
 *         content-type/etag live in a sibling `${root}/.meta/<key>.json` and
 *         derived thumbnails in `${root}/.cache/thumb/` so the object tree
 *         itself stays pristine (both `.meta` and `.cache` are blocked
 *         case-insensitively from direct access and skipped by list()).
 *
 * @auth   Two independent grants, mirroring real OSS:
 *           1. SDK calls (driver-local) send `Authorization: Bearer <secret>`.
 *           2. Browser/direct calls use a presigned query (?Expires&Signature),
 *              validated via apps/storage/oss/presign.js (shared canonical).
 *         Unsigned GET is refused unless publicRead=true — so the storage
 *         IDOR hole (B3/SOLO-SEC-004) stays CLOSED by default.
 *
 * @routes (bucket-scoped; key may contain '/')
 *   PUT    /<bucket>/<key>           upload (signed-PUT or Bearer); body = bytes
 *   GET    /<bucket>/<key>           download (?x-oss-process=image/resize,...)
 *   HEAD   /<bucket>/<key>           metadata only (mirrors GET process/ETag/Cache-Control)
 *   DELETE /<bucket>/<key>           idempotent delete (204 even if absent)
 *   GET    /<bucket>?list&prefix&max&cursor   list objects (Bearer)
 *   POST   /<bucket>?delete          batch delete {keys:[...]} (Bearer)
 *   GET    /                         health probe
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const presign = require('./presign');

let sharp;
try { sharp = require('sharp'); } catch (_) { sharp = null; }

const MIME = Object.assign(Object.create(null), {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.bmp': 'image/bmp', '.pdf': 'application/pdf', '.json': 'application/json',
    '.txt': 'text/plain', '.csv': 'text/csv', '.mp4': 'video/mp4',
    '.bin': 'application/octet-stream',
});

const FORMAT_MIME = Object.assign(Object.create(null), {
    jpg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
});

const FIT_MAP = Object.assign(Object.create(null), {
    lfit: 'inside',
    mfit: 'outside',
    fill: 'cover',
    pad: 'contain',
    fixed: 'fill',
});

const ALLOWED_INPUT_RASTER_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'heif', 'tiff']);
const RESERVED_SIDECAR_DIRS = new Set(['.meta', '.cache']);
const MAX_PROCESS_SPEC_LEN = 256;
const MAX_PROCESS_ACTIONS = 8;
const DEFAULT_MAX_IMAGE_DIM = 4096;
const DEFAULT_MAX_INPUT_PIXELS = 64 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_PROCESS = 4;
const DEFAULT_PUBLIC_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const DEFAULT_PRIVATE_MAX_AGE_SEC = 3600;
const DEFAULT_THUMB_CACHE_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_THUMB_CACHE_MAX_ENTRIES = 4000;
const DEFAULT_THUMB_TOUCH_INTERVAL_MS = 60 * 1000;
const STALE_TMP_MAX_AGE_MS = 10 * 60 * 1000;
const THUMB_MAGIC_PREFIX = 'STC1:';

function mimeFromExt(key) {
    return MIME[path.extname(key).toLowerCase()] || 'application/octet-stream';
}

function ctEqual(a, b) {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    if (x.length !== y.length) return false;
    return crypto.timingSafeEqual(x, y);
}

const ACTIVE_CONTENT_RE = /^(image\/svg\+xml|text\/html|text\/xml|text\/xsl|text\/javascript|application\/xhtml\+xml|application\/xml|application\/javascript|application\/x-javascript|multipart\/x-mixed-replace|[a-z0-9.+-]+\/[a-z0-9.+-]*\+xml)/i;

function normalizeTopSegment(seg) {
    return String(seg).toLowerCase().replace(/[. ]+$/, '');
}

/**
 * Resolve an object key to an absolute path inside `root`, or null if the key
 * would escape root (path traversal) or enter reserved sidecar directories
 * (`.meta`, `.cache`, case-insensitive for APFS/NTFS). Keys legitimately contain '/'.
 */
function safeResolve(root, key) {
    if (typeof key !== 'string' || !key || key.includes('\0') || key.includes('\\')) return null;
    const segs = key.split('/');
    if (segs.some((s) => s === '..' || s === '.' || s === '')) return null;
    if (RESERVED_SIDECAR_DIRS.has(normalizeTopSegment(segs[0]))) return null;
    const base = path.resolve(root);
    const resolved = path.resolve(base, key);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
    return resolved;
}

function sha256Hex(str, len = 24) {
    return crypto.createHash('sha256').update(str).digest('hex').slice(0, len);
}

function positiveIntOr(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(1, Math.floor(n));
}

function nonNegIntOr(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.floor(n);
}

function computeBaseEtag(meta, st) {
    if (meta && typeof meta.etag === 'string' && meta.etag.trim()) {
        return meta.etag.trim();
    }
    return `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
}

function appendEtagSuffix(etag, suffix) {
    const m = String(etag).match(/^(W\/)?"([^"]+)"$/);
    if (m) return `${m[1] || ''}"${m[2]}-${suffix}"`;
    return `"${String(etag).replace(/"/g, '')}-${suffix}"`;
}

/**
 * RFC 9110 §13.1.2 weak ETag comparison for If-None-Match.
 */
function etagMatches(ifNoneMatchHeader, currentEtag) {
    if (!ifNoneMatchHeader || !currentEtag) return false;
    const raw = String(ifNoneMatchHeader).trim();
    if (!raw) return false;
    if (raw === '*') return true;
    const norm = (t) => t.trim().replace(/^W\//, '');
    const target = norm(currentEtag);
    if (!target) return false;
    const tags = raw.split(',');
    for (const tag of tags) {
        if (norm(tag) === target) return true;
    }
    return false;
}

function isNotModifiedSince(ifModifiedSinceHeader, mtimeMs) {
    if (!ifModifiedSinceHeader) return false;
    const imsMs = Date.parse(String(ifModifiedSinceHeader));
    if (!Number.isFinite(imsMs)) return false;
    return Math.floor(mtimeMs / 1000) <= Math.floor(imsMs / 1000);
}

function resolveCacheControl({ isUnsignedPublic, signature, expires, now, publicCacheControl, privateMaxAgeSec }) {
    if (isUnsignedPublic) {
        return publicCacheControl === false ? null : publicCacheControl;
    }
    if (privateMaxAgeSec === false) return null;
    let maxAge = privateMaxAgeSec;
    if (signature && Number.isFinite(expires) && expires > 0) {
        const remaining = Math.floor(expires - now() / 1000);
        maxAge = Math.max(0, Math.min(privateMaxAgeSec, remaining));
    }
    return `private, max-age=${maxAge}`;
}

function looksLikeMarkup(buf) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
    const head = buf.subarray(0, Math.min(256, buf.length)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    return head.startsWith('<');
}

/**
 * Parse and canonicalize an Aliyun-style `x-oss-process` spec (after `image/`).
 * Supports chained actions separated by `/`:
 *   - `resize,w_<N>,h_<N>,m_<mode>,q_<Q>,limit_<0|1>`
 *   - `quality,q_<Q>` / `quality,Q_<Q>`
 *   - `format,<webp|png|jpg|jpeg>`
 *   - `auto-orient,<0|1>`
 *
 * Returns null if sharp is unavailable, content is active/non-image, or no
 * supported resize/format operation is present.
 */
function parseProcessSpec(rawSpec, sourceContentType, opts = {}) {
    if (!sharp || !rawSpec || typeof rawSpec !== 'string') return null;
    if (rawSpec.length > MAX_PROCESS_SPEC_LEN) return null;
    const ct = typeof sourceContentType === 'string' ? sourceContentType.trim().toLowerCase() : '';
    if (ct && ACTIVE_CONTENT_RE.test(ct)) return null;
    if (ct && !ct.startsWith('image/')) return null;

    const maxDim = positiveIntOr(opts.maxImageDim, DEFAULT_MAX_IMAGE_DIM);
    const actions = rawSpec.split('/').filter(Boolean);
    if (actions.length === 0 || actions.length > MAX_PROCESS_ACTIONS) return null;

    let width;
    let height;
    let mode = 'lfit';
    let limit;
    let quality = 82;
    let format = null;
    let autoOrient = false;

    for (const action of actions) {
        const parts = action.split(',');
        const name = parts[0];
        if (name === 'resize') {
            for (const op of parts.slice(1)) {
                const i = op.indexOf('_');
                const k = i === -1 ? op : op.slice(0, i);
                const v = i === -1 ? '' : op.slice(i + 1);
                if (k === 'w') {
                    const n = parseInt(v, 10);
                    if (Number.isFinite(n) && n > 0) width = Math.min(maxDim, n);
                } else if (k === 'h') {
                    const n = parseInt(v, 10);
                    if (Number.isFinite(n) && n > 0) height = Math.min(maxDim, n);
                } else if (k === 'm' && Object.prototype.hasOwnProperty.call(FIT_MAP, v)) {
                    mode = v;
                } else if (k === 'q' || k === 'Q') {
                    const q = parseInt(v, 10);
                    if (Number.isFinite(q) && q >= 1) quality = Math.min(100, q);
                } else if (k === 'limit') {
                    if (v === '0') limit = false;
                    else if (v === '1') limit = true;
                }
            }
        } else if (name === 'quality') {
            for (const op of parts.slice(1)) {
                const i = op.indexOf('_');
                const k = i === -1 ? op : op.slice(0, i);
                const v = i === -1 ? '' : op.slice(i + 1);
                if (k === 'q' || k === 'Q') {
                    const q = parseInt(v, 10);
                    if (Number.isFinite(q) && q >= 1) quality = Math.min(100, q);
                }
            }
        } else if (name === 'format') {
            const rawFmt = (parts[1] || '').trim().toLowerCase();
            if (rawFmt === 'jpg' || rawFmt === 'jpeg') format = 'jpg';
            else if (rawFmt === 'png') format = 'png';
            else if (rawFmt === 'webp') format = 'webp';
        } else if (name === 'auto-orient') {
            const flag = parts[1];
            autoOrient = flag !== '0';
        }
    }

    if (!width && !height && !format) return null;

    const withoutEnlargement = limit !== undefined ? limit : (mode === 'lfit');
    const canonical = [
        `r:${width || ''}x${height || ''}:${mode}:${withoutEnlargement ? 1 : 0}`,
        `q:${quality}`,
        `f:${format || 'auto'}`,
        `o:${autoOrient ? 1 : 0}`,
    ].join('|');

    return {
        width,
        height,
        mode,
        withoutEnlargement,
        quality,
        format,
        autoOrient,
        canonical,
        procHash: sha256Hex(`v1:${canonical}`, 12),
    };
}

/**
 * Apply a parsed image-process spec with sharp.
 * - Rejects XML/SVG markup payloads before invoking sharp and allowlists input
 *   formats to raster types only (closes spoofed image/png SVG rasterization).
 * - Preserves alpha channel: when `format` is omitted and `metadata.hasAlpha`
 *   is true, outputs WebP instead of JPEG. Explicit `format,jpg` flattens onto
 *   a white background.
 */
async function applyProcess(buf, parsed, { limitInputPixels = DEFAULT_MAX_INPUT_PIXELS } = {}) {
    if (!sharp || !parsed) return null;
    if (looksLikeMarkup(buf)) return null;

    const sharpOpts = { limitInputPixels };
    const imgMeta = await sharp(buf, sharpOpts).metadata();
    if (!imgMeta || !ALLOWED_INPUT_RASTER_FORMATS.has(imgMeta.format)) {
        return null;
    }

    const hasAlpha = Boolean(imgMeta.hasAlpha);
    const outFormat = parsed.format || (hasAlpha ? 'webp' : 'jpg');

    let pipeline = sharp(buf, sharpOpts);
    if (parsed.autoOrient) {
        pipeline = pipeline.rotate();
    }
    if (parsed.width || parsed.height) {
        pipeline = pipeline.resize({
            width: parsed.width,
            height: parsed.height,
            fit: FIT_MAP[parsed.mode] || 'inside',
            withoutEnlargement: parsed.withoutEnlargement,
        });
    }

    if (outFormat === 'jpg') {
        if (hasAlpha) {
            pipeline = pipeline.flatten({ background: { r: 255, g: 255, b: 255 } });
        }
        pipeline = pipeline.jpeg({ quality: parsed.quality });
    } else if (outFormat === 'webp') {
        pipeline = pipeline.webp({ quality: parsed.quality });
    } else if (outFormat === 'png') {
        pipeline = pipeline.png({ compressionLevel: 6 });
    } else {
        return null;
    }

    const outBuf = await pipeline.toBuffer();
    return { buf: outBuf, contentType: FORMAT_MIME[outFormat], ext: outFormat };
}

function encodeThumbCacheEntry(ext, buf) {
    const header = Buffer.from(`${THUMB_MAGIC_PREFIX}${ext}\n`, 'ascii');
    return Buffer.concat([header, buf]);
}

function decodeThumbCacheEntry(raw) {
    if (!Buffer.isBuffer(raw) || raw.length <= THUMB_MAGIC_PREFIX.length + 2) return null;
    const nl = raw.indexOf(0x0a, 0);
    if (nl <= THUMB_MAGIC_PREFIX.length || nl > 24) return null;
    const head = raw.subarray(0, nl).toString('ascii');
    if (!head.startsWith(THUMB_MAGIC_PREFIX)) return null;
    const ext = head.slice(THUMB_MAGIC_PREFIX.length);
    if (!Object.prototype.hasOwnProperty.call(FORMAT_MIME, ext)) return null;
    return { buf: raw.subarray(nl + 1), contentType: FORMAT_MIME[ext], ext };
}

function createSemaphore(maxConcurrent) {
    let active = 0;
    const queue = [];
    return function runLimited(fn) {
        return new Promise((resolve, reject) => {
            const start = () => {
                active += 1;
                Promise.resolve().then(fn).then(resolve, reject).finally(() => {
                    active -= 1;
                    const next = queue.shift();
                    if (next) next();
                });
            };
            if (active < maxConcurrent) start();
            else queue.push(start);
        });
    };
}

/**
 * @param {object} opts
 * @param {string} opts.root            disk directory backing the bucket
 * @param {string} opts.secret          HMAC/Bearer shared secret
 * @param {string} [opts.bucket='solo']
 * @param {boolean} [opts.publicRead=false]  allow UNSIGNED GET/HEAD
 * @param {string} [opts.bodyLimit='64mb']
 * @param {string|false} [opts.publicCacheControl='public, max-age=31536000, immutable']
 * @param {number|false} [opts.privateMaxAgeSec=3600]
 * @param {boolean} [opts.thumbCache=true]
 * @param {number} [opts.thumbCacheMaxBytes=268435456]
 * @param {number} [opts.thumbCacheMaxEntries=4000]
 * @param {number} [opts.thumbCacheTouchIntervalMs=60000]
 * @param {number} [opts.maxImageDim=4096]
 * @param {number} [opts.maxInputPixels=67108864]
 * @param {number} [opts.maxConcurrentProcess=4]
 * @param {function} [opts.now]          time source (default Date.now)
 * @param {object} [opts.logger]         optional { info, warn, error }
 * @returns {{ app, listen, close, port }}
 */
function createLocalOssServer(opts = {}) {
    const { root, secret, bucket = 'solo', publicRead = false, bodyLimit = '64mb' } = opts;
    if (!root) throw new Error('[local-oss] root is required');
    if (!secret) throw new Error('[local-oss] secret is required (signed URLs are forgeable without it)');
    const now = opts.now || Date.now;
    const log = opts.logger || { info() {}, warn() {}, error() {} };

    let publicCacheControl = DEFAULT_PUBLIC_CACHE_CONTROL;
    if (opts.publicCacheControl === false) {
        publicCacheControl = false;
    } else if (opts.publicCacheControl !== undefined) {
        if (typeof opts.publicCacheControl !== 'string' || /[\r\n]/.test(opts.publicCacheControl)) {
            throw new Error('[local-oss] invalid publicCacheControl header value');
        }
        publicCacheControl = opts.publicCacheControl.trim() || DEFAULT_PUBLIC_CACHE_CONTROL;
    }

    const privateMaxAgeSec = opts.privateMaxAgeSec === false
        ? false
        : nonNegIntOr(opts.privateMaxAgeSec, DEFAULT_PRIVATE_MAX_AGE_SEC);
    const thumbCacheEnabled = opts.thumbCache !== false;
    const thumbCacheMaxBytes = positiveIntOr(opts.thumbCacheMaxBytes, DEFAULT_THUMB_CACHE_MAX_BYTES);
    const thumbCacheMaxEntries = positiveIntOr(opts.thumbCacheMaxEntries, DEFAULT_THUMB_CACHE_MAX_ENTRIES);
    const thumbCacheTouchIntervalMs = opts.thumbCacheTouchIntervalMs === -1
        ? -1
        : nonNegIntOr(opts.thumbCacheTouchIntervalMs, DEFAULT_THUMB_TOUCH_INTERVAL_MS);
    const maxImageDim = positiveIntOr(opts.maxImageDim, DEFAULT_MAX_IMAGE_DIM);
    const maxInputPixels = positiveIntOr(opts.maxInputPixels, DEFAULT_MAX_INPUT_PIXELS);
    const runProcessLimited = createSemaphore(positiveIntOr(opts.maxConcurrentProcess, DEFAULT_MAX_CONCURRENT_PROCESS));

    const rootAbs = path.resolve(root);
    const metaDir = path.join(rootAbs, '.meta');
    const thumbCacheDir = path.join(rootAbs, '.cache', 'thumb');
    const metaPath = (key) => path.join(metaDir, `${key}.json`);
    const thumbKeyDir = (keyHash) => path.join(thumbCacheDir, keyHash);
    const thumbVariantPath = (keyHash, variantHash) => path.join(thumbCacheDir, keyHash, `${variantHash}.bin`);

    // Monotonic mutation sequence guards against PUT/DELETE vs GET/thumb-write TOCTOU races.
    let mutationSeq = 0;
    const inflightThumbs = new Map();
    let cacheInitialized = false;
    let cacheBytesApprox = 0;
    let cacheEntriesApprox = 0;
    let cacheEvicting = false;
    let cacheEvictPending = false;
    let cacheWritesSinceSync = 0;

    function writeMetaAtomic(key, meta) {
        const mp = metaPath(key);
        fs.mkdirSync(path.dirname(mp), { recursive: true });
        const tmp = `${mp}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(meta));
            fs.renameSync(tmp, mp);
        } catch (err) {
            try { fs.unlinkSync(tmp); } catch (_) {}
            throw err;
        }
    }

    function readMetaSync(key) {
        try {
            return JSON.parse(fs.readFileSync(metaPath(key), 'utf8'));
        } catch (err) {
            if (err && err.code === 'ENOENT') return null;
            log.warn(`[local-oss] corrupt meta for ${key}: ${err.message}`);
            return { visibility: 'private' };
        }
    }

    async function readMetaAsync(key) {
        try {
            const raw = await fs.promises.readFile(metaPath(key), 'utf8');
            return JSON.parse(raw);
        } catch (err) {
            if (err && err.code === 'ENOENT') return null;
            log.warn(`[local-oss] corrupt meta for ${key}: ${err.message}`);
            return { visibility: 'private' };
        }
    }

    function invalidateThumbCache(key) {
        mutationSeq += 1;
        const keyHash = sha256Hex(key, 24);
        for (const [fk, entry] of inflightThumbs.entries()) {
            if (entry.keyHash === keyHash) {
                entry.invalidated = true;
                inflightThumbs.delete(fk);
            }
        }
        try {
            fs.rmSync(thumbKeyDir(keyHash), { recursive: true, force: true });
        } catch (_) {}
    }

    async function collectThumbEntries() {
        const entries = [];
        let totalBytes = 0;
        let topDirs;
        try {
            topDirs = await fs.promises.readdir(thumbCacheDir, { withFileTypes: true });
        } catch (_) {
            return { entries, totalBytes: 0 };
        }
        const staleCutoff = now() - STALE_TMP_MAX_AGE_MS;
        for (const d of topDirs) {
            if (!d.isDirectory()) continue;
            const sub = path.join(thumbCacheDir, d.name);
            let files;
            try {
                files = await fs.promises.readdir(sub, { withFileTypes: true });
            } catch (_) { continue; }
            for (const f of files) {
                if (!f.isFile()) continue;
                const fp = path.join(sub, f.name);
                if (f.name.includes('.tmp.')) {
                    try {
                        const st = await fs.promises.stat(fp);
                        if (st.mtimeMs < staleCutoff) await fs.promises.unlink(fp);
                    } catch (_) {}
                    continue;
                }
                if (!f.name.endsWith('.bin')) continue;
                try {
                    const st = await fs.promises.stat(fp);
                    entries.push({ filePath: fp, dirPath: sub, size: st.size, mtimeMs: st.mtimeMs });
                    totalBytes += st.size;
                } catch (_) {}
            }
        }
        return { entries, totalBytes };
    }

    async function maybeEvictThumbCache() {
        if (!thumbCacheEnabled) return;
        if (cacheEvicting) {
            cacheEvictPending = true;
            return;
        }
        const needsSync = !cacheInitialized || cacheWritesSinceSync >= 64;
        if (!needsSync && cacheBytesApprox <= thumbCacheMaxBytes && cacheEntriesApprox <= thumbCacheMaxEntries) {
            return;
        }
        cacheEvicting = true;
        cacheEvictPending = false;
        try {
            const { entries, totalBytes } = await collectThumbEntries();
            cacheInitialized = true;
            cacheWritesSinceSync = 0;
            let bytes = totalBytes;
            let count = entries.length;

            if (bytes > thumbCacheMaxBytes || count > thumbCacheMaxEntries) {
                const targetBytes = Math.max(1, Math.floor(thumbCacheMaxBytes * 0.8));
                const targetEntries = Math.max(1, Math.min(thumbCacheMaxEntries, Math.floor(thumbCacheMaxEntries * 0.8)));
                entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
                const touchedDirs = new Set();
                for (const e of entries) {
                    if (bytes <= targetBytes && count <= targetEntries) break;
                    try {
                        await fs.promises.unlink(e.filePath);
                        bytes -= e.size;
                        count -= 1;
                        touchedDirs.add(e.dirPath);
                    } catch (_) {}
                }
                for (const dirPath of touchedDirs) {
                    try {
                        const rem = await fs.promises.readdir(dirPath);
                        if (rem.length === 0) await fs.promises.rmdir(dirPath);
                    } catch (_) {}
                }
            }
            cacheBytesApprox = Math.max(0, bytes);
            cacheEntriesApprox = Math.max(0, count);
        } catch (e) {
            log.warn(`[local-oss] thumb cache eviction failed: ${e.message}`);
        } finally {
            cacheEvicting = false;
            if (cacheEvictPending) {
                cacheEvictPending = false;
                void maybeEvictThumbCache();
            }
        }
    }

    async function readThumbFromDisk(cacheFile) {
        if (!thumbCacheEnabled) return null;
        try {
            const raw = await fs.promises.readFile(cacheFile);
            const decoded = decodeThumbCacheEntry(raw);
            if (!decoded) return null;
            if (thumbCacheTouchIntervalMs >= 0) {
                fs.promises.stat(cacheFile).then((st) => {
                    const cur = now();
                    if (cur - st.mtimeMs >= thumbCacheTouchIntervalMs) {
                        const t = new Date(cur);
                        return fs.promises.utimes(cacheFile, t, t);
                    }
                    return null;
                }).catch(() => {});
            }
            return decoded;
        } catch (_) {
            return null;
        }
    }

    async function writeThumbToDisk(keyHash, cacheFile, ext, buf, expectedSeq) {
        if (!thumbCacheEnabled) return;
        if (mutationSeq !== expectedSeq) return;
        const payload = encodeThumbCacheEntry(ext, buf);
        const dir = thumbKeyDir(keyHash);
        const tmp = `${cacheFile}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        try {
            await fs.promises.mkdir(dir, { recursive: true });
            await fs.promises.writeFile(tmp, payload);
            // Re-check mutationSeq right before atomic publish to block DELETE/PUT resurrection
            if (mutationSeq !== expectedSeq) {
                await fs.promises.unlink(tmp).catch(() => {});
                return;
            }
            await fs.promises.rename(tmp, cacheFile);
            cacheBytesApprox += payload.length;
            cacheEntriesApprox += 1;
            cacheWritesSinceSync += 1;
            void maybeEvictThumbCache();
        } catch (e) {
            try { await fs.promises.unlink(tmp); } catch (_) {}
            log.warn(`[local-oss] thumb cache write failed: ${e.message}`);
        }
    }

    async function getOrCreateThumb({ key, abs, baseEtag, parsedSpec, seq }) {
        const keyHash = sha256Hex(key, 24);
        const variantHash = sha256Hex(`${baseEtag}\0${parsedSpec.canonical}`, 24);
        const cacheFile = thumbVariantPath(keyHash, variantHash);

        // 1. Fast path: disk cache hit (zero original file read, zero sharp CPU)
        const cached = await readThumbFromDisk(cacheFile);
        if (cached) return cached;

        // 2. Single-flight deduplication for concurrent misses
        const flightKey = `${keyHash}:${variantHash}:${seq}`;
        const existing = inflightThumbs.get(flightKey);
        if (existing) return existing.promise;

        const entry = { keyHash, invalidated: false, promise: null };
        entry.promise = (async () => {
            const hitAfterWait = await readThumbFromDisk(cacheFile);
            if (hitAfterWait) return hitAfterWait;

            const origBuf = await fs.promises.readFile(abs);
            const result = await runProcessLimited(() => applyProcess(origBuf, parsedSpec, { limitInputPixels: maxInputPixels }));
            if (!result) return null;

            if (!entry.invalidated && mutationSeq === seq) {
                await writeThumbToDisk(keyHash, cacheFile, result.ext, result.buf, seq);
            }
            return result;
        })().finally(() => {
            if (inflightThumbs.get(flightKey) === entry) {
                inflightThumbs.delete(flightKey);
            }
        });

        inflightThumbs.set(flightKey, entry);
        return entry.promise;
    }

    function listObjects(prefix, max, marker) {
        const out = [];
        const walk = (dir) => {
            let entries;
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
            for (const e of entries) {
                if (dir === rootAbs && RESERVED_SIDECAR_DIRS.has(normalizeTopSegment(e.name))) continue;
                const full = path.join(dir, e.name);
                if (e.isDirectory()) { walk(full); continue; }
                const key = path.relative(rootAbs, full).split(path.sep).join('/');
                let st;
                try { st = fs.statSync(full); } catch (_) { continue; }
                out.push({ key, size: st.size, lastModified: st.mtime.toISOString() });
            }
        };
        walk(rootAbs);
        let filtered = prefix ? out.filter((o) => o.key.startsWith(prefix)) : out;
        filtered.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        if (marker) filtered = filtered.filter((o) => o.key > marker);
        const page = filtered.slice(0, max);
        const nextMarker = filtered.length > max ? page[page.length - 1].key : null;
        return { objects: page, nextMarker };
    }

    const app = express();
    app.use(express.raw({ type: () => true, limit: bodyLimit }));

    app.use(async (req, res) => {
        // Parse req.url without scheme-relative authority interpretation (blocks `//evil.com/...` & `//` throws).
        let url;
        let pathname;
        try {
            const rawUrl = String(req.url || '/');
            const normalizedPath = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
            if (normalizedPath.startsWith('//')) {
                return sendErr(res, 400, 'InvalidKey');
            }
            url = new URL(`http://local${normalizedPath}`);
            pathname = decodeURIComponent(url.pathname);
        } catch (_) {
            return sendErr(res, 400, 'InvalidKey');
        }

        if (pathname === '/' || pathname === '') {
            return res.status(200).type('text/plain').send('local-oss');
        }

        const segs = pathname.replace(/^\/+/, '').split('/');
        const reqBucket = segs.shift();
        const key = segs.join('/');
        if (reqBucket !== bucket) return sendErr(res, 404, 'NoSuchBucket');

        // --- authorization grants ---
        const bearer = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '')
            || req.headers['x-local-oss-secret'] || '';
        const authed = bearer && ctEqual(bearer, secret);

        const expires = Number(url.searchParams.get('Expires'));
        const signature = url.searchParams.get('Signature');
        const processVal = url.searchParams.get('x-oss-process') || '';
        const checkSigned = (method, contentType) => {
            if (!signature || !expires) return false;
            if (now() > expires * 1000) return false; // expired
            return presign.verify(secret, { method, bucket, key, expires, contentType: contentType || '', process: processVal }, signature);
        };

        // --- bucket-level ops (empty key) ---
        if (!key) {
            if (req.method === 'GET') {
                if (!authed) return sendErr(res, 403, 'AccessDenied');
                const prefix = url.searchParams.get('prefix') || '';
                const max = Math.min(Number(url.searchParams.get('max') || url.searchParams.get('max-keys')) || 200, 1000);
                const marker = url.searchParams.get('cursor') || url.searchParams.get('marker') || '';
                return res.json(listObjects(prefix, max, marker));
            }
            if (req.method === 'POST') {
                if (!authed) return sendErr(res, 403, 'AccessDenied');
                let keys = [];
                try { keys = (JSON.parse((req.body || Buffer.alloc(0)).toString('utf8') || '{}').keys) || []; } catch (_) {}
                const norm = keys.map((k) => (typeof k === 'string' ? k : k && k.name)).filter((k) => typeof k === 'string' && k.length > 0);
                const deleted = [];
                for (const k of norm) {
                    const abs = safeResolve(root, k);
                    if (!abs) continue;
                    try { fs.unlinkSync(abs); } catch (_) {}
                    try { fs.unlinkSync(metaPath(k)); } catch (_) {}
                    invalidateThumbCache(k);
                    deleted.push(k);
                }
                return res.json({ deleted });
            }
            return sendErr(res, 405, 'MethodNotAllowed');
        }

        // --- object-level ops ---
        const abs = safeResolve(root, key);
        if (!abs) return sendErr(res, 400, 'InvalidKey');

        if (req.method === 'PUT') {
            const ct = req.headers['content-type'] || 'application/octet-stream';
            if (!authed && !checkSigned('PUT', ct)) return sendErr(res, 403, 'SignatureDoesNotMatch');
            const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
            const etag = `"${crypto.createHash('md5').update(buf).digest('hex')}"`;
            const prevMeta = readMetaSync(key);
            // Unsigned X-Oss-Meta-Visibility is honored ONLY for Bearer-authed SDK calls.
            // Direct presigned-PUT callers default to 'private' until storage.asset.commit promotes public.
            const reqVis = authed && req.headers['x-oss-meta-visibility']
                ? String(req.headers['x-oss-meta-visibility']).trim().toLowerCase()
                : null;
            const visibility = (prevMeta && prevMeta.visibility === 'public') || reqVis === 'public'
                ? 'public'
                : (reqVis || (prevMeta && prevMeta.visibility) || (authed ? null : 'private'));

            // Write .meta atomically BEFORE object bytes so a concurrent reader never sees
            // bytes without visibility metadata (fail-closed ordering).
            writeMetaAtomic(key, { contentType: ct, size: buf.length, etag, ...(visibility ? { visibility } : {}) });
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            const objTmp = `${abs}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
            try {
                fs.writeFileSync(objTmp, buf);
                fs.renameSync(objTmp, abs);
            } catch (err) {
                try { fs.unlinkSync(objTmp); } catch (_) {}
                throw err;
            }
            invalidateThumbCache(key);
            return res.status(200).json({ key, etag, size: buf.length });
        }

        if (req.method === 'HEAD' || req.method === 'GET') {
            const isHead = req.method === 'HEAD';
            const signedOrAuthed = authed || checkSigned('GET', '');
            if (!signedOrAuthed && !publicRead) return sendErr(res, 403, 'AccessDenied');

            const startSeq = mutationSeq;
            let st;
            try { st = await fs.promises.stat(abs); } catch (_) {
                return isHead ? res.status(404).end() : sendErr(res, 404, 'NoSuchKey');
            }
            if (!st.isFile()) {
                return isHead ? res.status(404).end() : sendErr(res, 404, 'NoSuchKey');
            }
            const meta = await readMetaAsync(key);
            if (!signedOrAuthed && meta && meta.visibility && meta.visibility !== 'public') {
                return sendErr(res, 403, 'AccessDenied');
            }

            const sourceCt = (meta && meta.contentType) || mimeFromExt(key);
            const baseEtag = computeBaseEtag(meta, st);
            const parsedSpec = processVal && processVal.startsWith('image/')
                ? parseProcessSpec(processVal.slice('image/'.length), sourceCt, { maxImageDim })
                : null;
            const targetEtag = parsedSpec ? appendEtagSuffix(baseEtag, parsedSpec.procHash) : baseEtag;
            const isPublicObj = !meta || !meta.visibility || meta.visibility === 'public';
            const cacheControl = resolveCacheControl({
                isUnsignedPublic: !signedOrAuthed && publicRead && isPublicObj,
                signature,
                expires,
                now,
                publicCacheControl,
                privateMaxAgeSec,
            });

            // Conditional 304 AFTER auth + visibility + stat — zero disk/sharp work on ETag hit.
            // For processed URLs, only honor If-None-Match (never If-Modified-Since alone, which
            // would falsely 304 across transform upgrades or fallback representations).
            const inm = req.headers['if-none-match'];
            const notModified = inm
                ? etagMatches(inm, targetEtag)
                : (!parsedSpec && isNotModifiedSince(req.headers['if-modified-since'], st.mtimeMs));
            if (notModified) {
                res.setHeader('ETag', targetEtag);
                res.setHeader('Last-Modified', st.mtime.toUTCString());
                res.setHeader('X-Content-Type-Options', 'nosniff');
                if (cacheControl) res.setHeader('Cache-Control', cacheControl);
                if (typeof sourceCt === 'string' && ACTIVE_CONTENT_RE.test(sourceCt.trim())) {
                    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
                }
                return res.status(304).end();
            }

            let buf = null;
            let contentLength = st.size;
            let ct = sourceCt;
            let effectiveEtag = baseEtag;
            let fellBack = false;

            if (parsedSpec) {
                try {
                    const out = await getOrCreateThumb({ key, abs, baseEtag, parsedSpec, seq: startSeq });
                    if (out) {
                        buf = out.buf;
                        contentLength = out.buf.length;
                        ct = out.contentType;
                        effectiveEtag = targetEtag;
                    } else {
                        fellBack = true;
                    }
                } catch (e) {
                    fellBack = true;
                    log.warn(`[local-oss] image process failed: ${e.message}`);
                }
            }

            if (!isHead && !buf) {
                try {
                    buf = await fs.promises.readFile(abs);
                    contentLength = buf.length;
                } catch (err) {
                    if (err && err.code === 'ENOENT') return sendErr(res, 404, 'NoSuchKey');
                    throw err;
                }
            }

            const mutatedDuringRead = mutationSeq !== startSeq;
            const effectiveCacheControl = fellBack
                ? 'no-store'
                : (mutatedDuringRead ? 'private, no-cache' : cacheControl);

            res.setHeader('Content-Type', ct);
            res.setHeader('Content-Length', contentLength);
            res.setHeader('ETag', effectiveEtag);
            res.setHeader('Last-Modified', st.mtime.toUTCString());
            res.setHeader('X-Content-Type-Options', 'nosniff');
            if (effectiveCacheControl) res.setHeader('Cache-Control', effectiveCacheControl);
            if (typeof ct === 'string' && ACTIVE_CONTENT_RE.test(ct.trim())) {
                res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
            }
            return isHead ? res.status(200).end() : res.status(200).end(buf);
        }

        if (req.method === 'DELETE') {
            if (!authed && !checkSigned('DELETE', '')) return sendErr(res, 403, 'AccessDenied');
            try { fs.unlinkSync(abs); } catch (_) {}
            try { fs.unlinkSync(metaPath(key)); } catch (_) {}
            invalidateThumbCache(key);
            return res.status(204).end();
        }

        return sendErr(res, 405, 'MethodNotAllowed');
    });

    app.use((err, req, res, next) => {
        log.error(`[local-oss] ${err.message}`);
        if (res.headersSent) return next(err);
        res.status(500).json({ code: 'InternalError', status: 500, message: 'InternalError' });
    });

    let server = null;
    let actualPort = null;

    return {
        app,
        listen(port = opts.port || 8755) {
            return new Promise((resolve, reject) => {
                server = app.listen(port, () => {
                    actualPort = server.address().port;
                    log.info(`[local-oss] listening on ${actualPort} (bucket=${bucket}, root=${root})`);
                    resolve(actualPort);
                });
                server.on('error', reject);
            });
        },
        close() {
            return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
        },
        get port() { return actualPort; },
    };
}

function sendErr(res, status, code) {
    return res.status(status).json({ code, status, message: code });
}

module.exports = { createLocalOssServer, parseProcessSpec, etagMatches };
