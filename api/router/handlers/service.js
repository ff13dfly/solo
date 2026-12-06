const axios = require('axios');
const chalk = require('chalk');
const tweetnacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');
const config = require('../config');
const { enrichCapabilityMap, syncServiceCapabilities } = require('./capability');

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (obj, k) => Boolean(obj && typeof obj === 'object' && typeof k === 'string' && !PROTO_KEYS.has(k) && Object.prototype.hasOwnProperty.call(obj, k));

// --- SERVICE DISCOVERY (Z-HANDSHAKE) ---

/**
 * Perform a "Z-Handshake" to register a new microservice.
 * 
 * @param {string} inputUrl - The raw base URL of the downstream service.
 * @param {object} SERVICES - Global services registry.
 * @param {object} redisClient - Active Redis client for persistence.
 * @param {object} keypair - Router's identity keypair for signing the seed.
 * @param {object} CAPABILITY_MAP - Map to be populated with discovered methods.
 * 
 * @process
 *   1. GET /auth/seed: Fetch a unique challenge from the service.
 *   2. SIGN: Use the Router's secret key to sign the challenge.
 *   3. VERIFY: Send the signature back to the service to establish trust.
 *   4. INTROSPECT: Fetch 'methods' and optional 'entities' to build the capability map.
 * 
 * @why Establishes a cryptographically secure "Chain of Trust" between the Router 
 *      and its microservices without pre-shared keys.
 */
function isForbiddenServiceHost(rawHost) {
    const host = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return true;
    return (
        host === '169.254.169.254' ||
        host === '100.100.100.200' ||
        host === 'metadata.google.internal' ||
        host === '0.0.0.0' ||
        host === '::' ||
        host === '0:0:0:0:0:0:0:0' ||
        /^169\.254\./.test(host) ||
        /^fe[89ab][0-9a-f]:/.test(host) ||
        /^::ffff:169\.254\./.test(host) ||
        /^::ffff:a9fe:/.test(host) ||
        /^::ffff:0:0$/.test(host)
    );
}

async function addService(inputUrl, SERVICES, redisClient, keypair, CAPABILITY_MAP) {
    if (!inputUrl || typeof inputUrl !== 'string') {
        throw new Error('Invalid service URL');
    }
    let parsed;
    try {
        parsed = new URL(inputUrl);
    } catch (_) {
        throw new Error('Malformed service URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Service URL protocol must be http or https');
    }
    if (isForbiddenServiceHost(parsed.hostname)) {
        throw new Error('Service URL points to a forbidden address');
    }

    let baseUrl = inputUrl.replace(/\/$/, '').replace(/\/jsonrpc$/, '');
    console.log(chalk.cyan(`[Discovery] Initiating handshake with: ${baseUrl}`));

    // 1. Fetch Challenge Seed
    const seedRes = await axios.get(`${baseUrl}/auth/seed`, { timeout: 3000, maxRedirects: 0 });
    const { seed } = seedRes.data || {};
    if (!seed) throw new Error('Target service failed to provide a challenge seed');
    if (typeof seed !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(seed)) {
        throw new Error('Invalid challenge seed format');
    }

    // 2. Compute Signature
    const message = new TextEncoder().encode(seed);
    const signature = bs58.encode(tweetnacl.sign.detached(message, keypair.secretKey));

    // 3. Complete Handshake
    const verifyRes = await axios.post(`${baseUrl}/auth/verify`, {
        signature,
        publicKey: keypair.publicKey.toBase58()
    }, { timeout: 3000, maxRedirects: 0 });

    if (verifyRes.data.success) {
        // 4. Introspection Phase
        const methodRes = await axios.post(`${baseUrl}/jsonrpc`, {
            jsonrpc: '2.0',
            method: 'methods',
            id: 'handshake'
        }, { timeout: 5000, maxRedirects: 0 });

        let methods = [];
        let description = {};

        if (Array.isArray(methodRes.data.result)) {
            methods = methodRes.data.result;
        } else if (methodRes.data.result && methodRes.data.result.methods) {
            methods = methodRes.data.result.methods;
            description = methodRes.data.result.description || {};
        }

        // 5. Schema/Entity Discovery (Best Effort)
        let entities = {};
        try {
            const entitiesRes = await axios.post(`${baseUrl}/jsonrpc`, {
                jsonrpc: '2.0',
                method: 'entities',
                id: 'handshake'
            }, { timeout: 3000, maxRedirects: 0 });

            if (entitiesRes.data && entitiesRes.data.result) {
                entities = entitiesRes.data.result;
            }
        } catch (e) {
            // Non-fatal: Not all services support entity schema extraction
        }

        const serviceName = verifyRes.data.serviceName || `service_${Date.now()}`;
        if (typeof serviceName !== 'string' || !serviceName.trim() || PROTO_KEYS.has(serviceName)) {
            throw new Error('Invalid serviceName returned by target service');
        }
        const serviceVersion = verifyRes.data.version || 'v0.0.0';
        const safeMethods = Array.isArray(methods)
            ? methods.filter((m) => m && typeof m.name === 'string' && m.name && !PROTO_KEYS.has(m.name))
            : [];

        // Finalize Registry Entry
        SERVICES[serviceName] = {
            url: `${baseUrl}/jsonrpc`,
            methods: safeMethods,
            entities: entities,
            description: description,
            available: true,
            version: serviceVersion,
            lastLink: Date.now()
        };

        // Populate Capability Map for immediate use
        if (CAPABILITY_MAP) {
            syncServiceCapabilities(serviceName, `${baseUrl}/jsonrpc`, safeMethods, description, CAPABILITY_MAP);
        }

        // Persist to Redis
        if (redisClient && redisClient.isOpen) {
            await redisClient.set(config.redis.activeServicesKey, JSON.stringify(SERVICES));
            if (CAPABILITY_MAP) {
                await redisClient.set(config.redis.capabilityKey, JSON.stringify(CAPABILITY_MAP));
            }
        }

        console.log(chalk.green(`[Discovery] Service "${serviceName}" registered successfully (${methods.length} methods)`));
        return { serviceName, methods, version: serviceVersion };
    } else {
        throw new Error('Handshake verification rejected by target service');
    }
}

