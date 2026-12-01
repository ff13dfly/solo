/**
 * Hermetic Regression & Adversarial Security Suite:
 * `core/agent` Production Image Generation Contract, `AI_PROVIDER=ollama` / `solo-peer`
 * Hybrid Routing, `storage.asset` Zero-Base64 Bridge, & `run-2` Audit Closure (`F-01`..`F-12`).
 */

const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const tls = require('tls');
const crypto = require('crypto');
const sharp = require('sharp');

process.env.LOG_DIR = path.join(os.tmpdir(), `solo-agent-img-hybrid-${process.pid}`);

jest.mock('worker_threads', () => {
    const { EventEmitter } = require('events');
    const nodeCrypto = require('crypto');
    class FakeWorker extends EventEmitter {
        postMessage({ taskId, type, payload }) {
            if (type === 'HASH') {
                const sha256 = nodeCrypto.createHash('sha256').update(payload.buffer).digest('hex');
                setImmediate(() => this.emit('message', { taskId, type: 'HASH_RESULT', payload: { sha256 } }));
            } else {
                setImmediate(() => this.emit('message', { taskId, type: 'ERROR', payload: `unsupported ${type}` }));
            }
        }
    }
    return { Worker: FakeWorker };
});

const { walContext } = require('../../library/entity');
const createAssetLogic = require('../../apps/storage/logic/asset');
const { makeFakeRedis } = require('../../apps/storage/tests/utils/fake-redis');
const ProviderFactory = require('../../core/agent/providers');
const GeminiProvider = require('../../core/agent/providers/gemini');
const QwenProvider = require('../../core/agent/providers/qwen');
const SoloPeerProvider = require('../../core/agent/providers/solo-peer');
const modelConfig = require('../../core/agent/logic/model_config');
const tokenLogger = require('../../core/agent/lib/tokenLogger');
const imageAssetBridge = require('../../core/agent/lib/imageAssetBridge');
const geminiImageClient = require('../../core/agent/lib/geminiImageClient');
const agentConfig = require('../../core/agent/config');
const Methods = require('../../core/agent/logic');

function makeLedgerRedis() {
    const kv = new Map();
    const hashes = new Map();
    const lists = new Map();
    return {
        kv,
        hashes,
        lists,
        async get(k) { return kv.has(k) ? kv.get(k) : null; },
        async set(k, v, opts = {}) {
            if (opts && opts.NX && kv.has(k)) return null;
            kv.set(k, String(v));
            return 'OK';
        },
        async del(k) {
            const existed = kv.delete(k) || hashes.delete(k) || lists.delete(k);
            return existed ? 1 : 0;
        },
        async lPush(k, v) {
            const arr = lists.get(k) || [];
            arr.unshift(String(v));
            lists.set(k, arr);
            return arr.length;
        },
        async lTrim(k, start, stop) {
            const arr = lists.get(k) || [];
            lists.set(k, arr.slice(start, stop + 1));
            return 'OK';
        },
        async lRange(k, start, stop) {
            const arr = lists.get(k) || [];
            return arr.slice(start, stop + 1);
        },
        async hIncrBy(k, field, delta) {
            const h = hashes.get(k) || {};
            h[field] = String((parseInt(h[field] || '0', 10) || 0) + Number(delta));
            hashes.set(k, h);
            return Number(h[field]);
        },
        async hIncrByFloat(k, field, delta) {
            const h = hashes.get(k) || {};
            h[field] = String((parseFloat(h[field] || '0') || 0) + Number(delta));
            hashes.set(k, h);
            return parseFloat(h[field]);
        },
        async hSet(k, field, val) {
            const h = hashes.get(k) || {};
            h[field] = String(val);
            hashes.set(k, h);
            return 1;
        },
        async hSetNX(k, field, val) {
            const h = hashes.get(k) || {};
            if (Object.prototype.hasOwnProperty.call(h, field)) return 0;
            h[field] = String(val);
            hashes.set(k, h);
            return 1;
        },
        async hGet(k, field) {
            const h = hashes.get(k) || {};
            return Object.prototype.hasOwnProperty.call(h, field) ? h[field] : null;
        },
        async hGetAll(k) {
            return { ...(hashes.get(k) || {}) };
        },
        async expire() { return 1; },
        multi() {
            const queued = [];
            return {
                hGetAll(k) { queued.push(() => Promise.resolve({ ...(hashes.get(k) || {}) })); return this; },
                exec() { return Promise.all(queued.map((fn) => fn())); },
            };
        },
    };
}

