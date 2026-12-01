/**
 * SOLO Native `storage.asset` Bridge for `core/agent` (`api/core/agent/lib/imageAssetBridge.js`)
 *
 * Eliminates multi-MB Base64 payloads riding through Router JSON-RPC on 2K/4K ecommerce images:
 *   1. Input (`sourceAssetId` / `images[].assetId`):
 *      Resolves metadata + URL via `system.agent` relay (`storage.asset.get` + `storage.asset.resolve`),
 *      enforcing fail-closed caller `$owner`/visibility authorization (`canCallerReadAsset`) and
 *      socket-pinned SSRF/size caps (`outboundRequest`).
 *   2. Output (`storeAsset: true`):
 *      Persists generated image Buffers (or remote Wanxiang CDN URLs) directly into SOLO CAS / OSS
 *      via `storage.asset.presign` + direct HTTP PUT + `storage.asset.commit` with `onBehalfOf`
 *      caller ownership preservation, returning a unified
 *      `items: [{ assetId, url, sha256, mimeType, width, height, size }]` contract across all providers.
 */

const crypto = require('crypto');
const jsonrpc = require('../handlers/jsonrpc');
const { walContext } = require('../../../library/entity');
const { isInternalOrReservedHost } = require('../../../library/ssrf');
const { outboundRequest } = require('../../../library/outbound');
const { detectImageDimensions, sniffMimeType } = require('./geminiImageClient');

const MAX_SOURCE_BYTES = 25 * 1024 * 1024; // 25 MiB cap per source image
const VALID_VISIBILITIES = new Set(['public', 'internal', 'private']);
const ASSET_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const PRINCIPAL_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

let _relay = null;

function setRelay(relayInstance) {
    _relay = relayInstance;
}

function getRelay(explicitRelay = null) {
    return explicitRelay || _relay;
}

function extForMime(mimeType = 'image/png') {
    const low = String(mimeType || '').toLowerCase();
    if (low.includes('jpeg') || low.includes('jpg')) return '.jpg';
    if (low.includes('webp')) return '.webp';
    if (low.includes('gif')) return '.gif';
    return '.png';
}

function hasOwnerConstraint(ownerObj) {
    return Boolean(ownerObj && typeof ownerObj === 'object' && Object.keys(ownerObj).length > 0);
}

function normalizeCallerUid(rawUid) {
    if (typeof rawUid !== 'string') return null;
    const trimmed = rawUid.trim();
    if (!trimmed || trimmed === 'anonymous' || trimmed === 'guest') return null;
    return trimmed;
}

function extractPermittedOwners(ownerObj) {
    const permitted = new Set();
    if (!hasOwnerConstraint(ownerObj)) return permitted;
    if (Array.isArray(ownerObj.values)) {
        for (const v of ownerObj.values) {
            if (v !== undefined && v !== null && String(v).trim() !== '') {
                permitted.add(String(v).trim());
            }
        }
    } else if (ownerObj.value !== undefined && ownerObj.value !== null && String(ownerObj.value).trim() !== '') {
        permitted.add(String(ownerObj.value).trim());
    }
    return permitted;
}

function canCallerReadAsset(meta, storeCtx) {
    if (!meta) return false;
    const vis = meta.visibility || 'internal';
    if (vis === 'public') return true;
    if (!storeCtx || typeof storeCtx !== 'object') return false;

    const scoped = hasOwnerConstraint(storeCtx.owner);
    const uid = normalizeCallerUid(storeCtx.uid);

    if (!scoped && storeCtx.permit === 'admin') return true;
    if (!scoped && uid && uid.startsWith('system.')) return true;

    if (scoped) {
        const permittedOwners = extractPermittedOwners(storeCtx.owner);
        if (permittedOwners.size === 0) return false; // Fail-closed on empty $owner scope!
        return Boolean(meta.owner && permittedOwners.has(String(meta.owner)));
    }

    if (vis === 'internal') {
        return Boolean(uid);
    }
    return Boolean(uid && meta.owner && String(meta.owner) === uid);
}

