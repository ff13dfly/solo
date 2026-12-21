/**
 * Hermetic Regression & Security Suite:
 * GeminiProvider & geminiImageClient `GEMINI_BASE_URL` / `config.geminiBaseUrl` routing.
 *
 * Verifies:
 *   1. All 15 `getGenerativeModel` call sites across GeminiProvider pass normalized `baseUrl`
 *      (including `suggestCategoryAttrs` and preserving `{ apiVersion: 'v1beta' }` on `getEmbedding`).
 *   2. Real `@google/generative-ai` SDK requests hit the configured relay URL rather than
 *      `https://generativelanguage.googleapis.com` (verified via stubbed global `fetch`).
 *   3. Precedence (`config.geminiBaseUrl` > `process.env.GEMINI_BASE_URL` > SDK default),
 *      trailing-slash stripping (no `//v1beta`), and path-prefix preservation.
 *   4. Adversarial validation: rejects non-http(s) protocols, query/hash fragments,
 *      malformed URLs, and embedded credentials without echoing secrets in error messages.
 *   5. Source-level guardrail preventing future direct `.getGenerativeModel(` bypasses.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.LOG_DIR = path.join(os.tmpdir(), `solo-gemini-base-url-${process.pid}`);

const GeminiProvider = require('../providers/gemini');
const { resolveGeminiBaseUrl, callGeminiGenerateContent } = require('../lib/geminiImageClient');
const tokenLogger = require('../lib/tokenLogger');

jest.mock('../logic/CapabilityManager', () => ({
    getServiceDescriptions: jest.fn(() => '- crm: customer service'),
    getMethodsForService: jest.fn(() => '- crm.customer.list: list customers'),
}));

const GEMINI_SRC_PATH = path.join(__dirname, '../providers/gemini.js');
const RELAY_URL = 'http://100.111.11.17:18443';
const BASE_PROMPTS_CFG = {
    systemPrompts: { zh: '你是助手', en: 'You are an assistant' },
    chatConfig: { constraints: { zh: '简洁回答', en: 'Be concise' } },
};

function makeOkFetchResponse(payload) {
    const body = JSON.stringify(payload);
    return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => body,
        json: async () => payload,
    };
}

function makeCandidatePayload(text) {
    return {
        candidates: [
            {
                content: {
                    role: 'model',
                    parts: [{ text }],
                },
                finishReason: 'STOP',
            },
        ],
        usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 5,
            totalTokenCount: 15,
        },
    };
}

describe('GeminiProvider GEMINI_BASE_URL routing', () => {
    const origEnvBaseUrl = process.env.GEMINI_BASE_URL;
    const origFetch = global.fetch;
    let tokenLogSpy;

    beforeEach(() => {
        delete process.env.GEMINI_BASE_URL;
        tokenLogSpy = jest.spyOn(tokenLogger, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        if (origEnvBaseUrl === undefined) {
            delete process.env.GEMINI_BASE_URL;
        } else {
            process.env.GEMINI_BASE_URL = origEnvBaseUrl;
        }
        global.fetch = origFetch;
        jest.restoreAllMocks();
    });

    test('source guardrail: single .getGenerativeModel() and single new GoogleGenerativeAI() in gemini.js', () => {
        const src = fs.readFileSync(GEMINI_SRC_PATH, 'utf8');
        const getModelMatches = src.match(/\.getGenerativeModel\s*\(/g) || [];
        const ctorMatches = src.match(/new\s+GoogleGenerativeAI\s*\(/g) || [];
        expect(getModelMatches).toHaveLength(1);
        expect(ctorMatches).toHaveLength(1);
    });

    test('resolveGeminiBaseUrl trims trailing slashes, preserves path prefix, and enforces precedence', () => {
        expect(typeof resolveGeminiBaseUrl).toBe('function');

        expect(resolveGeminiBaseUrl({ geminiBaseUrl: `${RELAY_URL}///` })).toBe(RELAY_URL);
        expect(resolveGeminiBaseUrl({ geminiBaseUrl: '  HTTPS://Proxy.Example.com/gemini/  ' })).toBe(
            'https://proxy.example.com/gemini'
        );
        expect(resolveGeminiBaseUrl({ geminiBaseUrl: 'http://[::1]:18443/' })).toBe('http://[::1]:18443');
        expect(resolveGeminiBaseUrl({ geminiBaseUrl: 'https://proxy.example.com/foo@bar/' })).toBe(
            'https://proxy.example.com/foo@bar'
        );

        process.env.GEMINI_BASE_URL = 'http://100.111.11.18:18443/';
        expect(resolveGeminiBaseUrl({})).toBe('http://100.111.11.18:18443');
        expect(resolveGeminiBaseUrl({ geminiBaseUrl: '' })).toBe('http://100.111.11.18:18443');
        expect(resolveGeminiBaseUrl({ geminiBaseUrl: RELAY_URL })).toBe(RELAY_URL);
        expect(resolveGeminiBaseUrl({ geminiBaseUrl: RELAY_URL }, 'https://override.example.com/')).toBe(
            'https://override.example.com'
        );

        delete process.env.GEMINI_BASE_URL;
        expect(resolveGeminiBaseUrl({})).toBe('');
        expect(resolveGeminiBaseUrl({ geminiBaseUrl: '   ' })).toBe('');
    });

    test('resolveGeminiBaseUrl rejects invalid protocol, malformed URL, query/hash, and embedded credentials without leaking secrets', () => {
        expect(typeof resolveGeminiBaseUrl).toBe('function');
        const badInputs = [
            'file:///etc/passwd',
            'ftp://100.111.11.17:21',
            'javascript:alert(1)',
            'not-a-valid-url',
            'http://100.111.11.17:18443?',
            'http://100.111.11.17:18443#',
            'http://100.111.11.17:18443?key=superSecret123',
            'http://100.111.11.17:18443#superSecret123',
            'http://user:superSecret123@100.111.11.17:18443',
            'http://superSecret123@100.111.11.17:18443',
            'http://:@100.111.11.17:18443',
            'http://@100.111.11.17:18443',
            'http://evil.com\\@100.111.11.17:18443',
            'http://100.111.11.17:18443/foo\tbar',
            'http://100.111.11.17:18443/foo\nbar',
        ];
        for (const bad of badInputs) {
            let caught = null;
            try {
                resolveGeminiBaseUrl({ geminiBaseUrl: bad });
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeTruthy();
            expect(caught.message).toMatch(/Invalid GEMINI_BASE_URL/i);
            expect(caught.message).not.toContain('superSecret123');
            expect(caught.message).not.toContain('/etc/passwd');
        }
    });

    test('all 15 getGenerativeModel call sites across GeminiProvider pass normalized baseUrl and preserve apiVersion', async () => {
        const provider = new GeminiProvider({
            ...BASE_PROMPTS_CFG,
            geminiApiKey: 'test-key',
            geminiBaseUrl: `${RELAY_URL}/`,
            language: 'zh',
        });

        const recordedCalls = [];
        const stubSpy = jest.spyOn(provider.genAI, 'getGenerativeModel').mockImplementation((modelParams, reqOpts) => {
            recordedCalls.push({ modelParams, reqOpts });
            return {
                generateContent: jest.fn(async (input) => {
                    const text = typeof input === 'string' && input.includes('[服务列表]')
                        ? '["crm"]'
                        : typeof input === 'string' && input.includes('[功能列表]')
                            ? '["crm.customer.list"]'
                            : typeof input === 'string' && input.includes('category')
                                ? '[{"name":"material"}]'
                                : '{"ok":true,"decision":"approve","confidence":0.9,"reason":"ok","services":["crm"],"categories":[],"candidates":["crm.list"]}';
                    return {
                        response: {
                            text: () => text,
                            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
                        },
                    };
                }),
                embedContent: jest.fn(async () => ({
                    embedding: { values: [0.1, 0.2, 0.3] },
                })),
            };
        });

        // 1. extractProductInfo
        await provider.extractProductInfo({ images: ['AAAA'], model: 'gemini-2.5-pro' });
        // 2. parseImage
        await provider.parseImage({ image: 'AAAA', prompt: 'parse', model: 'gemini-2.5-pro' });
        // 3. transcribeAudio
        await provider.transcribeAudio({ audio: 'AAAA', model: 'gemini-2.5-flash' });
        // 4. parseText
        await provider.parseText({ text: 'hello', schema: { a: 'string' }, model: 'gemini-2.5-flash' });
        // 5. decide
        await provider.decide({ instruction: 'check', context: {}, choices: ['approve', 'reject'] });
        // 6 & 7. identifyPurpose (Step 1 + Step 2)
        const purpose = await provider.identifyPurpose({ text: '查客户' });
        expect(purpose).toBe('crm.customer.list');
        // 8. chat (legacy text)
        await provider.chat({ text: 'hi' });
        // 9. chat (messages array)
        await provider.chat({
            messages: [
                { role: 'system', content: 'be concise' },
                { role: 'user', content: 'hi' },
            ],
        });
        // 10. identifyPurposeWithContext phase 1
        await provider.identifyPurposeWithContext({ text: 'hi', phase: 1, context: { services: [], categories: [] } });
        // 11. identifyPurposeWithContext phase 2
        await provider.identifyPurposeWithContext({ text: 'hi', phase: 2, context: { candidates: [] } });
        // 12. translateText
        await provider.translateText({ text: 'hello', targetLang: 'zh' });
        // 13. classifyImage
        await provider.classifyImage({ image: 'AAAA', categories: [{ id: 'c1', name: 'Cup' }] });
        // 14. suggestCategoryAttrs (previously instantiated its own GoogleGenerativeAI)
        const origSuggestResp = stubSpy.getMockImplementation();
        stubSpy.mockImplementation((modelParams, reqOpts) => {
            recordedCalls.push({ modelParams, reqOpts });
            return {
                generateContent: jest.fn(async () => ({
                    response: { text: () => '[{"key":"color"}]' },
                })),
            };
        });
        const attrs = await provider.suggestCategoryAttrs({ categoryPath: ['Home', 'Mug'] });
        expect(attrs).toEqual([{ key: 'color' }]);
        stubSpy.mockImplementation(origSuggestResp);
        // 15. getEmbedding (must keep apiVersion: 'v1beta' AND inject baseUrl)
        const emb = await provider.getEmbedding({ text: 'hello' });
        expect(emb.success).toBe(true);

        // Expect all 15 distinct invocations to have gone through provider.genAI with normalized baseUrl
        expect(recordedCalls.length).toBe(15);
        for (const call of recordedCalls) {
            expect(call.reqOpts).toEqual(expect.objectContaining({ baseUrl: RELAY_URL }));
        }
        // Last call is getEmbedding: verify apiVersion preserved alongside baseUrl
        const embCall = recordedCalls[recordedCalls.length - 1];
        expect(embCall.reqOpts).toEqual({ apiVersion: 'v1beta', baseUrl: RELAY_URL });
    });

    test('real @google/generative-ai SDK fetches from GEMINI_BASE_URL without double slash', async () => {
        process.env.GEMINI_BASE_URL = `${RELAY_URL}/`;
        const fetchedUrls = [];
        global.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            if (String(url).includes(':embedContent')) {
                return makeOkFetchResponse({ embedding: { values: [0.5, 0.6] } });
            }
            if (String(url).includes('gemini-2.5-flash') && fetchedUrls.length === 3) {
                return makeOkFetchResponse(makeCandidatePayload('[{"name":"size"}]'));
            }
            return makeOkFetchResponse(makeCandidatePayload('{"sku":"C001"}'));
        });

        const provider = new GeminiProvider({ ...BASE_PROMPTS_CFG, geminiApiKey: 'test-key' });

        const parseRes = await provider.parseImage({ image: 'AAAA', prompt: 'ocr', model: 'gemini-2.5-pro' });
        expect(parseRes.success).toBe(true);
        expect(parseRes.data).toEqual({ sku: 'C001' });

        const chatRes = await provider.chat({ text: 'hello', model: 'gemini-2.5-flash' });
        expect(chatRes.success).toBe(true);

        const attrsRes = await provider.suggestCategoryAttrs({ categoryPath: ['Apparel', 'Hat'] });
        expect(attrsRes).toEqual([{ name: 'size' }]);

        const embRes = await provider.getEmbedding({ text: 'hello', model: 'gemini-embedding-2' });
        expect(embRes.success).toBe(true);
        expect(embRes.embedding).toEqual([0.5, 0.6]);

        expect(fetchedUrls).toEqual([
            `${RELAY_URL}/v1beta/models/gemini-2.5-pro:generateContent`,
            `${RELAY_URL}/v1beta/models/gemini-2.5-flash:generateContent`,
            `${RELAY_URL}/v1beta/models/gemini-2.5-flash:generateContent`,
            `${RELAY_URL}/v1beta/models/gemini-embedding-2:embedContent`,
        ]);
        for (const u of fetchedUrls) {
            expect(u).not.toContain('generativelanguage.googleapis.com');
            expect(u.replace(/^https?:\/\//, '')).not.toContain('//');
        }
    });

    test('falls back to official Google endpoint when GEMINI_BASE_URL is unset', async () => {
        const fetchedUrls = [];
        global.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            if (String(url).includes(':embedContent')) {
                return makeOkFetchResponse({ embedding: { values: [1] } });
            }
            return makeOkFetchResponse(makeCandidatePayload('{"ok":true}'));
        });

        const provider = new GeminiProvider({ ...BASE_PROMPTS_CFG, geminiApiKey: 'test-key' });
        await provider.parseImage({ image: 'AAAA', prompt: 'ocr', model: 'gemini-2.5-pro' });
        await provider.getEmbedding({ text: 'hello', model: 'gemini-embedding-2' });

        expect(fetchedUrls).toEqual([
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
            'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent',
        ]);
    });

    test('config.js exposes geminiBaseUrl from GEMINI_BASE_URL and geminiImageClient rejects invalid baseUrl', async () => {
        process.env.GEMINI_BASE_URL = `${RELAY_URL}/`;
        let freshConfig;
        jest.isolateModules(() => {
            freshConfig = require('../config');
        });
        expect(freshConfig.geminiBaseUrl).toBe(`${RELAY_URL}/`);

        await expect(
            callGeminiGenerateContent({
                apiKey: 'test-key',
                apiBaseUrl: 'file:///etc/passwd',
                apiModel: 'gemini-2.5-flash-image',
                parts: [{ text: 'draw' }],
                generationConfig: { responseModalities: ['IMAGE'] },
                config: { fetchFn: jest.fn() },
            })
        ).rejects.toMatchObject({
            code: -32603,
            message: expect.stringMatching(/Invalid GEMINI_BASE_URL/i),
        });

        // P2-1: direct callGeminiGenerateContent with omitted apiBaseUrl respects config/env GEMINI_BASE_URL
        const directFetch = jest.fn(async () => makeOkFetchResponse(makeCandidatePayload('ok')));
        await callGeminiGenerateContent({
            apiKey: 'test-key',
            apiModel: 'gemini-2.5-flash-image',
            parts: [{ text: 'draw' }],
            generationConfig: { responseModalities: ['IMAGE'] },
            config: { fetchFn: directFetch },
        });
        expect(directFetch).toHaveBeenCalledWith(
            `${RELAY_URL}/v1beta/models/gemini-2.5-flash-image:generateContent`,
            expect.any(Object)
        );
    });

    test('P1-3: getEmbedding strips gemini/ prefix and blocks path traversal / query injection in model id', async () => {
        const fetchedUrls = [];
        global.fetch = jest.fn(async (url) => {
            fetchedUrls.push(String(url));
            return makeOkFetchResponse({ embedding: { values: [0.1] } });
        });
        const provider = new GeminiProvider({ geminiApiKey: 'test-key', geminiBaseUrl: RELAY_URL });

        const ok = await provider.getEmbedding({ text: 'hi', model: 'gemini/gemini-embedding-2' });
        expect(ok.success).toBe(true);
        expect(fetchedUrls[0]).toBe(`${RELAY_URL}/v1beta/models/gemini-embedding-2:embedContent`);

        await expect(
            provider.getEmbedding({ text: 'hi', model: '../../admin?x=1#' })
        ).rejects.toMatchObject({
            code: -32602,
            message: expect.stringMatching(/Invalid Gemini model identifier/i),
        });
    });

    test('P2-2: upstream SDK errors redact custom GEMINI_BASE_URL before surfacing to callers', async () => {
        const secretRelay = 'http://100.111.11.17:18443/relay-secret-token-xyz';
        global.fetch = jest.fn(async () => {
            throw new TypeError('fetch failed');
        });
        const provider = new GeminiProvider({ geminiApiKey: 'test-key', geminiBaseUrl: secretRelay });

        let caught = null;
        try {
            await provider.parseImage({ image: 'AAAA', prompt: 'ocr', model: 'gemini-2.5-pro' });
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeTruthy();
        expect(caught.message).toContain('[GEMINI_BASE_URL]');
        expect(caught.message).toContain('fetch failed');
        expect(caught.message).not.toContain('100.111.11.17');
        expect(caught.message).not.toContain('relay-secret-token-xyz');

        const decideRes = await provider.decide({ instruction: 'check', context: {}, choices: ['yes', 'no'] });
        expect(decideRes.success).toBe(false);
        expect(decideRes.error).toContain('[GEMINI_BASE_URL]');
        expect(decideRes.error).not.toContain('relay-secret-token-xyz');
    });
});
