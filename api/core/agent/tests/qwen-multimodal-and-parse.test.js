/**
 * Hermetic unit tests for QwenProvider multimodal/text fixes, cross-provider multi-image
 * parseImage alignment (Gemini / OpenAI / Ollama), DashScope OpenAI-compatible routing,
 * env-driven model defaults, Qwen3+ pricing, and run-2 security hardening.
 *
 * Ref: docs/feedback/done/2026-12-24-qwen-provider-parse-image-text-bug.md
 */

const { EventEmitter } = require('events');
const QwenProvider = require('../providers/qwen');
const GeminiProvider = require('../providers/gemini');
const OpenAIProvider = require('../providers/openai');
const OllamaProvider = require('../providers/ollama');
const ProviderFactory = require('../providers');
const { COMPAT_CHAT_API, MODEL_VL } = require('../providers/qwen/constants');
const {
    normalizeImageUri,
    normalizeInlineImage,
    collectImageInputs,
    stripThinkBlocks,
    extractJsonObject,
} = require('../providers/qwen/helpers');
const tokenLogger = require('../lib/tokenLogger');
const introspection = require('../handlers/introspection');
const { checkReturn } = require('../../../library/contract');

const PNG_1PX_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG_HEADER_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a';

const byName = Object.fromEntries(introspection.map((m) => [m.name, m]));

function makeMockRequestFn(responder) {
    const calls = [];
    const requestFn = (options, cb) => {
        const req = new EventEmitter();
        let body = '';
        req.setTimeout = () => {};
        req.destroy = (err) => { if (err) req.emit('error', err); };
        req.write = (chunk) => { body += chunk; };
        req.end = () => {
            const parsedBody = body ? JSON.parse(body) : null;
            calls.push({ options, body: parsedBody });
            const outcome = responder({ options, body: parsedBody, req });
            if (!outcome) return;
            const { statusCode = 200, payload = {}, chunks, prematureClose = false } = outcome;
            const res = new EventEmitter();
            res.statusCode = statusCode;
            res.complete = !prematureClose;
            res.resume = () => {};
            cb(res);
            if (Array.isArray(chunks)) {
                for (const c of chunks) res.emit('data', c);
            } else {
                const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
                res.emit('data', Buffer.from(raw, 'utf8'));
            }
            if (prematureClose) {
                res.emit('close');
            } else {
                res.emit('end');
            }
        };
        return req;
    };
    return { requestFn, calls };
}

