#!/usr/bin/env node
/**
 * deploy/local-oss.js — standalone launcher for the storage service's single-file
 * local OSS server (api/apps/storage/oss/local-oss-server.js).
 *
 * @why The storage service migrated to a driver-based OSS provider, which mirrors
 *      Aliyun OSS so the same code path runs everywhere. NOT a Solo microservice
 *      (no services.json entry).
 *
 *      You usually do NOT need this: the storage service mounts the same server
 *      IN-PROCESS on its own port when provider=local (api/apps/storage/index.js),
 *      which is the default. Run this standalone only to put the object store in
 *      its own process / on its own host — then point the service at it with
 *      LOCAL_OSS_ENDPOINT, which also stops it from booting a second one.
 *      (Pre-v1.2.3 this was the ONLY way to serve bytes, and no production launcher
 *      started it: docs/feedback/done/storage-local-oss-server-never-started.md.)
 */
const fs = require('fs');
const path = require('path');
const { createLocalOssServer } = require('../api/apps/storage/oss/local-oss-server');

const root = process.env.LOCAL_OSS_ROOT || process.env.UPLOAD_DIR || path.join(__dirname, '../uploads/assets');
if (process.env.NODE_ENV === 'production' && !process.env.LOCAL_OSS_SECRET) {
    console.error('[local-oss] Refusing to start in production without LOCAL_OSS_SECRET (set a random secret via openssl rand -hex 24)');
    process.exit(1);
}
const secret = process.env.LOCAL_OSS_SECRET || 'solo-local-oss-dev-secret';
const bucket = process.env.LOCAL_OSS_BUCKET || 'solo';
const port = Number(process.env.LOCAL_OSS_PORT) || 8755;
const publicRead = process.env.LOCAL_OSS_PUBLIC_READ === 'true';

if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });

const server = createLocalOssServer({
    root,
    secret,
    bucket,
    publicRead,
    publicCacheControl: process.env.LOCAL_OSS_PUBLIC_CACHE_CONTROL !== undefined
        ? (['false', '0', 'no'].includes(String(process.env.LOCAL_OSS_PUBLIC_CACHE_CONTROL).trim().toLowerCase())
            ? false
            : (process.env.LOCAL_OSS_PUBLIC_CACHE_CONTROL.trim() || undefined))
        : undefined,
    thumbCache: process.env.LOCAL_OSS_THUMB_CACHE
        ? !['false', '0', 'no'].includes(String(process.env.LOCAL_OSS_THUMB_CACHE).trim().toLowerCase())
        : true,
    thumbCacheMaxBytes: Number.isFinite(Number(process.env.LOCAL_OSS_THUMB_CACHE_MAX_MB)) && Number(process.env.LOCAL_OSS_THUMB_CACHE_MAX_MB) > 0
        ? Math.floor(Number(process.env.LOCAL_OSS_THUMB_CACHE_MAX_MB) * 1024 * 1024)
        : undefined,
    thumbCacheMaxEntries: Number.isFinite(Number(process.env.LOCAL_OSS_THUMB_CACHE_MAX_ENTRIES)) && Number(process.env.LOCAL_OSS_THUMB_CACHE_MAX_ENTRIES) > 0
        ? Math.floor(Number(process.env.LOCAL_OSS_THUMB_CACHE_MAX_ENTRIES))
        : undefined,
    maxImageDim: Number.isFinite(Number(process.env.LOCAL_OSS_MAX_IMAGE_DIM)) && Number(process.env.LOCAL_OSS_MAX_IMAGE_DIM) > 0
        ? Math.floor(Number(process.env.LOCAL_OSS_MAX_IMAGE_DIM))
        : undefined,
    logger: { info: (m) => console.log(m), warn: (m) => console.warn(m), error: (m) => console.error(m) },
});

server.listen(port)
    .then((p) => console.log(`[local-oss] ready on :${p} (bucket=${bucket}, root=${root}, publicRead=${publicRead})`))
    .catch((e) => { console.error(`[local-oss] failed to start: ${e.message}`); process.exit(1); });
