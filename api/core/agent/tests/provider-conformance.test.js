/**
 * Cross-provider conformance matrix for `agent.image.parse` / `agent.text.parse`.
 *
 * @why Every provider-contract bug we shipped (Gemini ignoring GEMINI_BASE_URL on 14 of 15
 *      call sites, Qwen dropping prompt/images[]/schema, `gemini/` prefixes leaking into
 *      upstream model ids) passed its own per-provider tests: each test only checked the one
 *      path its author was looking at. This suite runs ONE shared contract over EVERY
 *      provider that implements the method, so a provider that silently drops a documented
 *      parameter fails here the day it is added — not in production.
 *
 * Hermetic: the transport under each provider (SDK client / fetch / https.request / peer
 * relay) is replaced by a recorder; no network, no keys.
 *
 * Contract (from handlers/introspection.js):
 *   agent.image.parse — caller `prompt` reaches upstream; `image` + `images[]` are merged;
 *                       `schema` is injected; `<vendor>/<model>` is stripped; result passes
 *                       returns_schema; missing image never yields success:true.
 *   agent.text.parse  — `text` + `schema` reach upstream; omitted `schema` never leaks the
 *                       literal "undefined" into the prompt; `<vendor>/<model>` is stripped.
 *   base URL          — providers with a configurable endpoint honor it on every call.
 */

const { EventEmitter } = require('events');
const GeminiProvider = require('../providers/gemini');
const OpenAIProvider = require('../providers/openai');
const OllamaProvider = require('../providers/ollama');
const QwenProvider = require('../providers/qwen');
const BitexingProvider = require('../providers/bitexing');
const SoloPeerProvider = require('../providers/solo-peer');
const introspection = require('../handlers/introspection');
const { checkReturn } = require('../../../library/contract');

const byName = Object.fromEntries(introspection.map((m) => [m.name, m]));

const PNG_1PX_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG_HEADER_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a';
const UPSTREAM_JSON = '{"sku":"A-1","qty":2}';

const ENV_KEYS = ['GEMINI_BASE_URL', 'OPENAI_JSON_MODE', 'OLLAMA_BASE_URL', 'OLLAMA_MODEL', 'QWEN_CHAT_MODEL', 'QWEN_VL_MODEL'];
const savedEnv = {};
beforeAll(() => {
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
});
afterAll(() => {
    for (const k of ENV_KEYS) {
        if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
});

// ── Normalizers: turn each vendor's wire format into { text, imageCount, model } ──────────

function textOfOpenAiContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n');
}

function imagesOfOpenAiContent(content) {
    return Array.isArray(content) ? content.filter((p) => p && p.type === 'image_url').length : 0;
}

function fromOpenAiPayload(payload) {
    const messages = (payload && payload.messages) || [];
    return {
        text: messages.map((m) => textOfOpenAiContent(m.content)).join('\n'),
        imageCount: messages.reduce((n, m) => n + imagesOfOpenAiContent(m.content), 0),
        model: payload && payload.model,
    };
}

// ── Harnesses: one per provider. make(config) → { provider, last(), baseUrl() } ───────────