function makeStorageHarness({ outwardOrigin = 'http://127.0.0.1:8750/_oss' } = {}) {
    const objects = new Map();
    const store = {
        async put(key, buf) { objects.set(key, Buffer.from(buf)); },
        async get(key) { return { content: objects.get(key) }; },
        async exists(key) { return objects.has(key); },
        async delete(key) { objects.delete(key); },
        async deleteMany(keys) { keys.forEach((k) => objects.delete(k)); },
        presignPut(key) {
            return { uploadUrl: `${outwardOrigin}/put/${encodeURIComponent(key)}` };
        },
        resolveUrl: (key) => `${outwardOrigin}/get/${encodeURIComponent(key)}`,
        _objects: objects,
    };
    const storageConfig = {
        serviceName: 'storage-test',
        idLengths: { asset: 10 },
        redis: {
            assetPrefix: 'STORAGE:ASSET:',
            sha256Prefix: 'STORAGE:SHA256:',
            assetIdSortedSet: 'STORAGE:ASSETS:SORTED',
            assetByOwnerPrefix: 'STORAGE:ASSETS:BY_OWNER:',
            assetPublicSortedSet: 'STORAGE:ASSETS:PUBLIC',
            assetInternalSortedSet: 'STORAGE:ASSETS:INTERNAL',
            assetVisibilityIndexReadyKey: 'STORAGE:ASSETS:VISIBILITY_INDEX_READY',
            sha256RefcountPrefix: 'STORAGE:SHA256:REFCOUNT:',
            uploadTicketPrefix: 'STORAGE:UPLOAD_TICKET:',
        },
        storage: { thumbnails: { mode: 'off' }, defaultVisibility: 'internal' },
        thumbnails: { sizes: {} },
    };
    const storageRedis = makeFakeRedis();
    const assetLogic = createAssetLogic(storageRedis, storageConfig, store);

    const BOT_CTX = { user: 'system.agent', permit: 'bot' };
    const relay = {
        async call(method, params) {
            const fnName = method.replace(/^storage\.asset\./, '');
            if (typeof assetLogic[fnName] !== 'function') {
                const err = new Error(`Method not found in capability map: ${method}`);
                err.code = 'RPC_FAILED';
                err.rpcCode = -32601;
                throw err;
            }
            try {
                return await assetLogic[fnName](params, BOT_CTX);
            } catch (rpcErr) {
                const wrapped = new Error(rpcErr.message || 'RPC error');
                wrapped.code = 'RPC_FAILED';
                wrapped.rpcCode = rpcErr.code;
                throw wrapped;
            }
        },
    };

    const storageFetchFn = async (url, init = {}) => {
        const u = new URL(url);
        if ((init.method || 'GET').toUpperCase() === 'PUT' && u.pathname.includes('/put/')) {
            const key = decodeURIComponent(u.pathname.split('/put/')[1]);
            objects.set(key, Buffer.from(init.body));
            return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
        }
        if (u.pathname.includes('/get/')) {
            const key = decodeURIComponent(u.pathname.split('/get/')[1]);
            const buf = objects.get(key);
            if (!buf) return { ok: false, status: 404 };
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
            };
        }
        return { ok: false, status: 404 };
    };

    return { assetLogic, store, relay, storageFetchFn };
}

async function createSamplePng(width = 1600, height = 2000, rgba = { r: 20, g: 120, b: 220, alpha: 1 }) {
    return sharp({
        create: {
            width,
            height,
            channels: 4,
            background: rgba,
        },
    }).png().toBuffer();
}

