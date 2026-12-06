const axios = require('axios');
const tweetnacl = require('tweetnacl');
const bs58 = require('bs58').default || require('bs58');
const { createServiceHandlers, addService, ensureAdministratorService } = require('../handlers/service');

jest.mock('axios');

class MockRedisClient {
    constructor() { this.data = new Map(); this.isOpen = true; }
    async set(key, val) { this.data.set(key, val); }
}

class MockResponse {
    constructor() {
        this.sentData = null;
        this.statusCode = 200;
    }
    json(data) { this.sentData = data; return this; }
}

describe('Service Handlers', () => {

    let SERVICES, CAPABILITY_MAP, redisClient;
    const keypair = {
        publicKey: {
            toBase58: () => 'MockPublicKey123'
        },
        secretKey: new Uint8Array(64)
    };

    beforeEach(() => {
        SERVICES = {};
        CAPABILITY_MAP = {};
        redisClient = new MockRedisClient();
        jest.clearAllMocks();
    });

    describe('addService (Handshake)', () => {
        const inputUrl = 'http://test-service';
        const seed = 'randomSeed123';

        test('should successfully handshake and add service', async () => {
            // Mock responses
            axios.get.mockResolvedValue({ data: { seed } });
            axios.post.mockImplementation((url) => {
                if (url.includes('/auth/verify')) return Promise.resolve({ data: { success: true, serviceName: 'test_svc', version: '1.0' } });
                if (url.includes('/jsonrpc')) return Promise.resolve({ data: { result: [{ name: 'test.method' }] } });
                return Promise.reject(new Error('Unknown URL'));
            });

            const result = await addService(inputUrl, SERVICES, redisClient, { publicKey: keypair.publicKey, secretKey: keypair.secretKey }, CAPABILITY_MAP);
            
            expect(result.serviceName).toBe('test_svc');
            expect(SERVICES['test_svc']).toBeDefined();
            expect(SERVICES['test_svc'].url).toContain(inputUrl);
            expect(CAPABILITY_MAP['test.method']).toBeDefined();
        });

        test('should fail if no seed received', async () => {
             axios.get.mockResolvedValue({ data: {} }); // No seed
             await expect(addService(inputUrl, SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Target service failed to provide a challenge seed');
        });

        test('should fail if verification fails', async () => {
            axios.get.mockResolvedValue({ data: { seed } });
            axios.post.mockResolvedValueOnce({ data: { success: false } }); // Verify fail

            await expect(addService(inputUrl, SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Handshake verification rejected by target service');
        });

        test('should reject invalid or forbidden URLs', async () => {
            await expect(addService('', SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Invalid service URL');
            await expect(addService('not-a-url', SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Malformed service URL');
            await expect(addService('ftp://example.com', SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Service URL protocol must be http or https');
            await expect(addService('http://169.254.169.254/latest', SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Service URL points to a forbidden address');
            await expect(addService('http://[::ffff:169.254.169.254]/latest', SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Service URL points to a forbidden address');
            await expect(addService('http://100.100.100.200/latest', SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Service URL points to a forbidden address');
            await expect(addService('http://0.0.0.0:3000', SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Service URL points to a forbidden address');
        });

        test('should reject non-alphanumeric / JSON-shaped seed to prevent signing oracle (P0-5)', async () => {
            axios.get.mockResolvedValue({ data: { seed: JSON.stringify({ iss: 'router', sub: 'admin', isAdmin: true }) } });
            await expect(addService(inputUrl, SERVICES, redisClient, keypair, CAPABILITY_MAP))
                .rejects.toThrow('Invalid challenge seed format');
            expect(axios.post).not.toHaveBeenCalled();
        });
    });

    describe('ensureAdministratorService', () => {
        test('should add administrator if missing', () => {
            ensureAdministratorService(SERVICES, 'http://admin-svc');
            expect(SERVICES.administrator).toBeDefined();
            expect(SERVICES.administrator.url).toBe('http://admin-svc/jsonrpc');
        });

        test('should not overwrite existing administrator', () => {
            SERVICES.administrator = { url: 'old-url' };
            ensureAdministratorService(SERVICES, 'http://new-url');
            expect(SERVICES.administrator.url).toBe('old-url');
        });
    });

    describe('System Handlers', () => {
        let handlers;

        beforeEach(() => {
             SERVICES['svc1'] = { url: 'http://svc1', methods: [] };
             handlers = createServiceHandlers(SERVICES, CAPABILITY_MAP, redisClient);
        });

        test('listServices - should return list', () => {
            const res = new MockResponse();
            handlers.listServices(1, res);
            expect(res.sentData.result).toHaveLength(1);
            expect(res.sentData.result[0].id).toBe('svc1');
        });

        test('capabilities - should return map and include caller-permitted ai:false methods', () => {
             CAPABILITY_MAP['m1'] = { service: 'svc1', ai: true };
             CAPABILITY_MAP['fulfillment.instance.transition'] = { service: 'fulfillment', ai: false };
             CAPABILITY_MAP['fulfillment.instance.override']   = { service: 'fulfillment', ai: false };

             // Guest / no permit: sees only ai:true / public:true
             const resGuest = new MockResponse();
             handlers.capabilities({}, 1, resGuest, false, null);
             expect(resGuest.sentData.result.m1).toBeDefined();
             expect(resGuest.sentData.result['fulfillment.instance.transition']).toBeUndefined();

             // Non-admin sentinel with explicit permit for fulfillment.instance.transition:
             // sees m1 + transition, but NOT override
             const sentinelPermit = {
                 allow_all: false,
                 services: { fulfillment: ['fulfillment.instance.transition'] },
             };
             const resSentinel = new MockResponse();
             handlers.capabilities({ all: true }, 2, resSentinel, false, sentinelPermit);
             expect(resSentinel.sentData.result.m1).toBeDefined();
             expect(resSentinel.sentData.result['fulfillment.instance.transition']).toBeDefined();
             expect(resSentinel.sentData.result['fulfillment.instance.override']).toBeUndefined();

             // Non-admin with service wildcard ['*'] does NOT leak ai:false admin-only methods
             const wildcardPermit = {
                 allow_all: false,
                 services: { fulfillment: ['*'] },
             };
             const resWildcard = new MockResponse();
             handlers.capabilities({}, 3, resWildcard, false, wildcardPermit);
             expect(resWildcard.sentData.result.m1).toBeDefined();
             expect(resWildcard.sentData.result['fulfillment.instance.override']).toBeUndefined();

             // Admin without params.all === true gets filtered discovery map; with params.all === true gets raw map
             const adminPermit = { allow_all: true, services: {} };
             const resAdminFiltered = new MockResponse();
             handlers.capabilities({}, 4, resAdminFiltered, true, adminPermit);
             expect(resAdminFiltered.sentData.result['fulfillment.instance.override']).toBeUndefined();

             const resAdminAll = new MockResponse();
             handlers.capabilities({ all: true }, 5, resAdminAll, true, adminPermit);
             expect(resAdminAll.sentData.result['fulfillment.instance.override']).toBeDefined();
        });

        test('removeService - should remove service and caps', async () => {
             CAPABILITY_MAP['m1'] = { service: 'svc1' };
             const res = new MockResponse();
             
             await handlers.removeService({ serviceId: 'svc1' }, 1, res);
             
             expect(res.sentData.result.success).toBe(true);
             expect(SERVICES['svc1']).toBeUndefined();
             expect(CAPABILITY_MAP['m1']).toBeUndefined();
        });

        test('removeService - error if not found', async () => {
             const res = new MockResponse();
             await handlers.removeService({ serviceId: 'unknown' }, 1, res);
             expect(res.sentData.error).toBeDefined();
        });
        
        test('checkServiceStatus - success', async () => {
            axios.post.mockResolvedValue({ data: { result: [] } });
            const res = new MockResponse();
            
            await handlers.checkServiceStatus({ serviceId: 'svc1' }, 1, res);
            
            expect(res.sentData.result.status).toBe('online');
            expect(SERVICES['svc1'].available).toBe(true);
        });

        test('checkServiceStatus - offline', async () => {
             axios.post.mockRejectedValue(new Error('Network Error'));
             const res = new MockResponse();
             
             await handlers.checkServiceStatus({ serviceId: 'svc1' }, 1, res);
             
             expect(res.sentData.result.status).toBe('offline');
             expect(SERVICES['svc1'].available).toBe(false);
        });

        test('run-2 [A-2/A-4]: blocks __proto__/constructor pollution and syncs returns_schema + taskTimeoutMs + purges stale methods', async () => {
            const resProto = new MockResponse();
            await handlers.checkServiceStatus({ serviceId: '__proto__' }, 1, resProto);
            expect(resProto.sentData.error).toMatchObject({ code: -32004 });
            expect(({}).available).toBeUndefined();

            const resRemoveProto = new MockResponse();
            await handlers.removeService({ serviceId: 'constructor' }, 2, resRemoveProto);
            expect(resRemoveProto.sentData.error).toMatchObject({ code: -32004 });

            // Stale method cleanup + returns_schema & taskTimeoutMs preservation on checkServiceStatus
            CAPABILITY_MAP['svc1.old.method'] = { service: 'svc1', public: true };
            axios.post.mockImplementation((_url, body) => {
                if (body.method === 'ping') return Promise.resolve({ data: { result: { version: '1.2.0' } } });
                if (body.method === 'entities') return Promise.resolve({ data: { result: {} } });
                if (body.method === 'methods') {
                    return Promise.resolve({
                        data: {
                            result: [
                                {
                                    name: 'svc1.new.step',
                                    params: [],
                                    returns_schema: [{ name: 'ok', type: 'boolean', required: true }],
                                    taskTimeoutMs: 45000,
                                },
                                { name: '__proto__', public: true },
                            ],
                        },
                    });
                }
                return Promise.resolve({ data: { result: null } });
            });

            const resRefresh = new MockResponse();
            await handlers.checkServiceStatus({ serviceId: 'svc1' }, 3, resRefresh);
            expect(CAPABILITY_MAP['svc1.old.method']).toBeUndefined();
            expect(CAPABILITY_MAP['svc1.new.step']).toMatchObject({
                service: 'svc1',
                taskTimeoutMs: 45000,
                returns_schema: [{ name: 'ok', type: 'boolean', required: true }],
            });
            expect(({}).public).toBeUndefined();
        });
    });

});