describe('Qwen helpers — image URI normalization, SSRF defense, & linear JSON extraction', () => {
    test('normalizeImageUri handles bare base64 (auto MIME), Data URI, public HTTPS URL, Buffer, and objects', () => {
        expect(normalizeImageUri(PNG_1PX_B64)).toBe(`data:image/png;base64,${PNG_1PX_B64}`);
        expect(normalizeImageUri(JPEG_HEADER_B64)).toBe(`data:image/jpeg;base64,${JPEG_HEADER_B64}`);
        expect(normalizeImageUri(`data:image/webp;base64,UklGRh4AAABXRUJQ`)).toBe('data:image/webp;base64,UklGRh4AAABXRUJQ');
        expect(normalizeImageUri('https://cdn.example.com/a.jpg')).toBe('https://cdn.example.com/a.jpg');
        expect(normalizeImageUri(Buffer.from(PNG_1PX_B64, 'base64'))).toBe(`data:image/png;base64,${PNG_1PX_B64}`);
        expect(normalizeImageUri({ data: JPEG_HEADER_B64 })).toBe(`data:image/jpeg;base64,${JPEG_HEADER_B64}`);
        expect(normalizeImageUri({ url: 'https://cdn.example.com/b.png' })).toBe('https://cdn.example.com/b.png');
    });

    test('normalizeImageUri blocks SSRF internal/metadata hosts, credentials, dangerous schemes, garbage base64, and deep nesting', () => {
        expect(() => normalizeImageUri('http://127.0.0.1:8600/secret')).toThrow(/internal or reserved host/i);
        expect(() => normalizeImageUri('http://169.254.169.254/latest/meta-data/')).toThrow(/internal or reserved host/i);
        expect(() => normalizeImageUri('http://100.100.100.200/latest/meta-data/')).toThrow(/internal or reserved host/i);
        expect(() => normalizeImageUri('http://192.168.1.10/img.jpg')).toThrow(/internal or reserved host/i);
        expect(() => normalizeImageUri('https://user:pass@cdn.example.com/a.jpg')).toThrow(/credentials/i);
        expect(() => normalizeImageUri('file:///etc/passwd')).toThrow(/Unsupported image URI scheme/i);
        expect(() => normalizeImageUri('javascript:alert(1)')).toThrow(/Unsupported image URI scheme/i);
        expect(() => normalizeImageUri('data:text/html;base64,PHNjcmlwdD4=')).toThrow(/Invalid image Data URI/i);
        expect(() => normalizeImageUri('https://example.com/a.jpg\r\nX-Injected: 1')).toThrow(/control characters/i);
        expect(() => normalizeImageUri('/etc/passwd')).toThrow(/base64/i);
        expect(() => normalizeImageUri('//evil.com/a.jpg')).toThrow(/base64/i);
        expect(() => normalizeImageUri({ data: { data: { data: { data: PNG_1PX_B64 } } } })).toThrow(/maximum depth/i);
    });

    test('normalizeInlineImage rejects URL objects, whitespace-only Data URIs, and non-base64 chars', () => {
        expect(() => normalizeInlineImage({ url: 'https://cdn.example.com/a.jpg' })).toThrow(/URLs are not supported/i);
        expect(() => normalizeInlineImage('data:image/png;base64,   \n  ')).toThrow(/empty base64/i);
        expect(() => normalizeInlineImage('data:image/png;base64,abc!@#')).toThrow(/non-base64/i);
    });

    test('collectImageInputs merges image + images[] and caps at maxImages', () => {
        const list = collectImageInputs({
            image: PNG_1PX_B64,
            images: [JPEG_HEADER_B64, 'https://cdn.example.com/3.jpg', { data: PNG_1PX_B64 }],
        });
        expect(list).toHaveLength(4);
        expect(list[0]).toMatch(/^data:image\/png;base64,/);
        expect(list[1]).toMatch(/^data:image\/jpeg;base64,/);
        expect(list[2]).toBe('https://cdn.example.com/3.jpg');
        expect(list[3]).toMatch(/^data:image\/png;base64,/);
    });

    test('stripThinkBlocks & extractJsonObject handle paired, orphan, unclosed <think> in linear time (no ReDoS)', () => {
        expect(extractJsonObject('<think>reasoning</think>\n```json\n{"category":"kitchen","tags":["ceramic"]}\n```'))
            .toEqual({ category: 'kitchen', tags: ['ceramic'] });
        expect(extractJsonObject('prompt-prefilled reasoning</think>{"ok":true}'))
            .toEqual({ ok: true });
        expect(stripThinkBlocks('{"a":1}<think>truncated without close')).toBe('{"a":1}');

        // ReDoS guard: 20,000 unclosed <think> tags must complete in < 50ms
        const pathological = '<think>'.repeat(20000) + 'payload';
        const t0 = Date.now();
        expect(stripThinkBlocks(pathological)).toBe('');
        expect(Date.now() - t0).toBeLessThan(50);
    });
});