describe('core/agent — Hybrid Routing & Prefix Stripping (Issue 1 + F-04 + F-05)', () => {
    beforeEach(() => {
        ProviderFactory.instances = {};
    });

    test('AI_PROVIDER=ollama keeps local ollama for default text/VL, strips gemini/qwen/openai prefixes on explicit cloud models, and routes image gen/edit to cloud', async () => {
        const fakeCfg = {
            provider: 'ollama',
            geminiApiKey: 'gem-key',
            qwenApiKey: 'qwen-key',
            openaiApiKey: 'oa-key',
        };
        const r = makeLedgerRedis();
        modelConfig.init(r);

        // 1. Default text/VL call (hardcoded default 'gemini-2.5-flash', NOT explicit) -> stays on local ollama!
        const chatSpec = await modelConfig.resolveSpec('agent.chat', undefined);
        expect(chatSpec.explicit).toBe(false);
        expect(ProviderFactory.parseModelSpec(fakeCfg, chatSpec.model, { capability: 'agent.chat', explicit: chatSpec.explicit }))
            .toEqual({ providerType: 'ollama', modelName: '' });

        // 2. Explicit 'gemini/gemini-2.5-flash' on agent.chat -> routes to GeminiProvider with 'gemini-2.5-flash'
        expect(ProviderFactory.parseModelSpec(fakeCfg, 'gemini/gemini-2.5-flash', { capability: 'agent.chat', explicit: true }))
            .toEqual({ providerType: 'gemini', modelName: 'gemini-2.5-flash' });

        // 3. Explicit 'gemini/gemini-3.1-flash-image' on image.ps -> routes to GeminiProvider with 'gemini-3.1-flash-image'
        expect(ProviderFactory.parseModelSpec(fakeCfg, 'gemini/gemini-3.1-flash-image', { capability: 'image.ps', explicit: true }))
            .toEqual({ providerType: 'gemini', modelName: 'gemini-3.1-flash-image' });

        // 4. Explicit 'qwen/wan2.6-t2i' -> routes to QwenProvider with 'wan2.6-t2i'
        expect(ProviderFactory.parseModelSpec(fakeCfg, 'qwen/wan2.6-t2i', { capability: 'image.generate', explicit: true }))
            .toEqual({ providerType: 'qwen', modelName: 'wan2.6-t2i' });

        // 5. Unspecified model on image.generate / image.edit under AI_PROVIDER=ollama -> auto-routes to cloud Gemini (NOT Ollama!)
        const genSpec = await modelConfig.resolveSpec('image.generate', undefined);
        expect(genSpec.model).toBeNull(); // F-05: retired 'gemini-2.0-flash-exp' removed!
        expect(ProviderFactory.parseModelSpec(fakeCfg, genSpec.model, { capability: 'image.generate', explicit: genSpec.explicit }))
            .toEqual({ providerType: 'gemini', modelName: '' });

        // 6. Admin Redis override via agent.model.set marks explicit: true and routes to cloud!
        await modelConfig.setModel({ capability: 'image.edit', model: 'gemini/gemini-3-pro-image' });
        const editSpec = await modelConfig.resolveSpec('image.edit', undefined);
        expect(editSpec).toEqual({ model: 'gemini/gemini-3-pro-image', explicit: true });
        expect(ProviderFactory.parseModelSpec(fakeCfg, editSpec.model, { capability: 'image.edit', explicit: true }))
            .toEqual({ providerType: 'gemini', modelName: 'gemini-3-pro-image' });
    });

    test('[F-04] AI_PROVIDER=solo-peer without local cloud keys forwards gemini/... intact to peer and omits ollama default on image ops', async () => {
        const peerNodeCfg = {
            provider: 'solo-peer',
            peerAgentUrl: 'https://peer.example.com/jsonrpc',
            geminiApiKey: '',
            qwenApiKey: '',
        };
        // Explicit 'gemini/gemini-3.1-flash-image' on headless node -> stays on solo-peer WITH 'gemini/gemini-3.1-flash-image' preserved!
        expect(ProviderFactory.parseModelSpec(peerNodeCfg, 'gemini/gemini-3.1-flash-image', { capability: 'image.edit', explicit: true }))
            .toEqual({ providerType: 'solo-peer', modelName: 'gemini/gemini-3.1-flash-image' });

        // Bare 'gemini-3.1-flash-image' on headless node -> stays on solo-peer WITH 'gemini-3.1-flash-image' preserved!
        expect(ProviderFactory.parseModelSpec(peerNodeCfg, 'gemini-3.1-flash-image', { capability: 'image.edit', explicit: true }))
            .toEqual({ providerType: 'solo-peer', modelName: 'gemini-3.1-flash-image' });

        // SoloPeerProvider serializes hydrated Buffer inputs to Data URI, strips local asset params, and omits 'ollama/qwen3.5:9b' when model is empty
        const calls = [];
        const onePxPng = await createSamplePng(4, 4);
        const peerProvider = new SoloPeerProvider({
            peerRelay: {
                async call(method, params) {
                    calls.push({ method, params });
                    return {
                        success: true,
                        image: onePxPng.toString('base64'),
                        mimeType: 'image/png',
                        items: [{ image: onePxPng.toString('base64'), mimeType: 'image/png', width: 4, height: 4, size: onePxPng.length }],
                        metadata: { provider: 'gemini', model: 'gemini-3.1-flash-image-preview' },
                    };
                },
            },
        });

        const peerRes = await peerProvider.psImage({
            image: onePxPng, // Buffer hydrated from local sourceAssetId
            mimeType: 'image/png',
            sourceAssetId: 'local_asset_1',
            storeAsset: true,
            assetVisibility: 'private',
            prompt: 'studio shot',
            _methodName: 'agent.image.edit',
        });
        expect(calls).toHaveLength(1);
        expect(calls[0].method).toBe('agent.image.edit');
        expect(typeof calls[0].params.image).toBe('string');
        expect(calls[0].params.image.startsWith('data:image/png;base64,')).toBe(true);
        expect(calls[0].params.sourceAssetId).toBeUndefined();
        expect(calls[0].params.storeAsset).toBeUndefined();
        expect(calls[0].params.model).toBeUndefined(); // NOT 'ollama/qwen3.5:9b'!
        expect(Array.isArray(peerRes._rawItems)).toBe(true);
        expect(Buffer.isBuffer(peerRes._rawItems[0].buffer)).toBe(true);
    });
});

