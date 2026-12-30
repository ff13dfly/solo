const express = require('express');
const cors = require('cors');
const { corsOptionsFromEnv } = require('../../library/cors');
const bodyParser = require('body-parser');
const config = require('./config');
const { bindAddr } = require('../../library/ports');
const { createLogger } = require('../../library/logger');
const { mountHealth } = require('../../library/health');
const { walContext, requestContext } = require('../../library/entity');

const { initializeRedis } = require('./handlers/bootstrap');
const { createRelay } = require('../../library/relay');
const authHandlers = require('./handlers/auth');
const introspectionMethods = require('./handlers/introspection');
const entityDefinitions = require('./handlers/entities');
const createLogic = require('./logic');
const jsonrpc = require('./handlers/jsonrpc');

// --- SERVICE CONSTANTS ---
const STARTUP_TIME = new Date().toISOString();
const app = express();
const PORT = config.port;

// --- MUTABLE SERVICE STATE (assigned in bootstrap; were implicit globals before) ---
let redisClient = null;
let Methods = null;
let relay = null;

// --- LOGGER ---
const logger = createLogger(config.serviceName); 

// --- MIDDLEWARE ---

app.use(cors(corsOptionsFromEnv()));
app.use(bodyParser.json({ limit: config.bodyLimit }));

/**
 * Request Logger
 * @why Provides visibility into incoming traffic for the Gateway service.
 */
app.use((req, res, next) => {
    if (config.debug) {
        logger.debug(`INCOMING: ${req.method} ${req.originalUrl}`);
    }
    next();
});

/**
 * Middleware: Level 3 Security (Router Auth)
 * @why Ensures that only the trusted Router can access Gateway capabilities.
 */
// --- HEALTH ENDPOINTS — public (mounted BEFORE router-auth so probes need no token) ---
mountHealth(app, { serviceName: config.serviceName, version: config.version, getRedis: () => redisClient });

app.use(authHandlers.middleware);

// --- BOOTSTRAP ---
(async () => {
    try {
        redisClient = await initializeRedis(config.serviceName);
        logger.setRedis(redisClient); // Bind Redis for auto-error reporting

        // §7.7 — outbound relay (system.gateway bot): attachments fetch bytes from storage,
        // FAILED delivery events go out via event.emit. Dormant until RELAY:TOKEN:gateway
        // is seeded (deploy/seed-bots.js from bot-permits.js) — absence degrades to
        // "no attachments + ledger-row-only failures", it never blocks plain sends.
        relay = createRelay({ redis: redisClient, serviceName: config.serviceName, routerUrl: config.routerUrl });

        Methods = createLogic(redisClient, { serviceName: config.serviceName, config, logger, relay });

        // Start Server
        app.listen(PORT, bindAddr('gateway'), () => {
            logger.info(`Service running on port ${PORT}`);
            logger.info(`Targeting Router at: ${config.routerUrl}`);
        });
    } catch (e) {
        logger.error(`Startup Failed:`, e);
        process.exit(1);
    }
})();

// --- AUTH ENDPOINTS ---

/**
 * Handshake endpoints for the Router to establish a trusted cryptographic link.
 */
app.get('/auth/seed', authHandlers.handleSeed);
app.post('/auth/verify', (req, res) => authHandlers.handleVerify(req, res, config.serviceName, config.version, STARTUP_TIME));

// --- JSON-RPC ENDPOINT ---

/**
 * Primary RPC Gateway
 * @why Implements the JSON-RPC 2.0 protocol for Gateway capabilities (Email, SMS, Echo).
 * @attention 
 *   - Most methods require Level 3 Router authorization.
 *   - Errors are automatically reported to the centralized telemetry system.
 */