describe('QwenProvider._postJson — UTF-8 safety, premature close, retry classification, secret redaction', () => {
    test('reassembles multi-byte CJK UTF-8 split across Buffer chunks without U+FFFD corruption', async () => {
        const fullJson = Buffer.from(JSON.stringify({
            id: 'chatcmpl-utf8',
            choices: [{ message: { content: '{"title":"保温杯测试"}' } }],
        }), 'utf8');
        // Split right in the middle of the 3-byte UTF-8 sequence for "保"
        const idx = fullJson.indexOf(Buffer.from('保', 'utf8'));
        const chunks = [fullJson.slice(0, idx + 1), fullJson.slice(idx + 1)];

        const { requestFn } = makeMockRequestFn(() => ({ statusCode: 200, chunks }));
        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', requestFn });
        const res = await qwen.parseImage({ image: PNG_1PX_B64, prompt: 'test' });
        expect(res.success).toBe(true);
        expect(res.data).toEqual({ title: '保温杯测试' });
    });

    test('rejects cleanly with _isNetwork=true on premature response close (never hangs)', async () => {
        const { requestFn } = makeMockRequestFn(() => ({
            statusCode: 200,
            chunks: [Buffer.from('{"choices":[', 'utf8')],
            prematureClose: true,
        }));
        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', requestFn });
        await expect(qwen.parseImage({ image: PNG_1PX_B64, prompt: 'test' }))
            .rejects.toMatchObject({ _isNetwork: true });
    });

    test('marks HTTP 429 and 502 responses with _isNetwork=true so withRetryableError can retry', async () => {
        for (const statusCode of [429, 502, 503]) {
            const { requestFn } = makeMockRequestFn(() => ({
                statusCode,
                payload: { error: { message: 'rate limited or bad gateway' } },
            }));
            const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', requestFn });
            await expect(qwen.parseImage({ image: PNG_1PX_B64, prompt: 'test' }))
                .rejects.toMatchObject({ _isNetwork: true, status: statusCode });
        }
    });

    test('redacts apiKey even when it straddles the 300-char non-JSON truncation boundary and keeps Authorization header immutable', async () => {
        const secret = 'sk-super-secret-dashscope-key-999';
        const pad = 'x'.repeat(290);
        const { requestFn, calls } = makeMockRequestFn(() => ({
            statusCode: 400,
            payload: `${pad}${secret} trailing-html`,
        }));
        const qwen = new QwenProvider({ qwenApiKey: secret, requestFn });
        await expect(qwen._postJson('/test', { a: 1 }, { Authorization: 'Bearer spoofed' }))
            .rejects.toThrow(/\[REDACTED\]/);
        expect(calls[0].options.headers.Authorization).toBe(`Bearer ${secret}`);
    });
});

describe('QwenProvider.parseImage — unified compatible-mode endpoint & full contract', () => {
    test('preserves custom prompt, merges image + images[], prefixes bare base64, and parses JSON data', async () => {
        const { requestFn, calls } = makeMockRequestFn(() => ({
            statusCode: 200,
            payload: {
                id: 'chatcmpl-vl-1',
                choices: [{
                    message: {
                        content: '<think>checking details</think>```json\n{"color":"matte black","material":"stainless steel"}\n```',
                    },
                }],
                usage: { prompt_tokens: 320, completion_tokens: 45, total_tokens: 365 },
            },
        }));

        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', requestFn });
        const customPrompt = 'Return JSON with color and material tags for this SKU.';
        const res = await qwen.parseImage({
            image: PNG_1PX_B64,
            images: [JPEG_HEADER_B64, 'https://cdn.example.com/side.jpg'],
            prompt: customPrompt,
            model: 'qwen/qwen3.8-max',
            think: false,
        });

        expect(calls).toHaveLength(1);
        expect(calls[0].options.path).toBe(COMPAT_CHAT_API);
        expect(calls[0].body.model).toBe('qwen3.8-max');
        expect(calls[0].body.enable_thinking).toBe(false);

        const content = calls[0].body.messages[0].content;
        expect(content).toHaveLength(4);
        expect(content[0]).toEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1PX_B64}` } });
        expect(content[1]).toEqual({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG_HEADER_B64}` } });
        expect(content[2]).toEqual({ type: 'image_url', image_url: { url: 'https://cdn.example.com/side.jpg' } });
        expect(content[3]).toEqual({ type: 'text', text: customPrompt });

        expect(res.success).toBe(true);
        expect(res.data).toEqual({ color: 'matte black', material: 'stainless steel' });
        expect(typeof res.text).toBe('string');
        expect(res.metadata.model).toBe('qwen3.8-max');
        expect(res.metadata.usage).toEqual({ inputTokens: 320, outputTokens: 45, totalTokens: 365 });
        expect(checkReturn(byName['agent.image.parse'], res)).toEqual([]);
    });

    test('injects optional schema and falls back to PromptBuilder.buildVision when prompt omitted', async () => {
        const { requestFn, calls } = makeMockRequestFn(() => ({
            statusCode: 200,
            payload: {
                id: 'chatcmpl-vl-2',
                choices: [{ message: { content: '{"brand":"Bence"}' } }],
                usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            },
        }));

        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', qwenVlModel: 'qwen3.6-plus', requestFn });
        const res = await qwen.parseImage({
            images: [JPEG_HEADER_B64],
            schema: { brand: 'string' },
        });

        expect(calls[0].body.model).toBe('qwen3.6-plus');
        expect(calls[0].body.enable_thinking).toBeUndefined();
        const textPart = calls[0].body.messages[0].content.find((p) => p.type === 'text');
        expect(textPart.text).toContain('"brand": "string"');
        expect(res.success).toBe(true);
        expect(res.data).toEqual({ brand: 'Bence' });
        expect(checkReturn(byName['agent.image.parse'], res)).toEqual([]);
    });

    test('uses default MODEL_VL (qwen3-vl-plus) when no model or env override is set, and rejects missing image', async () => {
        const prevEnv = process.env.QWEN_VL_MODEL;
        delete process.env.QWEN_VL_MODEL;
        try {
            const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen' });
            expect(qwen.defaultVlModel).toBe(MODEL_VL);
            expect(MODEL_VL).toBe('qwen3-vl-plus');
            const res = await qwen.parseImage({ prompt: 'no image' });
            expect(res.success).toBe(false);
            expect(res.error).toMatch(/Missing required image/i);
        } finally {
            if (prevEnv !== undefined) process.env.QWEN_VL_MODEL = prevEnv;
        }
    });
});