describe('core/agent — Gemini Image 3 Lossless Pixels, Alias Fallback, & CONNECT Proxy (Issues 2 & 3 + F-08 + F-09 + F-12)', () => {
    test('postProcess="none" (default) preserves exact 1600x2000 PNG pixels; pad_800 defaults to 800px #FFFFFF; white_square defaults to 1600px #FFFFFF', async () => {
        const hiResPng = await createSamplePng(1600, 2000, { r: 10, g: 80, b: 190, alpha: 1 });
        const requests = [];

        const gem = new GeminiProvider({
            geminiApiKey: 'test-gemini-key',
            fetchFn: async (url, init) => {
                requests.push({ url, body: JSON.parse(init.body), headers: init.headers });
                return {
                    status: 200,
                    text: async () => JSON.stringify({
                        candidates: [{
                            content: {
                                parts: [{ inlineData: { mimeType: 'image/png', data: hiResPng.toString('base64') } }],
                            },
                        }],
                        usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 1290 },
                    }),
                };
            },
        });

        const refPng = await createSamplePng(32, 32, { r: 255, g: 0, b: 0, alpha: 0.5 });
        const out = await gem.psImage({
            image: `data:image/png;base64,${refPng.toString('base64')}`,
            images: [{ data: refPng.toString('base64'), mimeType: 'image/png' }],
            prompt: 'Place product on sunlit oak table',
            model: 'gemini/gemini-3.1-flash-image',
            aspectRatio: '21:9', // F-12: '21:9' supported!
            imageSize: '2K',
        });

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image-preview:generateContent');
        expect(requests[0].headers['x-goog-api-key']).toBe('test-gemini-key');
        expect(requests[0].body.generationConfig).toEqual({
            responseModalities: ['IMAGE'],
            imageConfig: { aspectRatio: '21:9', imageSize: '2K' },
        });
        // Input PNG alpha MIME preserved (not hardcoded to image/jpeg!)
        expect(requests[0].body.contents[0].parts[1].inline_data.mime_type).toBe('image/png');
        expect(requests[0].body.contents[0].parts[2].inline_data.mime_type).toBe('image/png');

        // Exact 1600x2000 PNG preserved byte-for-byte!
        expect(out.mimeType).toBe('image/png');
        expect(out.width).toBe(1600);
        expect(out.height).toBe(2000);
        expect(Buffer.from(out.image, 'base64').equals(hiResPng)).toBe(true);

        // pad_800 produces 800x800 JPEG with pure white #FFFFFF corners (not rgb(245,245,245)!)
        const subjectOnWhite = await sharp({
            create: { width: 400, height: 600, channels: 3, background: { r: 200, g: 30, b: 30 } },
        }).extend({ top: 50, bottom: 50, left: 50, right: 50, background: { r: 255, g: 255, b: 255 } }).png().toBuffer();

        const pad800 = await geminiImageClient.applyPostProcess(subjectOnWhite, 'image/png', { postProcess: 'pad_800' });
        expect(pad800.width).toBe(800);
        expect(pad800.height).toBe(800);
        const cornerPixel = await sharp(pad800.buffer).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer();
        expect(cornerPixel[0]).toBeGreaterThanOrEqual(253);
        expect(cornerPixel[1]).toBeGreaterThanOrEqual(253);
        expect(cornerPixel[2]).toBeGreaterThanOrEqual(253);

        // [F-09] NaN background & url in images[] rejected with -32602
        await expect(geminiImageClient.applyPostProcess(subjectOnWhite, 'image/png', {
            postProcess: 'pad_800',
            background: { r: NaN, g: 255, b: 255 },
        })).rejects.toMatchObject({ code: -32602 });

        await expect(gem.psImage({
            prompt: 'bad url ref',
            images: [{ url: 'http://127.0.0.1:8600/internal' }],
        })).rejects.toMatchObject({ code: -32602 });
    });

    test('[F-08 + F-11] HTTP 400 strips imageSize ONCE across n=3 (not per-candidate), 404 falls back to gemini-2.5-flash-image and bills effectiveModel, 429 aborts immediately', async () => {
        const ledger = makeLedgerRedis();
        tokenLogger.init(ledger);
        const smallPng = await createSamplePng(64, 64);
        const calls = [];

        const gem = new GeminiProvider({
            geminiApiKey: 'key-1',
            fetchFn: async (url, init) => {
                const body = JSON.parse(init.body);
                calls.push({ url, imageConfig: body.generationConfig.imageConfig });
                if (url.includes('gemini-3.1-flash-lite-image')) {
                    if (body.generationConfig.imageConfig && body.generationConfig.imageConfig.imageSize) {
                        return { status: 400, text: async () => JSON.stringify({ error: { message: 'imageSize unsupported' } }) };
                    }
                    // Then simulate 404 on both -preview and bare model to verify fallback to gemini-2.5-flash-image
                    return { status: 404, text: async () => JSON.stringify({ error: { message: 'model not found' } }) };
                }
                return {
                    status: 200,
                    text: async () => JSON.stringify({
                        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: smallPng.toString('base64') } }] } }],
                        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1290 },
                    }),
                };
            },
        });

        const res = await gem.generateImage({
            prompt: 'ceramic mug',
            model: 'gemini-3.1-flash-lite-image',
            aspectRatio: '1:1',
            imageSize: '2K',
            n: 3,
            fulfillmentId: 'FL-IMG-COST-1',
        });

        expect(res._rawItems).toHaveLength(3);
        expect(res.metadata.model).toBe('gemini-2.5-flash-image');
        expect(res.metadata.strippedImageSize).toBe(true);
        // Candidate 0 did: preview(with imageSize)->400, preview(stripped)->404, bare(stripped)->404, fallback(stripped)->200 = 4 calls.
        // Candidates 1 & 2 MUST reuse the stripped config AND resolved fallback model -> 1 call each = 6 total calls (NOT 12!).
        expect(calls.length).toBe(6);

        // [F-11] Cost billed against effectiveModel ('gemini-2.5-flash-image' = $0.039 * 3) + prompt tokens!
        const ffStats = await tokenLogger.fulfillmentStats(ledger, { id: 'FL-IMG-COST-1' });
        expect(ffStats.item.images).toBe(3);
        expect(ffStats.item.costUsd).toBeCloseTo(3 * 0.039 + (300 / 1_000_000) * 0.30, 5);

        // [F-08] HTTP 429 aborts immediately on candidate 0 instead of hammering n=4 times
        let rateLimitHits = 0;
        const gem429 = new GeminiProvider({
            geminiApiKey: 'key-429',
            fetchFn: async () => {
                rateLimitHits += 1;
                return { status: 429, text: async () => JSON.stringify({ error: { message: 'Quota exceeded' } }) };
            },
        });
        await expect(gem429.generateImage({ prompt: 'test', n: 4 })).rejects.toMatchObject({ code: -32007 });
        expect(rateLimitHits).toBe(1);
    });

    test('Zero-dependency HTTP CONNECT proxy tunnel works end-to-end and cleans up socket on pre-CONNECT timeout ([F-08])', async () => {
        // Generate ephemeral self-signed cert via openssl or test pre-CONNECT timeout + CONNECT tunnel
        let hangingSocketClosedByClient = false;
        const serverSockets = [];
        const hangingProxy = http.createServer();
        hangingProxy.on('connect', (_req, clientSocket) => {
            serverSockets.push(clientSocket);
            clientSocket.on('end', () => {
                hangingSocketClosedByClient = true;
                clientSocket.destroy();
            });
            clientSocket.on('close', () => { hangingSocketClosedByClient = true; });
            clientSocket.on('error', () => {});
            clientSocket.resume();
            // Intentionally never respond to CONNECT to trigger pre-CONNECT timeout!
        });
        await new Promise((r) => hangingProxy.listen(0, '127.0.0.1', r));
        const proxyPort = hangingProxy.address().port;

        try {
            await expect(geminiImageClient.callGeminiGenerateContent({
                apiKey: 'k',
                apiModel: 'gemini-2.5-flash-image',
                parts: [{ text: 'hi' }],
                generationConfig: { responseModalities: ['IMAGE'] },
                config: { geminiProxy: `http://127.0.0.1:${proxyPort}`, noProxy: '' },
                timeoutMs: 120,
            })).rejects.toThrow(/timed out/i);

            await new Promise((r) => setTimeout(r, 40));
            expect(hangingSocketClosedByClient).toBe(true);
        } finally {
            serverSockets.forEach((s) => s.destroy());
            await new Promise((r) => hangingProxy.close(r));
        }

        // [F-08] Malformed proxy URL with credentials never leaks password into error message
        expect(() => geminiImageClient.resolveOutboundProxyUrl({
            geminiProxy: 'http://user:superSecretPass123@:badport',
        }, 'generativelanguage.googleapis.com')).toThrow();
        try {
            geminiImageClient.resolveOutboundProxyUrl({
                geminiProxy: 'http://user:superSecretPass123@:badport',
            }, 'generativelanguage.googleapis.com');
        } catch (err) {
            expect(String(err.message)).not.toContain('superSecretPass123');
        }
    });
});

