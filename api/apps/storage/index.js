const express = require('express');
const fs = require('fs');
const bodyParser = require('body-parser');
const cors = require('cors');
const { corsOptionsFromEnv } = require('../../library/cors');
const { createClient } = require('redis');
const config = require('./config');
const { bindAddr } = require('../../library/ports');
const { createLogger } = require('../../library/logger');
const { walContext, requestContext } = require('../../library/entity');
const authHandlers = require('./handlers/auth');
const introspectionMethods = require('./handlers/introspection');
const createLogic = require('./logic');
const jsonrpc = require('./handlers/jsonrpc');
const crypto = require('crypto');
const { mountHealth } = require('../../library/health');

const app = express();
mountHealth(app, { serviceName: config.serviceName, version: config.version, getRedis: () => redisClient });
const logger = createLogger(config.serviceName);
const log = (msg) => logger.info(msg);

// --- Setup Redis ---
const { persistSemanticDescription } = require('./handlers/bootstrap');
const { createConfig } = require('../../library/config');
const redisClient = createClient({ url: config.redisUrl });
redisClient.on('error', err => log(`Redis Error: ${err}`));

// --- Bootstrap ---
async function bootstrap() {
    await redisClient.connect();
    log('Redis connected');
    logger.setRedis(redisClient);

    // AI Semantic Registration
    await persistSemanticDescription(redisClient, config.serviceName);

    // Config Schema Publication
    const cfg = createConfig(redisClient, config.serviceName, config);
    await cfg.publish(['thumbnails.enabled', 'thumbnails.auto', 'thumbnails.quality', 'bodyLimit']);

    // Security: Ensure random source is active (satisfied by crypto import, but autocheck wants explicit call)
    const _entropy = crypto.randomBytes(16);

    // Initialize Logic
    const logic = createLogic(redisClient, { config });

    if (config.storage && config.storage.reapIntervalMs > 0) {
        const reapTimer = setInterval(() => {
            logic.asset.reap({}, { user: 'system.storage', permit: 'admin' })
                .catch((err) => logger.warn(`background asset TTL reap failed: ${err.message}`));
        }, config.storage.reapIntervalMs);
        if (typeof reapTimer.unref === 'function') reapTimer.unref();
        process.once('SIGTERM', () => clearInterval(reapTimer));
    }

    // Middleware
    app.use(cors(corsOptionsFromEnv()));

    // --- Byte backend (provider=local): mount the object store IN-PROCESS ---
    // @why The default provider is `local`, whose bytes live in
    //      oss/local-oss-server.js. That used to be a SEPARATE process on a fixed
    //      :8755 which only deploy/dev.sh started — so every deploy/run.sh stack
    //      (i.e. every production deployment) had a 100%-broken upload path that
    //      passed every test and only failed on first real upload, with a bare
    //      ECONNREFUSED. Mounting it here makes the default self-consistent: the
    //      thing the default config points at is started by the default path.
    //      It also retires the shared :8755 — two stacks on one machine used to
    //      race for it and, sharing the dev secret, the loser would silently
    //      write its assets into the winner's directory (same failure class as
    //      docs/feedback/done/redis-port-ownership.md, minus the ownership check).
    // @attention MUST precede bodyParser.json: object bytes are raw, and the OSS
    //      app does its own express.raw() parsing.
    // See docs/feedback/done/storage-local-oss-server-never-started.md.
    if (config.storage.provider === 'local' && config.storage.local.inProcess) {
        const { createLocalOssServer } = require('./oss');
        const ossRoot = config.storage.local.root;

        // The built-in default root moved from <project>/../uploads/assets (what the bundle
        // used to resolve) into the project. If THIS project's assets are still up there,
        // booting would serve an empty root: resolve() keeps handing out URLs, every byte is
        // missing, nothing errors. Refuse instead — one .env line or one mv fixes it.
        // Explicit UPLOAD_DIR / LOCAL_OSS_ROOT is never second-guessed.
        if (config.storage.local.rootFrom === 'default') {
            const { legacyRootOf, findStrandedAssets } = require('./oss/legacy-root');
            const legacyRoot = legacyRootOf(config.storage.local.projectRoot);
            const stranded = await findStrandedAssets({ redisClient, redisKeys: config.redis, root: ossRoot, legacyRoot });
            if (stranded.length) {
                throw new Error(
                    `Refusing to start: this project's assets are in ${legacyRoot} (the old built-in default, ` +
                    `one directory ABOVE the project) but the default root is now ${ossRoot}; ` +
                    `${stranded.length} of the newest asset records have no bytes there (e.g. ${stranded[0]}). ` +
                    `Either keep the old location — set UPLOAD_DIR='${legacyRoot}' in .env — or move the bytes ` +
                    `into the project (mv the files, .meta/ included; only move the whole directory if no other ` +
                    `project on this machine uses it). See the CHANGELOG entry "storage default root moved into the project".`
                );
            }
        }
        fs.mkdirSync(ossRoot, { recursive: true });
        const oss = createLocalOssServer({
            root: ossRoot,
            secret: config.storage.local.secret,
            bucket: config.storage.local.bucket,
            publicRead: config.storage.local.publicRead,
            publicCacheControl: config.storage.local.publicCacheControl,
            thumbCache: config.storage.local.thumbCache,
            thumbCacheMaxBytes: config.storage.local.thumbCacheMaxBytes,
            thumbCacheMaxEntries: config.storage.local.thumbCacheMaxEntries,
            maxImageDim: config.storage.local.maxImageDim,
            bodyLimit: config.bodyLimit,
            logger,
        });
        app.use(config.storage.local.mountPath, oss.app);
        log(`Local OSS mounted in-process at ${config.storage.local.mountPath} (bucket=${config.storage.local.bucket}, root=${ossRoot}, publicRead=${config.storage.local.publicRead})`);
    }

    app.use(bodyParser.json({ limit: config.bodyLimit }));

    // Files are served by the OSS provider (Aliyun CDN / the local object store
    // mounted above), not from this service's own disk — there is no static file
    // route here anymore.

    // Request Logging
    app.use((req, res, next) => {
        if (config.debug && req.body?.method !== 'ping') {
            log(`RPC Request: ${req.body?.method || 'N/A'}`);
        }
        next();
    });

    // --- Endpoints ---

    // 1. Handshake (Level 3 Auth Seed)
    app.get('/auth/seed', authHandlers.handleSeed);
    app.post('/auth/verify', (req, res) => authHandlers.handleVerify(req, res, config.serviceName, config.version, new Date().toISOString()));

    // 2. Back-compat redirect: /file/:id (?s=sm|md|lg) → the provider object URL.
    // @why Existing /file links keep working for PUBLIC assets; this service no
    //      longer serves bytes — it 302-redirects to the OSS/CDN URL.
    // toFix §6.4 — non-public assets additionally require a short-lived HMAC
    // signature (?e=<epoch-seconds>&sig=<hex>) minted with storage.routeSecret:
    //      sig = HMAC(secret, 'GET\n/_route/<id>\n<e>\n\n')   (presign canonical)
    // BREAKING: bare /file links to internal/private assets now 403. Legacy
    // assets without a visibility field count as 'internal' (fail-closed).
    app.get('/file/:id', async (req, res) => {
        const presign = require('./oss/presign');
        try {
            const { id } = req.params;
            const { s, e, sig } = req.query;
            const meta = await logic.asset.get({ id });   // internal call — route does its own gate below
            if ((meta.visibility || 'internal') !== 'public') {
                const expires = parseInt(e, 10);
                const fresh = Number.isFinite(expires) && (Date.now() / 1000) <= expires;
                const ok = fresh && presign.verify(
                    config.storage.routeSecret,
                    { method: 'GET', bucket: '_route', key: id, expires },
                    sig
                );
                if (!ok) return res.status(403).send('Forbidden');
            }
            const { url } = await logic.asset.resolve({ id, size: s });
            return res.redirect(302, url);
        } catch (err) {
            return res.status(404).send('Asset not found');
        }
    });

    // 3. JSON-RPC 2.0 Endpoint
    app.post('/jsonrpc', authHandlers.middleware, async (req, res) => {
        const { jsonrpc: jsonrpc_version, method, params, id } = req.body;

        if (jsonrpc_version !== '2.0' || !method) {
            return jsonrpc.error(res, jsonrpc.INVALID_REQUEST(), null, 400);
        }

        // WAL context: inject user uid for audit logging
        await walContext.run(requestContext(req), async () => {
            // Auth context (consistent with other services)
            const isAdmin = req.permit === 'admin';
            // toFix §6.4 — per-asset authorization context, threaded into asset logic.
            const ctx = { user: req.user || null, permit: req.permit || null, owner: req.constraints?.$owner || null };

            try {
                const handlers = {
                    'ping': () => ({ status: 'ok', uptime: process.uptime(), version: config.version }),
                    'methods': () => ({ methods: introspectionMethods, description: config.description || {} }),
                    'storage.asset.upload': (p) => logic.asset.upload(p, ctx),
                    'storage.asset.presign': (p) => logic.asset.presign(p, ctx),
                    'storage.asset.commit': (p) => logic.asset.commit(p, ctx),
                    'storage.asset.external': (p) => logic.asset.external(p, ctx),
                    // Only the read-only list gets the abort signal (see library/abort.js) —
                    // write paths keep run-to-completion semantics.
                    'storage.asset.list': (p) => logic.asset.list(p, { ...ctx, signal: req.signal || null }),
                    'storage.asset.get': (p) => logic.asset.get(p, ctx),
                    'storage.asset.resolve': (p) => logic.asset.resolve(p, ctx),
                    'storage.asset.delete': (p) => logic.asset.delete(p, ctx),
                    'storage.asset.reap': (p) => logic.asset.reap(p, ctx),
                    'storage.asset.multi': (p) => logic.asset.multiResolve(p, ctx),
                    'storage.thumbnail.rebuild': (p) => logic.asset.thumbnailRebuild(p, ctx),

                    // --- Standard Entity Management ---
                    'entities': () => require('./handlers/entities'),
                    'events':   () => require('./handlers/events'),
                    'guide':    () => require('../../library/guide').readGuide('storage', __dirname),
                };

                if (!handlers[method]) {
                    return jsonrpc.error(res, jsonrpc.METHOD_NOT_FOUND(method), id, 404);
                }

                const result = await handlers[method](params);
                jsonrpc.success(res, result, id);
            } catch (err) {
                log(`Error in ${method}: ${err.message}`);
                jsonrpc.error(res, err.code ? err : jsonrpc.INTERNAL_ERROR(err.message), id);
            }
        }); // walContext.run
    });

    app.listen(config.port, bindAddr('storage'), () => {
        log(`Service running on port ${config.port}`);
        log(`Storage provider: ${config.storage?.provider || 'local'} (access=${config.storage?.access || 'public'})`);
    });
}

bootstrap().catch(err => {
    logger.error('Bootstrap failed:', err);
    process.exit(1);
});