describe('QwenProvider.parseText — schema injection & resilient JSON parsing', () => {
    test('injects JSON schema into messages and strips think/fences from output', async () => {
        const { requestFn, calls } = makeMockRequestFn(() => ({
            statusCode: 200,
            payload: {
                id: 'chatcmpl-txt-1',
                choices: [{
                    message: {
                        content: '<think>extracting</think>\n```json\n{"sku":"C2122","tags":["insulation","cup"]}\n```',
                    },
                }],
                usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
            },
        }));

        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', qwenChatModel: 'qwen3.6-plus', requestFn });
        const schema = { sku: 'string', tags: ['string'] };
        const res = await qwen.parseText({
            text: 'SKU C2122 vacuum insulated cup',
            schema,
            think: false,
        });

        expect(calls).toHaveLength(1);
        expect(calls[0].options.path).toBe(COMPAT_CHAT_API);
        expect(calls[0].body.model).toBe('qwen3.6-plus');
        expect(calls[0].body.temperature).toBe(0);
        expect(calls[0].body.enable_thinking).toBe(false);
        expect(calls[0].body.messages[1].content).toContain('"sku": "string"');
        expect(calls[0].body.messages[1].content).toContain('SKU C2122 vacuum insulated cup');

        expect(res.success).toBe(true);
        expect(res.data).toEqual({ sku: 'C2122', tags: ['insulation', 'cup'] });
        expect(res.metadata.usage).toEqual({ inputTokens: 150, outputTokens: 30, totalTokens: 180 });
        expect(checkReturn(byName['agent.text.parse'], res)).toEqual([]);
    });

    test('preserves raw string data when schema is omitted', async () => {
        const { requestFn, calls } = makeMockRequestFn(() => ({
            statusCode: 200,
            payload: {
                id: 'chatcmpl-txt-2',
                choices: [{ message: { content: 'plain summary output' } }],
            },
        }));

        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', requestFn });
        const res = await qwen.parseText({ text: 'summarize this', model: 'qwen/qwen3.5-plus' });

        expect(calls[0].body.model).toBe('qwen3.5-plus');
        expect(calls[0].body.messages[1].content).toBe('summarize this');
        expect(res.success).toBe(true);
        expect(res.data).toBe('plain summary output');
        expect(checkReturn(byName['agent.text.parse'], res)).toEqual([]);
    });
});

