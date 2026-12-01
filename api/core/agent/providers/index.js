/**
 * LLM Provider Factory
 * 
 * @why Decouples the Agent logic from specific AI vendors (Google, OpenAI, Alibaba).
 *      Allows for easy switching of models and providers based on cost or performance.
 */

// --- PROVIDER REGISTRY ---

// Providers will be lazy-loaded 
// const GeminiProvider = require('./gemini');
// const OpenAIProvider = require('./openai');
// const QwenProvider = require('./qwen');
const { createLogger } = require('../../../library/logger');

const logger = createLogger('agent');

const OLLAMA_SUPPORTED_CAPABILITIES = new Set([
    'agent.chat', 'chat', 'agent.purpose', 'agent.focus', 'agent.decide',
    'text.parse', 'text.translate', 'image.parse', 'image.classify', 'label.scan',
]);

function detectVendorFromBareModel(rawModel, assertNotProductionMock) {
    if (!rawModel) return null;
    const low = rawModel.toLowerCase();
    // Bare Ollama tag syntax like `qwen3.5:9b` or `deepseek-r1:8b` (colon tag)
    if (/^[a-z0-9._-]+:[a-z0-9._-]+$/i.test(rawModel)) {
        return 'ollama';
    }
    if (low.includes('gemini') || low.startsWith('imagen')) return 'gemini';
    if (low.startsWith('qwen') || low.startsWith('wanx') || low === 'background-generation') return 'qwen';
    if (low.startsWith('gpt') || low.startsWith('dall-e') || low.includes('openai')) return 'openai';
    if (low === 'bitexing') return 'bitexing';
    if (low.startsWith('mock')) return assertNotProductionMock('mock');
    return null;
}

function hasLocalProviderKey(config = {}, providerType = '') {
    switch (String(providerType || '').toLowerCase()) {
        case 'gemini':   return Boolean(config.geminiApiKey);
        case 'qwen':     return Boolean(config.qwenApiKey);
        case 'openai':   return Boolean(config.openaiApiKey);
        case 'bitexing': return Boolean(config.bitexingApiKey);
        default:         return true;
    }
}

class ProviderFactory {
    static instances = {};

    /**
     * Parse `{ providerType, modelName }` from config + rawModel + optional capability context.
     *
     * Fixes hybrid `AI_PROVIDER=ollama` and `AI_PROVIDER=solo-peer` routing:
     *   1. Strips explicit `<provider>/<model>` or `<provider>:<model>` namespace prefixes for
     *      `gemini`, `qwen`, `openai`, `ollama`, `bitexing`, and `mock` (while preserving downstream
     *      sub-prefix for `solo-peer` when a headless peer node lacks local cloud keys).
     *   2. When `AI_PROVIDER=ollama`, keeps zero-cost local `ollama` for all supported text/vision
     *      capabilities unless an explicit cloud model (`params.model` or Redis override) was given,
     *      and automatically routes unsupported image-generation/editing capabilities (`image.ps`,
     *      `image.edit`, `image.generate`, `image.process`, `audio.transcribe`) to the cloud provider.
     */
    static parseModelSpec(config = {}, model = '', opts = {}) {
        const defaultType = String(config.provider || 'gemini').toLowerCase();
        const rawModel = String(model || '').trim();
        if (defaultType === 'mock') {
            return { providerType: 'mock', modelName: rawModel.replace(/^mock[/:]/i, '').trim() || 'mock-1' };
        }

        const assertNotProductionMock = (candidate) => {
            if (candidate === 'mock' && process.env.NODE_ENV === 'production' && config.allowMockProvider !== true) {
                throw new Error('Mock provider is not allowed in production when config.provider is not mock');
            }
            return candidate;
        };

        if (rawModel) {
            const prefixMatch = rawModel.match(/^(solo-peer|ollama|openai|qwen|gemini|bitexing|mock)[/:](.+)$/i);
            if (prefixMatch) {
                const providerType = assertNotProductionMock(prefixMatch[1].toLowerCase());
                const rest = prefixMatch[2].trim();
                if (providerType === 'solo-peer' && /^solo-peer(?:$|[/:])/i.test(rest)) {
                    throw new Error(`Recursive solo-peer model routing is not allowed ("${rawModel}")`);
                }
                if (defaultType === 'solo-peer' && providerType !== 'solo-peer' && providerType !== 'mock' && !hasLocalProviderKey(config, providerType)) {
                    return { providerType: 'solo-peer', modelName: rawModel };
                }
                return {
                    providerType,
                    modelName: rest,
                };
            }
            const exactProvider = rawModel.toLowerCase();
            if (['solo-peer', 'ollama', 'openai', 'qwen', 'gemini', 'bitexing', 'mock'].includes(exactProvider)) {
                const validType = assertNotProductionMock(exactProvider);
                if (defaultType === 'solo-peer' && validType !== 'solo-peer' && validType !== 'mock' && !hasLocalProviderKey(config, validType)) {
                    return { providerType: 'solo-peer', modelName: rawModel };
                }
                return {
                    providerType: validType,
                    modelName: '',
                };
            }
        }

        const capability = String((opts && opts.capability) || '').trim();
        const explicit = Boolean(opts && opts.explicit);

        if (defaultType === 'solo-peer') {
            if (explicit) {
                const explicitVendor = detectVendorFromBareModel(rawModel, assertNotProductionMock);
                if (explicitVendor && explicitVendor !== 'ollama' && hasLocalProviderKey(config, explicitVendor)) {
                    return { providerType: explicitVendor, modelName: rawModel };
                }
            }
            return { providerType: 'solo-peer', modelName: explicit ? rawModel : '' };
        }

        if (defaultType === 'ollama') {
            const detected = detectVendorFromBareModel(rawModel, assertNotProductionMock);
            const capabilitySupportedByOllama = !capability || OLLAMA_SUPPORTED_CAPABILITIES.has(capability);
            if (explicit && detected && detected !== 'ollama') {
                return { providerType: detected, modelName: rawModel };
            }
            if (!capabilitySupportedByOllama) {
                if (detected && detected !== 'ollama') {
                    return { providerType: detected, modelName: rawModel };
                }
                if (config.geminiApiKey) return { providerType: 'gemini', modelName: '' };
                if (config.qwenApiKey) return { providerType: 'qwen', modelName: '' };
                if (config.openaiApiKey) return { providerType: 'openai', modelName: '' };
            }
            return { providerType: 'ollama', modelName: explicit ? rawModel : '' };
        }

        if (rawModel) {
            const detected = detectVendorFromBareModel(rawModel, assertNotProductionMock);
            if (detected) {
                return { providerType: detected, modelName: rawModel };
            }
        }

        return { providerType: defaultType, modelName: rawModel };
    }