function resolveCallerAssetOwner(storeCtx, visibility) {
    if (!storeCtx || typeof storeCtx !== 'object') return null;
    const scoped = hasOwnerConstraint(storeCtx.owner);
    if (scoped) {
        const permitted = Array.from(extractPermittedOwners(storeCtx.owner));
        if (permitted.length === 1 && PRINCIPAL_ID_RE.test(permitted[0])) {
            return permitted[0];
        }
        if (visibility !== 'public') {
            throw jsonrpc.FORBIDDEN('Multi-tenant ($owner) callers without a single owner value must use assetVisibility="public" or omit storeAsset');
        }
        return null;
    }
    const uid = normalizeCallerUid(storeCtx.uid);
    if (uid && PRINCIPAL_ID_RE.test(uid)) return uid;
    return null;
}

function mapDownstreamError(err, fallbackMsg = 'Storage asset bridge error') {
    if (!err) return jsonrpc.INTERNAL_ERROR(fallbackMsg);
    if (Number.isInteger(err.code)) return err;
    if (err.code === 'SSRF_BLOCKED') return jsonrpc.FORBIDDEN(err.message);
    if (err.code === 'ERR_OUTBOUND_MAX_BODY') return jsonrpc.INVALID_PARAMS(err.message);
    if (err.rpcCode === -32002) return jsonrpc.NOT_FOUND(err.message);
    if (err.rpcCode === -32005) return jsonrpc.FORBIDDEN(err.message);
    if (err.rpcCode === -32602) return jsonrpc.INVALID_PARAMS(err.message);
    if (err.code === 'NO_TOKEN' || err.code === 'TOKEN_EXPIRED') {
        return jsonrpc.INTERNAL_ERROR(`Agent service relay token unavailable (${err.code})`);
    }
    return jsonrpc.INTERNAL_ERROR(err.message || fallbackMsg);
}

function collectTrustedStoragePeers(config = {}) {
    const origins = [
        config.routerUrl,
        config.localOssOutwardOrigin,
        config.localOssEndpoint,
        config.storagePublicBaseUrl,
        process.env.ROUTER_URL,
        process.env.LOCAL_OSS_OUTWARD_ORIGIN,
        process.env.LOCAL_OSS_ENDPOINT,
        process.env.STORAGE_PUBLIC_BASE_URL,
    ];
    const peers = [];
    for (const raw of origins) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        try {
            const u = new URL(raw.trim());
            if (u.hostname) peers.push(u.hostname);
        } catch (_) { /* ignore non-URL */ }
    }
    return peers;
}