app.post('/jsonrpc', async (req, res) => {
    if (!Methods) return jsonrpc.error(res, jsonrpc.SERVICE_NOT_READY(), null, 503);

    const { jsonrpc: jsonrpc_version, method, params, id } = req.body;

    await walContext.run(requestContext(req), async () => {
        try {
            // Method-level access is the Router's job (checkAccess); this mirrors the fleet
            // convention (notification.token.*) of double-gating the relay-token lifecycle only.
            const requireAdmin = () => { if (req.permit !== 'admin') throw jsonrpc.UNAUTHORIZED(); };

        const handlers = {
            // System
            'ping':    () => ({ status: 'ok', service: config.serviceName, version: config.version, uptime: STARTUP_TIME }),
            'methods': () => ({ methods: introspectionMethods, description: config.description || {} }),
            'entities': () => entityDefinitions,
            'events':   () => require('./handlers/events'),

            'guide':    () => require('../../library/guide').readGuide('gateway', __dirname),
            // Gateway
            'gateway.echo': (p) => Methods.gateway.echo(p),

            // SMTP
            'gateway.smtp.create': (p) => Methods.smtp.create(p),
            'gateway.smtp.get':    (p) => Methods.smtp.get(p),
            'gateway.smtp.list':   (p) => Methods.smtp.list(p),
            'gateway.smtp.update': (p) => Methods.smtp.update(p),
            'gateway.smtp.delete': (p) => Methods.smtp.delete(p),
            'gateway.smtp.test':   (p) => Methods.smtp.test(p),

            // IMAP
            'gateway.imap.create': (p) => Methods.imap.create(p),
            'gateway.imap.get':    (p) => Methods.imap.get(p),
            'gateway.imap.list':   (p) => Methods.imap.list(p),
            'gateway.imap.update': (p) => Methods.imap.update(p),
            'gateway.imap.delete': (p) => Methods.imap.delete(p),
            'gateway.imap.test':   (p) => Methods.imap.test(p),
            'gateway.imap.poll':   (p) => Methods.imap.poll(p),

            // Email Templates
            'gateway.email.template.create': (p) => Methods.email.template.create(p),
            'gateway.email.template.get':    (p) => Methods.email.template.get(p),
            'gateway.email.template.list':   (p) => Methods.email.template.list(p),
            'gateway.email.template.update': (p) => Methods.email.template.update(p),
            'gateway.email.template.delete': (p) => Methods.email.template.delete(p),

            // Email Send
            'gateway.email.send': (p) => Methods.email.send(p, {
                user: req.user || null,
                permit: req.permit || null,
                owner: req.constraints?.$owner || null,
            }),

            // SMS Templates
            'gateway.sms.template.create': (p) => Methods.sms.template.create(p),
            'gateway.sms.template.get':    (p) => Methods.sms.template.get(p),
            'gateway.sms.template.list':   (p) => Methods.sms.template.list(p),
            'gateway.sms.template.update': (p) => Methods.sms.template.update(p),
            'gateway.sms.template.delete': (p) => Methods.sms.template.delete(p),

            // SMS Send
            'gateway.sms.send': (p) => Methods.sms.send(p),

            // Outbound Webhook Send
            'gateway.webhook.send': (p) => Methods.webhook.send(p),

            // Delivery Ledger (+ receipt flow-back from provider webhooks via ingress consumers)
            'gateway.delivery.get':    (p) => Methods.delivery.get(p),
            'gateway.delivery.list':   (p) => Methods.delivery.list(p),
            'gateway.delivery.update': (p) => Methods.delivery.update(p),

            // Channel probes (credentials wired? read-only, sends nothing)
            'gateway.channel.test': (p) => Methods.channel.test(p),

            // §7.7 — admin-only token lifecycle for the internal-call relay (system.gateway)
            'gateway.token.set':    async (p) => { requireAdmin(); await relay.setToken(p); return { ok: true }; },
            'gateway.token.status': async () => { requireAdmin(); return relay.status(); },
            'gateway.token.clear':  async () => { requireAdmin(); await relay.clear(); return { ok: true }; },

            // Image Processing
            'gateway.rmbg.cutout': (p) => Methods.rmbg.cutout(p)
        };

        if (!handlers[method]) {
            return jsonrpc.error(res, jsonrpc.METHOD_NOT_FOUND(method), id, 404);
        }

        const result = await handlers[method](params);
        jsonrpc.success(res, result, id);
    } catch (err) {
        // Auto-reported to Redis via logger
        // Downgrade "Method entities not found" to warn (expected for services without entities)
        if (err.message && err.message.includes('Method entities not found')) {
            logger.warn(`Introspection:`, err.message);
        } else {
            logger.error(`Error:`, err, { request: params });
        }
        
            jsonrpc.error(res, typeof err.code === 'number' ? err : jsonrpc.INTERNAL_ERROR(err.message), id);
        }
    });
});

// --- SERVER STARTUP ---

app.listen = ((original) => {
    // Wrap listen to provide standard startup logging if not handled in bootstrap
    return original;
})(app.listen);