    static resolveProviderType(config = {}, model = '', opts = {}) {
        return this.parseModelSpec(config, model, opts).providerType;
    }

    static getProvider(config, model, opts = {}) {
        const type = this.resolveProviderType(config, model, opts);
        const agentsCfg = (config && config.agents) || {};

        if (!this.instances[type]) {
            switch (type.toLowerCase()) {
                case 'mock': {
                    const MockProvider = require('./mock');
                    this.instances[type] = new MockProvider(config);
                    break;
                }
                case 'ollama': {
                    const OllamaProvider = require('./ollama');
                    this.instances[type] = new OllamaProvider({
                        ...config,
                        language: agentsCfg.ollama?.language || 'zh',
                    });
                    break;
                }
                case 'solo-peer': {
                    const SoloPeerProvider = require('./solo-peer');
                    this.instances[type] = new SoloPeerProvider({
                        ...config,
                        language: agentsCfg['solo-peer']?.language || 'zh',
                    });
                    break;
                }
                case 'gemini': {
                    const GeminiProvider = require('./gemini');
                    this.instances[type] = new GeminiProvider({
                        ...config,
                        language: agentsCfg.gemini?.language || 'en',
                    });
                    break;
                }
                case 'openai': {
                    const OpenAIProvider = require('./openai');
                    this.instances[type] = new OpenAIProvider({
                        ...config,
                        language: agentsCfg.openai?.language || 'en',
                    });
                    break;
                }
                case 'bitexing': {
                    const BitexingProvider = require('./bitexing');
                    this.instances[type] = new BitexingProvider({
                        ...config,
                        language: agentsCfg.bitexing?.language || 'zh',
                    });
                    break;
                }
                case 'qwen': {
                    const QwenProvider = require('./qwen');
                    this.instances[type] = new QwenProvider({
                        ...config,
                        language: agentsCfg.qwen?.language || 'zh',
                    });
                    break;
                }
                default: {
                    logger.warn(`Unknown provider ${type}, falling back to Gemini`);
                    const GeminiFallback = require('./gemini');
                    this.instances[type] = new GeminiFallback({
                        ...config,
                        language: agentsCfg.gemini?.language || 'en',
                    });
                }
            }
        }
        return this.instances[type];
    }
}

module.exports = ProviderFactory;