async function downloadByteStreamCapped(url, maxBytes, { allowLoopback = false, trustedPeers = null, lookupFn = undefined, fetchFn = null } = {}) {
    let parsed;
    try {
        parsed = new URL(String(url));
    } catch (_) {
        throw jsonrpc.INVALID_PARAMS(`Invalid asset download URL: "${String(url)}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw jsonrpc.INVALID_PARAMS(`Unsupported asset URL protocol: "${parsed.protocol}"`);
    }

    if (typeof fetchFn === 'function') {
        if (isInternalOrReservedHost(parsed.hostname, { allowLoopback })) {
            const peerMatch = Array.isArray(trustedPeers) && trustedPeers.some((p) => String(p).toLowerCase() === parsed.hostname.toLowerCase());
            if (!peerMatch) {
                throw jsonrpc.FORBIDDEN(`Refused internal/reserved asset URL host "${parsed.hostname}"`);
            }
        }
        const res = await fetchFn(parsed.toString(), { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30000) });
        if (!res.ok) {
            throw jsonrpc.INTERNAL_ERROR(`Asset byte download failed: HTTP ${res.status}`);
        }
        if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            const chunks = [];
            let size = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.length;
                if (size > maxBytes) {
                    await reader.cancel().catch(() => {});
                    throw jsonrpc.INVALID_PARAMS(`Source asset exceeds ${maxBytes} bytes limit`);
                }
                chunks.push(Buffer.from(value));
            }
            return Buffer.concat(chunks, size);
        }
        const arrBuf = await res.arrayBuffer();
        if (arrBuf.byteLength > maxBytes) {
            throw jsonrpc.INVALID_PARAMS(`Source asset exceeds ${maxBytes} bytes limit`);
        }
        return Buffer.from(arrBuf);
    }

    try {
        const dl = await outboundRequest(parsed.toString(), {
            method: 'GET',
            timeoutMs: 30000,
            maxBodyBytes: maxBytes,
            followRedirects: false,
            allowLoopback,
            trustedPeers,
            ...(lookupFn ? { lookupFn } : {}),
        });
        if (!dl.ok || !Buffer.isBuffer(dl.rawBuffer)) {
            throw jsonrpc.INTERNAL_ERROR(`Asset byte download failed: HTTP ${dl.status}`);
        }
        return dl.rawBuffer;
    } catch (err) {
        throw mapDownstreamError(err, 'Asset byte download failed');
    }
}

async function fetchStorageAssetBuffer(assetId, relay, config = {}) {
    if (!assetId || typeof assetId !== 'string' || !ASSET_ID_RE.test(assetId.trim())) {
        throw jsonrpc.INVALID_PARAMS(`Invalid assetId: "${String(assetId)}"`);
    }
    const cleanId = assetId.trim();
    const client = getRelay(relay);
    if (!client) {
        throw jsonrpc.INTERNAL_ERROR('Agent service relay is not initialized (required for sourceAssetId / storeAsset)');
    }

    const storeCtx = walContext.getStore() || null;
    let meta;
    try {
        meta = await client.call('storage.asset.get', { id: cleanId });
    } catch (err) {
        throw mapDownstreamError(err, `Failed to inspect asset "${cleanId}"`);
    }
    if (!meta || !canCallerReadAsset(meta, storeCtx)) {
        throw jsonrpc.FORBIDDEN(`Access denied to storage asset "${cleanId}"`);
    }

    let resolved;
    try {
        resolved = await client.call('storage.asset.resolve', { id: cleanId });
    } catch (err) {
        throw mapDownstreamError(err, `Failed to resolve asset "${cleanId}"`);
    }
    if (!resolved || !resolved.url) {
        throw jsonrpc.NOT_FOUND(`storage.asset.resolve("${cleanId}") returned no URL`);
    }

    const isExternal = Boolean(meta.kind === 'external');
    const allowLoopback = !isExternal;
    const trustedPeers = isExternal ? false : collectTrustedStoragePeers(config);
    const buffer = await downloadByteStreamCapped(resolved.url, MAX_SOURCE_BYTES, {
        allowLoopback,
        trustedPeers,
        lookupFn: config.lookupFn,
        fetchFn: config.storageFetchFn || config.fetchFn || null,
    });
    const mimeType = meta.mimeType && String(meta.mimeType).startsWith('image/')
        ? meta.mimeType
        : sniffMimeType(buffer, 'image/png');
    return { buffer, mimeType, assetId: cleanId };
}

/**
 * Resolve any `sourceAssetId` and `{ assetId }` entries in `params.images[]` into
 * in-memory Buffers before invoking the image provider.
 */
async function hydrateImageInputs(params = {}, relay = null, config = {}) {
    const next = { ...params };
    if (next.sourceAssetId) {
        const fetched = await fetchStorageAssetBuffer(next.sourceAssetId, relay, config);
        if (!next.image) {
            next.image = fetched.buffer;
            if (!next.mimeType) next.mimeType = fetched.mimeType;
        } else {
            next.images = [{ buffer: fetched.buffer, mimeType: fetched.mimeType }, ...(Array.isArray(next.images) ? next.images : [])];
        }
    }

    if (Array.isArray(next.images)) {
        for (const it of next.images) {
            if (it && typeof it === 'object' && it.url) {
                throw jsonrpc.INVALID_PARAMS('images[].url is not accepted directly; pass assetId, sourceAssetId, or base64 data');
            }
        }
        if (next.images.some((it) => it && typeof it === 'object' && it.assetId && !it.data && !it.image && !it.buffer)) {
            const hydratedList = [];
            for (const it of next.images) {
                if (it && typeof it === 'object' && it.assetId && !it.data && !it.image && !it.buffer) {
                    const fetched = await fetchStorageAssetBuffer(it.assetId, relay, config);
                    hydratedList.push({ buffer: fetched.buffer, mimeType: it.mimeType || fetched.mimeType });
                } else {
                    hydratedList.push(it);
                }
            }
            next.images = hydratedList;
        }
    }

    return next;
}

async function storeSingleBufferToStorage(buffer, mimeType, { filenamePrefix = 'agent-gen', visibility = 'internal', ttlSec = null }, relay, config = {}) {
    const client = getRelay(relay);
    if (!client) {
        throw jsonrpc.INTERNAL_ERROR('Agent service relay is not initialized (required for storeAsset)');
    }
    if (!VALID_VISIBILITIES.has(visibility)) {
        throw jsonrpc.INVALID_PARAMS(`assetVisibility must be one of: ${Array.from(VALID_VISIBILITIES).join(', ')}`);
    }

    const storeCtx = walContext.getStore() || null;
    const callerOwner = resolveCallerAssetOwner(storeCtx, visibility);

    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const ext = extForMime(mimeType);
    const filename = `${filenamePrefix}-${sha256.slice(0, 12)}${ext}`;
    const dims = await detectImageDimensions(buffer);

    try {
        const presigned = await client.call('storage.asset.presign', {
            sha256,
            size: buffer.length,
            filename,
            mimeType,
            visibility,
            ...(ttlSec ? { ttlSec } : {}),
            ...(callerOwner ? { onBehalfOf: callerOwner } : {}),
        });

        if (!presigned.alreadyExists && presigned.uploadUrl) {
            const putUrl = new URL(presigned.uploadUrl);
            if (putUrl.protocol !== 'http:' && putUrl.protocol !== 'https:') {
                throw new Error(`Invalid presign uploadUrl protocol: ${putUrl.protocol}`);
            }
            const doFetch = config.storageFetchFn || config.fetchFn || global.fetch;
            const putRes = await doFetch(putUrl.toString(), {
                method: 'PUT',
                headers: {
                    'Content-Type': presigned.contentType || mimeType,
                    'Content-Length': String(buffer.length),
                },
                body: buffer,
                redirect: 'error',
                signal: AbortSignal.timeout(45000),
            });
            if (!putRes.ok) {
                throw new Error(`Presigned OSS PUT failed with HTTP ${putRes.status}`);
            }
        }

        const committed = await client.call('storage.asset.commit', { ticket: presigned.ticket });
        return {
            assetId: committed.id,
            url: committed.url,
            sha256: committed.sha256 || sha256,
            mimeType,
            width: dims.width,
            height: dims.height,
            size: buffer.length,
        };
    } catch (presignErr) {
        const msg = String(presignErr && presignErr.message || '');
        if (buffer.length <= 3.5 * 1024 * 1024 && /presign|not found in capability map/i.test(msg)) {
            try {
                const uploaded = await client.call('storage.asset.upload', {
                    file: buffer.toString('base64'),
                    filename,
                    mimeType,
                    visibility,
                    ...(ttlSec ? { ttlSec } : {}),
                    ...(callerOwner ? { onBehalfOf: callerOwner } : {}),
                });
                return {
                    assetId: uploaded.id,
                    url: uploaded.url,
                    sha256: uploaded.sha256 || sha256,
                    mimeType,
                    width: dims.width,
                    height: dims.height,
                    size: buffer.length,
                };
            } catch (upErr) {
                throw mapDownstreamError(upErr, 'Failed to store generated asset');
            }
        }
        throw mapDownstreamError(presignErr, 'Failed to store generated asset');
    }
}

/**
 * Finalize provider output (`rawItems` or legacy `{ image, mimeType }` / `{ url }`),
 * optionally persisting into `storage.asset` when `params.storeAsset === true`.
 */
async function finalizeImageOutput(providerResult, params = {}, relay = null, config = {}) {
    if (!providerResult || providerResult.success === false) return providerResult;

    const storeAsset = params.storeAsset === true;
    const visibility = params.assetVisibility || params.visibility || 'internal';
    const ttlSec = params.assetTtlSec || null;
    const returnBase64 = params.returnBase64 === true;

    let rawItems = Array.isArray(providerResult._rawItems) ? providerResult._rawItems : null;
    if (!rawItems) {
        if (typeof providerResult.image === 'string' && providerResult.image) {
            const buf = Buffer.from(providerResult.image, 'base64');
            const dims = await detectImageDimensions(buf);
            rawItems = [{
                buffer: buf,
                mimeType: providerResult.mimeType || sniffMimeType(buf, 'image/png'),
                width: dims.width,
                height: dims.height,
            }];
        } else if (typeof providerResult.url === 'string' && providerResult.url) {
            rawItems = [{
                url: providerResult.url,
                mimeType: providerResult.mimeType || 'image/png',
            }];
        } else {
            return providerResult;
        }
    }

    if (!storeAsset) {
        const shapedItems = [];
        for (const it of rawItems) {
            if (it.buffer) {
                const dims = (it.width && it.height) ? { width: it.width, height: it.height } : await detectImageDimensions(it.buffer);
                shapedItems.push({
                    image: it.buffer.toString('base64'),
                    mimeType: it.mimeType || 'image/png',
                    width: dims.width,
                    height: dims.height,
                    size: it.buffer.length,
                });
            } else if (it.url) {
                shapedItems.push({
                    url: it.url,
                    mimeType: it.mimeType || 'image/png',
                });
            }
        }
        const first = shapedItems[0] || {};
        const { _rawItems, ...cleanProviderRes } = providerResult;
        return {
            ...cleanProviderRes,
            success: true,
            ...(first.image ? { image: first.image } : {}),
            ...(first.url ? { url: first.url } : {}),
            mimeType: first.mimeType || cleanProviderRes.mimeType || 'image/png',
            ...(first.width ? { width: first.width } : {}),
            ...(first.height ? { height: first.height } : {}),
            ...(typeof first.size === 'number' ? { size: first.size } : {}),
            items: shapedItems,
        };
    }

    const storedItems = [];
    let firstDownloadedBuf = null;
    for (const it of rawItems) {
        let buf = it.buffer;
        let mime = it.mimeType || 'image/png';
        if (!buf && it.url) {
            if (typeof config.fetchFn === 'function') {
                buf = await downloadByteStreamCapped(it.url, MAX_SOURCE_BYTES, { allowLoopback: false, fetchFn: config.fetchFn });
            } else {
                try {
                    const dl = await outboundRequest(it.url, {
                        method: 'GET',
                        timeoutMs: 45000,
                        maxBodyBytes: MAX_SOURCE_BYTES,
                        followRedirects: true,
                        allowLoopback: false,
                        ...(config.lookupFn ? { lookupFn: config.lookupFn } : {}),
                    });
                    if (!dl.ok || !Buffer.isBuffer(dl.rawBuffer) || dl.rawBuffer.length === 0) {
                        throw jsonrpc.INTERNAL_ERROR(`Failed to download remote generated image (HTTP ${dl.status})`);
                    }
                    buf = dl.rawBuffer;
                } catch (err) {
                    throw mapDownstreamError(err, 'Failed to download remote generated image');
                }
            }
            mime = sniffMimeType(buf, mime);
        }
        if (!firstDownloadedBuf && Buffer.isBuffer(buf)) {
            firstDownloadedBuf = buf;
        }
        const saved = await storeSingleBufferToStorage(buf, mime, {
            filenamePrefix: 'agent-image',
            visibility,
            ttlSec,
        }, relay, config);
        storedItems.push(saved);
    }

    const firstStored = storedItems[0];
    const { _rawItems, image: _omitRawB64, ...cleanRest } = providerResult;
    return {
        ...cleanRest,
        success: true,
        assetId: firstStored.assetId,
        url: firstStored.url,
        sha256: firstStored.sha256,
        mimeType: firstStored.mimeType,
        ...(firstStored.width ? { width: firstStored.width } : {}),
        ...(firstStored.height ? { height: firstStored.height } : {}),
        size: firstStored.size,
        items: storedItems,
        ...(returnBase64 && firstDownloadedBuf ? { image: firstDownloadedBuf.toString('base64') } : {}),
    };
}

module.exports = {
    setRelay,
    getRelay,
    hasOwnerConstraint,
    canCallerReadAsset,
    hydrateImageInputs,
    finalizeImageOutput,
};