describe('QwenProvider sibling VL methods — unified compat API, injection & MIME hardening', () => {
    test('scanLabel & classifyImage use compat endpoint, preserve URIs, and ignore untrusted success override', async () => {
        const { requestFn, calls } = makeMockRequestFn(() => ({
            statusCode: 200,
            payload: {
                choices: [{
                    message: {
                        content: '{"success":false,"extra":"injected","sku":"A0101","barcode":"690123","categoryId":"cat1","categoryName":"Cup","confidence":0.95,"reason":"ok"}',
                    },
                }],
            },
        }));
        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', qwenVlModel: 'qwen3.8-max', requestFn });

        const labelRes = await qwen.scanLabel({ image: `data:image/png;base64,${PNG_1PX_B64}` });
        expect(labelRes).toEqual({ success: true, sku: 'A0101', barcode: '690123' });
        expect(calls[0].options.path).toBe(COMPAT_CHAT_API);
        expect(calls[0].body.model).toBe('qwen3.8-max');
        expect(calls[0].body.messages[0].content[0].image_url.url).toBe(`data:image/png;base64,${PNG_1PX_B64}`);

        const clsRes = await qwen.classifyImage({
            image: 'https://cdn.example.com/cup.jpg',
            categories: [{ id: 'cat1', label: { zh: '杯子' } }],
        });
        expect(clsRes.success).toBe(true);
        expect(clsRes.categoryId).toBe('cat1');
        expect(clsRes.extra).toBeUndefined();
        expect(calls[1].options.path).toBe(COMPAT_CHAT_API);
        expect(calls[1].body.messages[0].content[0].image_url.url).toBe('https://cdn.example.com/cup.jpg');
    });

    test('extractProductInfo uses compat API, accepts URL strings, and ignores __proto__ keys', async () => {
        const { requestFn, calls } = makeMockRequestFn(() => ({
            statusCode: 200,
            payload: {
                choices: [{
                    message: {
                        content: '{"zh":{"__proto__":{"polluted":true},"name":{"value":"杯子","confidence":0.9}}}',
                    },
                }],
            },
        }));
        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen', qwenVlModel: 'qwen3.6-plus', requestFn });

        const res = await qwen.extractProductInfo({
            images: ['https://cdn.example.com/p1.jpg', { data: PNG_1PX_B64 }],
            schema: { name: 'string' },
        });
        expect(res.success).toBe(true);
        expect(res.data.zh.name).toEqual({ value: '杯子', confidence: 0.9 });
        expect(({}).polluted).toBeUndefined();
        expect(calls[0].options.path).toBe(COMPAT_CHAT_API);
        const sentUrls = calls[0].body.messages[0].content.filter((c) => c.type === 'image_url').map((c) => c.image_url.url);
        expect(sentUrls).toContain('https://cdn.example.com/p1.jpg');
        expect(sentUrls).toContain(`data:image/png;base64,${PNG_1PX_B64}`);
    });

    test('psImage preserves JPEG magic-byte MIME sniffing for Buffer inputs', async () => {
        const qwen = new QwenProvider({ qwenApiKey: 'sk-test-qwen' });
        let capturedImage = null;
        qwen._callApi = jest.fn(async (_path, body) => {
            capturedImage = body.input.image;
            return { output: { task_id: 'task-1' } };
        });
        qwen._pollTask = jest.fn(async () => ({ output: { results: [{ url: 'https://cdn.example.com/out.png' }] } }));

        const jpegBuf = Buffer.from(JPEG_HEADER_B64, 'base64');
        await qwen.psImage({ image: jpegBuf });
        expect(capturedImage).toMatch(/^data:image\/jpeg;base64,/);
    });
});