const harnesses = {
    gemini: {
        vendorModel: ['gemini/gemini-2.5-flash', 'gemini-2.5-flash'],
        make(config = {}) {
            const provider = new GeminiProvider({ geminiApiKey: 'test-key', ...config });
            const calls = [];
            provider.genAI = {
                getGenerativeModel(modelParams, requestOptions) {
                    return {
                        async generateContent(parts) {
                            calls.push({ modelParams, requestOptions, parts });
                            return {
                                response: {
                                    text: () => UPSTREAM_JSON,
                                    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
                                },
                            };
                        },
                    };
                },
            };
            return {
                provider,
                last() {
                    const c = calls[calls.length - 1];
                    const parts = Array.isArray(c.parts) ? c.parts : [c.parts];
                    return {
                        text: parts.filter((p) => typeof p === 'string').join('\n'),
                        imageCount: parts.filter((p) => p && typeof p === 'object' && p.inlineData).length,
                        model: c.modelParams && c.modelParams.model,
                        baseUrl: c.requestOptions && c.requestOptions.baseUrl,
                    };
                },
            };
        },
    },

    openai: {
        vendorModel: ['openai/gpt-4o-mini', 'gpt-4o-mini'],
        make(config = {}) {
            const provider = new OpenAIProvider({ openaiApiKey: 'test-key', ...config });
            const calls = [];
            // Patch only the completion call so the real client (and its baseURL) stays intact.
            provider.client.chat.completions.create = async (payload) => {
                calls.push(payload);
                return { choices: [{ message: { content: UPSTREAM_JSON } }] };
            };
            return {
                provider,
                last: () => fromOpenAiPayload(calls[calls.length - 1]),
                baseUrl: () => provider.client.baseURL,
            };
        },
    },

    bitexing: {
        vendorModel: ['bitexing/gemini-3.1-flash-image-preview', 'gemini-3.1-flash-image-preview'],
        make(config = {}) {
            const provider = new BitexingProvider({ bitexingApiKey: 'test-key', ...config });
            const calls = [];
            provider.client.chat.completions.create = async (payload) => {
                calls.push(payload);
                return { choices: [{ message: { content: UPSTREAM_JSON } }] };
            };
            return {
                provider,
                last: () => fromOpenAiPayload(calls[calls.length - 1]),
                baseUrl: () => provider.client.baseURL,
            };
        },
    },

    ollama: {
        vendorModel: ['ollama/qwen3.5:9b', 'qwen3.5:9b'],
        make(config = {}) {
            const calls = [];
            const provider = new OllamaProvider({
                ...config,
                fetchFn: async (url, init) => {
                    calls.push({ url, body: JSON.parse(init.body) });
                    return {
                        ok: true,
                        status: 200,
                        text: async () => JSON.stringify({ message: { content: UPSTREAM_JSON }, prompt_eval_count: 1, eval_count: 1 }),
                    };
                },
            });
            return {
                provider,
                last() {
                    const c = calls[calls.length - 1];
                    const msgs = c.body.messages || [];
                    return {
                        text: msgs.map((m) => String(m.content || '')).join('\n'),
                        imageCount: msgs.reduce((n, m) => n + (Array.isArray(m.images) ? m.images.length : 0), 0),
                        model: c.body.model,
                        url: c.url,
                    };
                },
            };
        },
    },

    qwen: {
        vendorModel: ['qwen/qwen3-vl-plus', 'qwen3-vl-plus'],
        make(config = {}) {
            const calls = [];
            const requestFn = (options, cb) => {
                const req = new EventEmitter();
                let body = '';
                req.setTimeout = () => {};
                req.destroy = () => {};
                req.write = (chunk) => { body += chunk; };
                req.end = () => {
                    calls.push({ options, body: JSON.parse(body) });
                    const res = new EventEmitter();
                    res.statusCode = 200;
                    res.complete = true;
                    res.resume = () => {};
                    cb(res);
                    res.emit('data', Buffer.from(JSON.stringify({
                        id: 'chatcmpl-conformance',
                        choices: [{ message: { content: UPSTREAM_JSON } }],
                        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                    }), 'utf8'));
                    res.emit('end');
                };
                return req;
            };
            const provider = new QwenProvider({ qwenApiKey: 'sk-test', requestFn, ...config });
            return { provider, last: () => fromOpenAiPayload(calls[calls.length - 1].body) };
        },
    },

    // Pass-through provider: the contract is "forward every documented param untouched".
    'solo-peer': {
        vendorModel: ['solo-peer/ollama/qwen3.5:9b', 'ollama/qwen3.5:9b'],
        make(config = {}) {
            const calls = [];
            const peerRelay = {
                async call(method, params) {
                    calls.push({ method, params });
                    return {
                        success: true,
                        text: UPSTREAM_JSON,
                        data: JSON.parse(UPSTREAM_JSON),
                        metadata: { provider: 'ollama' },
                    };
                },
            };
            const provider = new SoloPeerProvider({ peerRelay, ...config });
            return {
                provider,
                last() {
                    const { params } = calls[calls.length - 1];
                    const imageCount = (params.image ? 1 : 0) + (Array.isArray(params.images) ? params.images.length : 0);
                    const text = [params.prompt, params.text, params.schema ? JSON.stringify(params.schema, null, 2) : '']
                        .filter((s) => typeof s === 'string' && s).join('\n');
                    return { text, imageCount, model: params.model, raw: params };
                },
            };
        },
    },
};