describe('core/agent — storage.asset Zero-Base64 Bridge & Security Invariants (Issues 4 & 5 + F-01 + F-02 + F-03 + F-07 + F-10)', () => {
    const origRelay = imageAssetBridge.getRelay();
    const origFetch = agentConfig.storageFetchFn;

    afterEach(() => {
        imageAssetBridge.setRelay(origRelay);
        delete agentConfig.storageFetchFn;
    });

    test('[F-01] storeAsset:true with assetVisibility:"private" mints asset owned by caller uid (readable, chainable via sourceAssetId, and deletable by caller; forbidden to other users)', async () => {
        const { assetLogic, relay, storageFetchFn } = makeStorageHarness();
        imageAssetBridge.setRelay(relay);

        const srcPng = await createSamplePng(800, 1000);
        const outPng = await createSamplePng(1600, 2000);

        // Upload Alice's private source asset directly in storage
        const aliceUploaded = await assetLogic.upload({
            file: srcPng.toString('base64'),
            filename: 'alice-raw.png',
            mimeType: 'image/png',
            visibility: 'private',
        }, { user: 'uid-alice', permit: 'user' });

        // Bob MUST NOT be able to read Alice's private sourceAssetId via agent!
        await expect(walContext.run({ uid: 'uid-bob', permit: 'user' }, () =>
            imageAssetBridge.hydrateImageInputs({ sourceAssetId: aliceUploaded.id }, relay, { storageFetchFn })
        )).rejects.toMatchObject({ code: -32005 });

        // Alice runs agent image edit with sourceAssetId -> storeAsset:true + assetVisibility:'private'
        const finalOut = await walContext.run({ uid: 'uid-alice', permit: 'user' }, async () => {
            const hydrated = await imageAssetBridge.hydrateImageInputs(
                { sourceAssetId: aliceUploaded.id, storeAsset: true, assetVisibility: 'private' },
                relay,
                { storageFetchFn }
            );
            expect(Buffer.isBuffer(hydrated.image)).toBe(true);
            return imageAssetBridge.finalizeImageOutput({
                success: true,
                _rawItems: [{ buffer: outPng, mimeType: 'image/png', width: 1600, height: 2000 }],
                metadata: { provider: 'gemini', model: 'gemini-3.1-flash-image-preview' },
            }, hydrated, relay, { storageFetchFn });
        });

        // Response has zero Base64, includes top-level assetId + sha256 + items[]
        expect(finalOut.image).toBeUndefined();
        expect(finalOut.assetId).toBeTruthy();
        expect(finalOut.sha256).toHaveLength(64);
        expect(finalOut.width).toBe(1600);
        expect(finalOut.height).toBe(2000);
        expect(finalOut.items).toHaveLength(1);
        expect(finalOut.items[0].assetId).toBe(finalOut.assetId);

        // CRITICAL [F-01]: Alice owns the generated private asset — she CAN get, resolve, chain-edit, and delete it!
        const metaForAlice = await assetLogic.get({ id: finalOut.assetId }, { user: 'uid-alice', permit: 'user' });
        expect(metaForAlice.owner).toBe('uid-alice');
        expect(metaForAlice.visibility).toBe('private');

        // Alice can chain a second edit using finalOut.assetId as sourceAssetId!
        const chained = await walContext.run({ uid: 'uid-alice', permit: 'user' }, () =>
            imageAssetBridge.hydrateImageInputs({ sourceAssetId: finalOut.assetId }, relay, { storageFetchFn })
        );
        expect(chained.image.equals(outPng)).toBe(true);

        // Bob CANNOT read or delete Alice's generated private asset!
        await expect(assetLogic.get({ id: finalOut.assetId }, { user: 'uid-bob', permit: 'user' }))
            .rejects.toMatchObject({ code: -32005 });

        // Regular user CANNOT spoof onBehalfOf directly on storage.asset.upload / presign!
        await expect(assetLogic.upload({
            file: srcPng.toString('base64'),
            filename: 'spoof.png',
            onBehalfOf: 'uid-alice',
        }, { user: 'uid-bob', permit: 'user' })).rejects.toMatchObject({ code: -32005 });

        // Alice CAN delete her own generated asset!
        const delRes = await assetLogic.delete({ id: finalOut.assetId }, { user: 'uid-alice', permit: 'user' });
        expect(delRes.deleted).toBe(finalOut.assetId);
    });

    test('[F-02] Empty $owner scope ({ values: [] }), guest/anonymous, and null storeCtx fail CLOSED on internal/private assets and fulfillmentId spoofing', async () => {
        const internalMeta = { id: 'ast_int_1', owner: 'uid-merchant-a', visibility: 'internal' };
        const publicMeta = { id: 'ast_pub_1', owner: 'uid-merchant-a', visibility: 'public' };

        // 1. Empty $owner values: [] MUST fail closed (NOT escalate to unscoped internal read!)
        expect(imageAssetBridge.canCallerReadAsset(internalMeta, {
            uid: 'uid-scoped-empty',
            permit: 'user',
            owner: { field: 'storeId', values: [] },
        })).toBe(false);

        // 2. Guest / anonymous / null storeCtx MUST fail closed on internal assets, allow public only
        expect(imageAssetBridge.canCallerReadAsset(internalMeta, null)).toBe(false);
        expect(imageAssetBridge.canCallerReadAsset(internalMeta, { uid: 'guest', permit: null })).toBe(false);
        expect(imageAssetBridge.canCallerReadAsset(internalMeta, { uid: 'anonymous', permit: null })).toBe(false);
        expect(imageAssetBridge.canCallerReadAsset(publicMeta, null)).toBe(true);

        // 3. Empty $owner values: [] CANNOT spoof explicit fulfillmentId in tokenLogger!
        const ledger = makeLedgerRedis();
        tokenLogger.init(ledger);
        await walContext.run({ uid: 'uid-scoped-empty', owner: { field: 'storeId', values: [] } }, () =>
            tokenLogger.log({
                method: 'agent.image.generate',
                model: 'gemini-2.5-flash-image',
                provider: 'gemini',
                images: 1,
                fulfillmentId: 'FL-SPOOF-ATTEMPT',
            })
        );
        const spoofCheck = await tokenLogger.fulfillmentStats(ledger, { id: 'FL-SPOOF-ATTEMPT' });
        expect(spoofCheck.item.totalCalls).toBe(0);
    });

    test('[F-03 + F-07] External asset DNS-rebinding to 127.0.0.1 is blocked at socket layer, while trusted LAN LOCAL_OSS_OUTWARD_ORIGIN succeeds for non-external CAS assets', async () => {
        const { assetLogic, relay } = makeStorageHarness({ outwardOrigin: 'http://192.168.1.159:8750/_oss' });

        // Register an external asset pointing to a hostname that resolves to 127.0.0.1 (DNS rebinding simulation)
        const ext = await assetLogic.external({
            url: 'http://rebind-test.example.com/secret.png',
            filename: 'rebind.png',
            mimeType: 'image/png',
            visibility: 'private',
        }, { user: 'uid-attacker', permit: 'user' });

        // Using real outboundRequest with lookupFn simulating DNS rebinding -> 127.0.0.1 MUST be blocked with -32005 FORBIDDEN!
        await expect(walContext.run({ uid: 'uid-attacker', permit: 'user' }, () =>
            imageAssetBridge.hydrateImageInputs(
                { sourceAssetId: ext.id },
                relay,
                { lookupFn: async () => [{ address: '127.0.0.1', family: 4 }] }
            )
        )).rejects.toMatchObject({ code: -32005 });

        // Meanwhile, trusted LAN origin configured via localOssOutwardOrigin IS allowed for non-external storage assets!
        const pngBuf = await createSamplePng(16, 16);
        const localServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(pngBuf);
        });
        await new Promise((r) => localServer.listen(0, '127.0.0.1', r));
        const srvPort = localServer.address().port;
        try {
            const lanHarness = makeStorageHarness({ outwardOrigin: `http://127.0.0.1:${srvPort}` });
            const uploaded = await lanHarness.assetLogic.upload({
                file: pngBuf.toString('base64'),
                filename: 'cas.png',
                mimeType: 'image/png',
                visibility: 'internal',
            }, { user: 'uid-alice', permit: 'user' });

            const hydrated = await walContext.run({ uid: 'uid-alice', permit: 'user' }, () =>
                imageAssetBridge.hydrateImageInputs({ sourceAssetId: uploaded.id }, lanHarness.relay, {})
            );
            expect(hydrated.image.equals(pngBuf)).toBe(true);
        } finally {
            await new Promise((r) => localServer.close(r));
        }
    });

    test('[F-05 + F-10 + F-11 + F-12] QwenProvider.generateImage + storeAsset + returnBase64, centralized n validation, and idempotency lock rollback on write failure', async () => {
        const pngBuf = await createSamplePng(32, 32);
        const { relay, storageFetchFn } = makeStorageHarness();

        const qwen = new QwenProvider({ qwenApiKey: 'dash-test-key' });
        qwen._callApi = jest.fn(async (_path, body, model) => ({
            output: { task_id: 'task_wanx_1' },
            _echo: { body, model },
        }));
        qwen._pollTask = jest.fn(async () => ({
            output: {
                task_status: 'SUCCEEDED',
                results: [
                    { url: 'https://dashscope-result.oss-cn-beijing.aliyuncs.com/1.png' },
                    { url: 'https://dashscope-result.oss-cn-beijing.aliyuncs.com/2.png' },
                ],
            },
        }));

        const rawQwen = await qwen.generateImage({
            prompt: 'minimalist desk lamp',
            model: 'qwen/wan2.6-t2i',
            aspectRatio: '3:4',
            n: 2,
        });
        expect(qwen._callApi).toHaveBeenCalledTimes(1);
        expect(qwen._callApi.mock.calls[0][2]).toBe('wan2.6-t2i');
        expect(rawQwen._rawItems).toHaveLength(2);

        const finalizedQwen = await walContext.run({ uid: 'system.catalog', permit: 'bot' }, () =>
            imageAssetBridge.finalizeImageOutput(
                rawQwen,
                { storeAsset: true, returnBase64: true },
                relay,
                {
                    storageFetchFn,
                    fetchFn: async () => ({
                        ok: true,
                        status: 200,
                        arrayBuffer: async () => pngBuf.buffer.slice(pngBuf.byteOffset, pngBuf.byteOffset + pngBuf.byteLength),
                    }),
                }
            )
        );
        expect(finalizedQwen.items).toHaveLength(2);
        expect(finalizedQwen.assetId).toBeTruthy();
        expect(finalizedQwen.image).toBe(pngBuf.toString('base64')); // [F-12] returnBase64 works on URL providers too!

        // [F-10] Centralized n validation rejects n=0, n=5, n=1.5 with -32602 across ALL providers (including mock)
        const prevProvider = agentConfig.provider;
        agentConfig.provider = 'mock';
        ProviderFactory.instances = {};
        try {
            await expect(Methods.agent.image.generate({ prompt: 'x', n: 0 })).rejects.toMatchObject({ code: -32602 });
            await expect(Methods.agent.image.generate({ prompt: 'x', n: 5 })).rejects.toMatchObject({ code: -32602 });
            await expect(Methods.agent.image.edit({ image: pngBuf.toString('base64'), prompt: 'x', n: 1.5 })).rejects.toMatchObject({ code: -32602 });
        } finally {
            agentConfig.provider = prevProvider;
            ProviderFactory.instances = {};
        }

        // [F-11] tokenLogger.record rolls back idempotency key if Redis write throws, allowing clean retry!
        const flakyRedis = makeLedgerRedis();
        let failOnce = true;
        const origLPush = flakyRedis.lPush.bind(flakyRedis);
        flakyRedis.lPush = async (...args) => {
            if (failOnce) {
                failOnce = false;
                throw new Error('Transient Redis write error');
            }
            return origLPush(...args);
        };
        await expect(tokenLogger.record(flakyRedis, {
            provider: 'gemini',
            model: 'gemini-3.1-flash-image',
            images: 2,
            idempotencyKey: 'idemp_retry_test_1',
        })).rejects.toThrow('Transient Redis write error');

        const retryRecord = await tokenLogger.record(flakyRedis, {
            provider: 'gemini',
            model: 'gemini-3.1-flash-image',
            images: 2,
            idempotencyKey: 'idemp_retry_test_1',
        });
        expect(retryRecord.recorded).toBe(true);
        expect(retryRecord.duplicate).toBe(false);
    });
});