// --- RPC HANDLERS ---

/**
 * Factory for service-related administration RPC methods.
 */
function createServiceHandlers(SERVICES, CAPABILITY_MAP, redisClient) {
    return {
        /**
         * system.service.status
         * Verify connectivity to a downstream service and update its metadata.
         */
        async checkServiceStatus(params = {}, id, res) {
            const { serviceId } = params || {};
            const svc = hasOwn(SERVICES, serviceId) ? SERVICES[serviceId] : null;
            if (!svc) return res.json({ jsonrpc: '2.0', error: { code: -32004, message: 'Service not found in registry' }, id });

            try {
                const start = Date.now();

                // Perform a lightweight 'ping' to check liveness
                const pingRes = await axios.post(svc.url, {
                    jsonrpc: '2.0',
                    method: 'ping',
                    id: 'status-check'
                }, { timeout: 3000 });

                const latency = Date.now() - start;
                svc.lastLink = Date.now();
                svc.available = true;

                // Update basic metrics
                if (pingRes.data && pingRes.data.result) {
                    if (pingRes.data.result.version) svc.version = pingRes.data.result.version;
                }

                // Periodic Metadata Refresh (Entities & Methods)
                try {
                    // 1. Refresh Entities
                    const entitiesRes = await axios.post(svc.url, {
                        jsonrpc: '2.0',
                        method: 'entities',
                        id: 'status-check'
                    }, { timeout: 2000 });
                    if (entitiesRes.data && entitiesRes.data.result) {
                        svc.entities = entitiesRes.data.result;
                    }

                    // 2. Refresh Methods & Capability Map
                    const methodsRes = await axios.post(svc.url, {
                        jsonrpc: '2.0',
                        method: 'methods',
                        id: 'status-check'
                    }, { timeout: 2000 });

                    if (methodsRes.data && methodsRes.data.result) {
                        const rawMethods = Array.isArray(methodsRes.data.result)
                            ? methodsRes.data.result
                            : (methodsRes.data.result.methods || []);
                        const refreshedDesc = (!Array.isArray(methodsRes.data.result) && methodsRes.data.result.description)
                            ? methodsRes.data.result.description
                            : (svc.description || {});
                        const newMethods = rawMethods.filter((m) => m && typeof m.name === 'string' && m.name && !PROTO_KEYS.has(m.name));

                        svc.methods = newMethods;
                        svc.description = refreshedDesc;

                        // Patch CAPABILITY_MAP for this service (purges stale methods & keeps returns_schema/taskTimeoutMs)
                        if (CAPABILITY_MAP) {
                            syncServiceCapabilities(serviceId, svc.url, newMethods, refreshedDesc, CAPABILITY_MAP);
                        }
                    }

                    // 3. Refresh Events declaration (best effort)
                    try {
                        const eventsRes = await axios.post(svc.url, {
                            jsonrpc: '2.0',
                            method: 'events',
                            id: 'status-check'
                        }, { timeout: 2000 });
                        if (eventsRes.data && eventsRes.data.result) {
                            svc.events = eventsRes.data.result;
                        }
                    } catch (_) { /* service may not have events handler yet */ }

                } catch (e) {
                    console.warn(`[Discovery] Metadata refresh failed for ${serviceId}:`, e.message);
                }

                if (redisClient && redisClient.isOpen) {
                    await redisClient.set(config.redis.activeServicesKey, JSON.stringify(SERVICES));
                    if (CAPABILITY_MAP) {
                        await redisClient.set(config.redis.capabilityKey, JSON.stringify(CAPABILITY_MAP));
                    }
                }

                return res.json({
                    jsonrpc: '2.0',
                    result: {
                        status: 'online',
                        latency,
                        lastLink: svc.lastLink,
                        entities: svc.entities,
                        methods: svc.methods,
                        events: svc.events || null
                    },
                    id
                });
            } catch (e) {
                svc.available = false;
                if (redisClient && redisClient.isOpen) {
                    await redisClient.set(config.redis.activeServicesKey, JSON.stringify(SERVICES));
                }
                return res.json({ jsonrpc: '2.0', result: { status: 'offline', error: e.message }, id });
            }
        },

        /**
         * system.capability.list
         * Retrieve the filtered map of available capabilities for AI, public, or caller-permitted discovery.
         */
        capabilities(params, id, res, isAdmin = false, permit = null) {
            const systemApi = require('../logic/system');
            const result = { ...CAPABILITY_MAP };

            // Inject internal router registry metadata as virtual services
            Object.entries(systemApi).forEach(([method, meta]) => {
                result[method] = {
                    ...result[method],
                    ...meta,
                    service: result[method]?.service || 'router'
                };
            });

            // Admin bypass: access raw underlying map
            if (params?.all === true && isAdmin) {
                return res.json({ jsonrpc: '2.0', result, id });
            }

            // Filter for AI-ready, Publicly available, or explicitly permitted methods for this caller
            const discoveryMap = {};
            Object.entries(result).forEach(([key, val]) => {
                const allowedMethods = permit?.services?.[val.service];
                const explicitlyPermitted = Array.isArray(allowedMethods) && allowedMethods.includes(key);
                if (
                    val.ai === true ||
                    val.public === true ||
                    explicitlyPermitted
                ) {
                    discoveryMap[key] = val;
                }
            });

            return res.json({ jsonrpc: '2.0', result: discoveryMap, id });
        },

        /**
         * system.service.list
         * Return a full manifest of all registered microservices.
         */
        listServices(id, res) {
            const list = Object.entries(SERVICES).map(([id, svc]) => ({
                id,
                url: svc.url,
                available: svc.available,
                status: svc.available ? 'online' : 'offline',
                lastSeen: svc.lastLink ? new Date(svc.lastLink).toISOString() : null,
                version: svc.version,
                description: svc.description,
                methods: svc.methods || [],
                entities: svc.entities || {}
            }));
            return res.json({ jsonrpc: '2.0', result: list, id });
        },

        /**
         * system.remove_service
         * Deregister a service and clean up all associated capabilities immediately.
         */
        async removeService(params = {}, id, res) {
            const safeParams = params || {};
            const serviceId = safeParams.serviceId || safeParams.name;
            if (hasOwn(SERVICES, serviceId)) {
                delete SERVICES[serviceId];

                // Cascade Deletion: Remove methods from capability map
                Object.keys(CAPABILITY_MAP).forEach(key => {
                    if (CAPABILITY_MAP[key].service === serviceId) {
                        delete CAPABILITY_MAP[key];
                    }
                });

                if (redisClient && redisClient.isOpen) {
                    await redisClient.set(config.redis.activeServicesKey, JSON.stringify(SERVICES));
                    await redisClient.set(config.redis.capabilityKey, JSON.stringify(CAPABILITY_MAP));
                }

                console.log(chalk.yellow(`[Discovery] Service "${serviceId}" removed by administrator`));
                return res.json({ jsonrpc: '2.0', result: { success: true }, id });
            } else {
                return res.json({ jsonrpc: '2.0', error: { code: -32004, message: 'Service not found in registry' }, id });
            }
        }
    };
}

// --- BOOTSTRAP HELPERS ---

/**
 * Ensure the default Administrator service is present in the registry.
 */
function ensureAdministratorService(SERVICES, adminUrl) {
    if (!SERVICES.administrator) {
        SERVICES.administrator = {
            url: `${adminUrl}/jsonrpc`,
            methods: [],
            available: true,
            version: 'internal',
            lastLink: Date.now()
        };
        console.log('[Bootstrap] Administrator service linked (default)');
    }
}

module.exports = { createServiceHandlers, addService, ensureAdministratorService };