const providersWith = (method) => Object.keys(harnesses).filter((name) => {
    const { provider } = harnesses[name].make();
    return typeof provider[method] === 'function';
});

// Fail loudly if a provider gains/loses a method without this matrix noticing.
test('matrix covers every provider that implements parseImage / parseText', () => {
    expect(providersWith('parseImage').sort()).toEqual(['bitexing', 'gemini', 'ollama', 'openai', 'qwen', 'solo-peer']);
    expect(providersWith('parseText').sort()).toEqual(['bitexing', 'gemini', 'ollama', 'openai', 'qwen', 'solo-peer']);
});

const SCHEMA = { sku: 'string', qty: 'number' };
const SCHEMA_MARKER = '"sku": "string"';

describe.each(providersWith('parseImage'))('agent.image.parse conformance — %s', (name) => {
    const h = harnesses[name];

    test('forwards caller prompt, merges image + images[], injects schema, strips vendor prefix', async () => {
        const { provider, last } = h.make();
        const res = await provider.parseImage({
            image: PNG_1PX_B64,
            images: [`data:image/jpeg;base64,${JPEG_HEADER_B64}`],
            prompt: 'CONFORMANCE-PROMPT: read the SKU label',
            schema: SCHEMA,
            model: h.vendorModel[0],
        });

        const sent = last();
        expect(sent.text).toContain('CONFORMANCE-PROMPT: read the SKU label');
        expect(sent.text).toContain(SCHEMA_MARKER);
        expect(sent.imageCount).toBe(2);
        expect(sent.model).toBe(h.vendorModel[1]);

        expect(res.success).toBe(true);
        expect(res.data).toEqual({ sku: 'A-1', qty: 2 });
        expect(checkReturn(byName['agent.image.parse'], res)).toEqual([]);
    });

    test('images[] alone (no primary image) is accepted', async () => {
        const { provider, last } = h.make();
        const res = await provider.parseImage({ images: [PNG_1PX_B64, JPEG_HEADER_B64], prompt: 'two shots' });
        expect(last().imageCount).toBe(2);
        expect(res.success).toBe(true);
    });

    test('missing image never yields success:true', async () => {
        if (name === 'solo-peer') return; // validation is the remote node's job; covered by its own provider
        const { provider } = h.make();
        let res;
        try {
            res = await provider.parseImage({ prompt: 'no image at all' });
        } catch (err) {
            expect(String(err && err.message)).toMatch(/image/i);
            return;
        }
        expect(res && res.success).not.toBe(true);
    });

    test.each([
        ['loopback', 'http://127.0.0.1:8600/secret.png'],
        ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
        ['private LAN', 'http://192.168.1.10/a.png'],
        ['credentials in URL', 'https://user:pass@cdn.example.com/a.png'],
        ['non-http scheme', 'file:///etc/passwd'],
    ])('rejects %s image URLs before any upstream call', async (_label, url) => {
        if (name === 'solo-peer') return; // forwarded verbatim; the remote node applies its own provider guard
        const { provider, last } = h.make();
        let res;
        let threw = false;
        try {
            res = await provider.parseImage({ image: url, prompt: 'x' });
        } catch (_) {
            threw = true;
        }
        if (!threw) expect(res && res.success).not.toBe(true);
        // The recorder must have seen no upstream call at all.
        let sent = null;
        try { sent = last(); } catch (_) { /* no call recorded */ }
        expect(sent === null || (sent.text === '' && sent.imageCount === 0)).toBe(true);
    });
});