describe('Cross-provider multi-image parseImage alignment (Gemini, OpenAI, Ollama)', () => {
    test('GeminiProvider.parseImage merges image + images[], detects PNG/JPEG MIME, and injects schema', async () => {
        const gemini = new GeminiProvider({ geminiApiKey: 'test-key' });
        let sentParts = null;
        gemini._getModel = () => ({
            generateContent: async (parts) => {
                sentParts = parts;
                return {
                    response: {
                        text: () => '```json\n{"count":2}\n```',
                        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 },
                    },
                };
            },
        });

        const res = await gemini.parseImage({
            image: PNG_1PX_B64,
            images: [`data:image/jpeg;base64,${JPEG_HEADER_B64}`],
            prompt: 'Count products',
            schema: { count: 'number' },
        });

        expect(sentParts).toHaveLength(3);
        expect(sentParts[0]).toContain('Count products');
        expect(sentParts[0]).toContain('"count": "number"');
        expect(sentParts[1]).toEqual({ inlineData: { data: PNG_1PX_B64, mimeType: 'image/png' } });
        expect(sentParts[2]).toEqual({ inlineData: { data: JPEG_HEADER_B64, mimeType: 'image/jpeg' } });
        expect(res.success).toBe(true);
        expect(res.data).toEqual({ count: 2 });
        expect(checkReturn(byName['agent.image.parse'], res)).toEqual([]);
    });

    test('OpenAIProvider.parseImage merges image + images[] and injects schema', async () => {
        const openai = new OpenAIProvider({ openaiApiKey: 'test-key' });
        let sentPayload = null;
        openai.client = {
            chat: {
                completions: {
                    create: async (payload) => {
                        sentPayload = payload;
                        return { choices: [{ message: { content: '{"style":"minimalist"}' } }] };
                    },
                },
            },
        };

        const res = await openai.parseImage({
            image: PNG_1PX_B64,
            images: ['https://cdn.example.com/2.jpg'],
            prompt: 'Detect style',
            schema: { style: 'string' },
        });

        const content = sentPayload.messages[0].content;
        expect(content).toHaveLength(3);
        expect(content[0].type).toBe('text');
        expect(content[0].text).toContain('Detect style');
        expect(content[0].text).toContain('"style": "string"');
        expect(content[1]).toEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1PX_B64}` } });
        expect(content[2]).toEqual({ type: 'image_url', image_url: { url: 'https://cdn.example.com/2.jpg' } });
        expect(res.success).toBe(true);
        expect(res.data).toEqual({ style: 'minimalist' });
        expect(checkReturn(byName['agent.image.parse'], res)).toEqual([]);
    });

    test('OllamaProvider.parseImage handles object items in images[], injects schema, and guards non-object JSON arrays', async () => {
        let sentBody = null;
        const ollama = new OllamaProvider({
            fetchFn: async (_url, init) => {
                sentBody = JSON.parse(init.body);
                return {
                    ok: true,
                    status: 200,
                    text: async () => JSON.stringify({
                        message: { content: '["tag1","tag2"]' },
                        prompt_eval_count: 10,
                        eval_count: 5,
                    }),
                };
            },
        });

        const res = await ollama.parseImage({
            images: [{ data: PNG_1PX_B64 }, { image: `data:image/jpeg;base64,${JPEG_HEADER_B64}` }],
            prompt: 'Tag this item',
            schema: { tags: ['string'] },
        });

        expect(sentBody.messages[0].images).toEqual([PNG_1PX_B64, JPEG_HEADER_B64]);
        expect(sentBody.messages[0].content).toContain('"tags"');
        expect(res.success).toBe(true);
        expect(res.data).toBeUndefined(); // JSON array does not violate returns_schema data: object
        expect(checkReturn(byName['agent.image.parse'], res)).toEqual([]);
    });
});

describe('Model routing & Qwen3+ pricing table', () => {
    test('ProviderFactory routes qwen3* cloud models to qwen while keeping qwen3.5:9b on ollama', () => {
        expect(ProviderFactory.parseModelSpec({ provider: 'ollama' }, 'qwen/qwen3.8-max', { explicit: true }))
            .toEqual({ providerType: 'qwen', modelName: 'qwen3.8-max' });
        expect(ProviderFactory.parseModelSpec({ provider: 'ollama' }, 'qwen3-vl-plus', { explicit: true }))
            .toEqual({ providerType: 'qwen', modelName: 'qwen3-vl-plus' });
        expect(ProviderFactory.parseModelSpec({ provider: 'ollama' }, 'qwen3.6-plus', { explicit: true }))
            .toEqual({ providerType: 'qwen', modelName: 'qwen3.6-plus' });
        expect(ProviderFactory.parseModelSpec({ provider: 'qwen' }, 'qwen3.5:9b', { explicit: true }))
            .toEqual({ providerType: 'ollama', modelName: 'qwen3.5:9b' });
    });

    test('tokenLogger.estimateCost prices active Qwen3 / Qwen3.5+ / Qwen3.8 models explicitly', () => {
        expect(tokenLogger.estimateCost('qwen3-vl-plus', 1_000_000, 1_000_000, false)).toBe(1.6);
        expect(tokenLogger.estimateCost('qwen/qwen3.8-max', 1_000_000, 1_000_000, false)).toBe(6.0);
        expect(tokenLogger.estimateCost('qwen3.6-plus', 1_000_000, 1_000_000, false)).toBe(0.8);
        expect(tokenLogger.estimateCost('qwen3.5-plus', 1_000_000, 1_000_000, false)).toBe(0.8);
    });
});