describe.each(providersWith('parseText'))('agent.text.parse conformance — %s', (name) => {
    const h = harnesses[name];

    test('forwards text + schema and strips vendor prefix', async () => {
        const { provider, last } = h.make();
        const res = await provider.parseText({
            text: 'CONFORMANCE-TEXT order A-1 ships 2 units',
            schema: SCHEMA,
            model: h.vendorModel[0],
        });

        const sent = last();
        expect(sent.text).toContain('CONFORMANCE-TEXT order A-1 ships 2 units');
        expect(sent.text).toContain(SCHEMA_MARKER);
        expect(sent.model).toBe(h.vendorModel[1]);

        expect(res.success).toBe(true);
        expect(res.data).toEqual({ sku: 'A-1', qty: 2 });
        expect(checkReturn(byName['agent.text.parse'], res)).toEqual([]);
    });

    test('omitted schema never leaks the literal "undefined" into the prompt', async () => {
        const { provider, last } = h.make();
        const res = await provider.parseText({ text: 'plain text without schema' });
        expect(last().text).toContain('plain text without schema');
        expect(last().text).not.toMatch(/\bundefined\b/);
        expect(res.success).toBe(true);
        expect(checkReturn(byName['agent.text.parse'], res)).toEqual([]);
    });
});

describe('solo-peer forwards documented params untouched', () => {
    test('prompt / image / images / schema / mimeType / think reach the remote node verbatim', async () => {
        const { provider, last } = harnesses['solo-peer'].make();
        const params = {
            image: PNG_1PX_B64,
            images: [{ data: JPEG_HEADER_B64, mimeType: 'image/jpeg' }],
            prompt: 'p',
            schema: SCHEMA,
            mimeType: 'image/png',
            think: false,
            model: 'solo-peer/qwen3-vl-plus',
        };
        await provider.parseImage(params);
        const { raw } = last();
        expect(raw).toMatchObject({
            image: params.image,
            images: params.images,
            prompt: params.prompt,
            schema: params.schema,
            mimeType: params.mimeType,
            think: false,
            model: 'qwen3-vl-plus',
        });
    });
});

describe('configured base URL is honored on every call', () => {
    test('gemini: GEMINI base URL reaches parseImage and parseText', async () => {
        const { provider, last } = harnesses.gemini.make({ geminiBaseUrl: 'https://relay.example.com/gem/' });
        await provider.parseImage({ image: PNG_1PX_B64, prompt: 'x' });
        expect(last().baseUrl).toBe('https://relay.example.com/gem');
        await provider.parseText({ text: 'x', schema: SCHEMA });
        expect(last().baseUrl).toBe('https://relay.example.com/gem');
    });

    test('openai / bitexing: SDK client is bound to the configured base URL', () => {
        expect(harnesses.openai.make({ openaiBaseUrl: 'https://relay.example.com/v1' }).baseUrl())
            .toBe('https://relay.example.com/v1');
        expect(harnesses.bitexing.make({ bitexingBaseUrl: 'https://bx.example.com/v1' }).baseUrl())
            .toBe('https://bx.example.com/v1');
    });

    test('ollama: configured base URL is used for both parseImage and parseText', async () => {
        const { provider, last } = harnesses.ollama.make({ ollamaBaseUrl: 'http://10.0.0.9:11434/' });
        await provider.parseImage({ image: PNG_1PX_B64, prompt: 'x' });
        expect(last().url).toBe('http://10.0.0.9:11434/api/chat');
        await provider.parseText({ text: 'x', schema: SCHEMA });
        expect(last().url).toBe('http://10.0.0.9:11434/api/chat');
    });
});
