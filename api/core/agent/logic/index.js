const config = require('../config');
const chalk = require('chalk');
const jsonrpc = require('../handlers/jsonrpc');
const ProviderFactory = require('../providers');
const modelConfig = require('./model_config');
const decideLogic = require('./decide');
const imageAssetBridge = require('../lib/imageAssetBridge');
const { createLogger } = require('../../../library/logger');

const logger = createLogger(config.serviceName || 'agent');

function assertValidCandidateCount(n) {
    if (n === undefined || n === null) return;
    const num = Number(n);
    if (!Number.isInteger(num) || num < 1 || num > 4) {
        throw jsonrpc.INVALID_PARAMS('n must be an integer between 1 and 4');
    }
}

async function resolveProviderAndModel(capability, paramsModel) {
    const { model: rawModel, explicit } = await modelConfig.resolveSpec(capability, paramsModel);
    const { providerType, modelName } = ProviderFactory.parseModelSpec(config, rawModel, { capability, explicit });
    const provider = ProviderFactory.getProvider(config, rawModel, { capability, explicit });
    return { provider, providerType, model: modelName || undefined, rawModel, explicit };
}

async function runImageEditOrPs(params = {}, methodName = 'agent.image.ps', capability = 'image.ps') {
    assertValidCandidateCount(params.n);
    const hydrated = await imageAssetBridge.hydrateImageInputs(params, null, config);
    const hasRef = Boolean(
        hydrated.image
        || (Array.isArray(hydrated.images) && hydrated.images.length > 0)
    );
    if (!hasRef) {
        throw jsonrpc.MISSING_PARAM('image (or sourceAssetId / images[])');
    }

    const { provider, model, explicit } = await resolveProviderAndModel(capability, hydrated.model);

    // Only delegate to legacy RemoveBgProvider when REMOVE_BG_API_KEY is set, provider is not mock,
    // AND caller gave no explicit model, prompt, multi-image reference, or Gemini Image 3 layout/storage options.
    if (
        methodName === 'agent.image.ps'
        && config.provider !== 'mock'
        && config.removeBgApiKey
        && !explicit
        && !hydrated.prompt
        && !hydrated.images
        && !hydrated.aspectRatio
        && !hydrated.imageSize
        && !hydrated.storeAsset
    ) {
        const RemoveBgProvider = require('../providers/removebg');
        const rbg = new RemoveBgProvider(config);
        const rawRbg = await rbg.psImage({
            ...hydrated,
            image: Buffer.isBuffer(hydrated.image) ? hydrated.image.toString('base64') : hydrated.image,
        });
        return imageAssetBridge.finalizeImageOutput(rawRbg, hydrated, null, config);
    }

    if (!provider || typeof provider.psImage !== 'function') {
        throw jsonrpc.INTERNAL_ERROR(`Selected AI provider does not support ${methodName}`);
    }

    const rawRes = await provider.psImage({
        ...hydrated,
        model,
        _methodName: methodName,
    });
    return imageAssetBridge.finalizeImageOutput(rawRes, hydrated, null, config);
}

// --- AGENT LOGIC ENTRY ---

/**
 * Agent Logic Registry
 * @why Centralizes all AI capabilities (Chat, Purpose, Focus, etc.) and handles 
 *      resilience through automatic retries for network-related LLM failures.
 */

// --- RESILIENCE & RETRY LOGIC ---

/**
 * isNetworkError
 * @why Identifies errors that are likely transient (e.g., rate limits, TLS issues).
 */
function isNetworkError(error) {
    if (!error) return false;
    if (error._isNetwork === true) return true;
    const status = Number(error.status || error.statusCode);
    if (status === 429 || (status >= 500 && status < 600)) return true;

    const networkPatterns = [
        'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND',
        'socket disconnected', 'socket hang up', 'network',
        'TLS', 'SSL', 'connection', 'timeout', 'fetch', 'undici'
    ];
    const msg = (error.message || '').toLowerCase();
    const code = (error.code || '').toString().toLowerCase();

    return networkPatterns.some(p =>
        msg.includes(p.toLowerCase()) || code.includes(p.toLowerCase())
    );
}

/**
 * withRetryableError
 * @why Wraps expensive LLM calls to provide a standardized, retryable error format to the frontend.
 * @process Catches network errors and re-throws with `retryable: true` metadata.
 */
async function withRetryableError(fn, methodName) {
    try {
        return await fn();
    } catch (error) {
        if (isNetworkError(error)) {
            logger.error(`Network error in ${methodName}: ${error.message}`);
            throw jsonrpc.RETRY_LATER(null, {
                retryable: true,
                retryAfter: 3000,
                originalError: error.message
            });
        }
        throw error;
    }
}

// --- CORE AI CAPABILITIES ---

const methods = {
    agent: {
        image: {
            parse: async (params = {}) => {
                return withRetryableError(async () => {
                    // Validate the provider-agnostic contract once, up front: a missing image is a
                    // caller error (-32602, not retried), not a provider INTERNAL_ERROR (-32603,
                    // which Router _tasks treat as transient and replay).
                    const hasImage = (typeof params.image === 'string' && params.image.trim() !== '')
                        || (Array.isArray(params.images) && params.images.length > 0);
                    if (!hasImage) throw jsonrpc.MISSING_PARAM('image');
                    const { provider, model } = await resolveProviderAndModel('image.parse', params.model);
                    if (params.mode === 'product') {
                        if (!provider || typeof provider.extractProductInfo !== 'function') {
                            throw jsonrpc.INVALID_PARAMS("mode 'product' is not supported by the selected AI provider");
                        }
                        return await provider.extractProductInfo({ ...params, model });
                    }
                    return await provider.parseImage({ ...params, model });
                }, 'agent.image.parse');
            },
            ps: async (params = {}) => {
                return withRetryableError(() => runImageEditOrPs(params, 'agent.image.ps', 'image.ps'), 'agent.image.ps');
            },
            edit: async (params = {}) => {
                return withRetryableError(() => runImageEditOrPs(params, 'agent.image.edit', 'image.edit'), 'agent.image.edit');
            },
            classify: async (params = {}) => {
                return withRetryableError(async () => {
                    const { provider, model } = await resolveProviderAndModel('image.classify', params.model);
                    return await provider.classifyImage({ ...params, model });
                }, 'agent.image.classify');
            },
            generate: async (params = {}) => {
                return withRetryableError(async () => {
                    if (!params.prompt || typeof params.prompt !== 'string') {
                        throw jsonrpc.MISSING_PARAM('prompt');
                    }
                    assertValidCandidateCount(params.n);
                    const hydrated = await imageAssetBridge.hydrateImageInputs(params, null, config);
                    const { provider, model } = await resolveProviderAndModel('image.generate', hydrated.model);
                    if (!provider || typeof provider.generateImage !== 'function') {
                        throw jsonrpc.INTERNAL_ERROR('Selected AI provider does not support agent.image.generate');
                    }
                    const rawRes = await provider.generateImage({ ...hydrated, model });
                    return imageAssetBridge.finalizeImageOutput(rawRes, hydrated, null, config);
                }, 'agent.image.generate');
            },
            process: async (params = {}) => {
                return withRetryableError(async () => {
                    assertValidCandidateCount(params.n);
                    const { provider, model } = await resolveProviderAndModel('image.process', params.model);
                    const rawRes = await provider.processImage({ ...params, model });
                    return imageAssetBridge.finalizeImageOutput(rawRes, params, null, config);
                }, 'agent.image.process');
            }
        },
        label: {
            scan: async (params = {}) => {
                return withRetryableError(async () => {
                    const { provider, model } = await resolveProviderAndModel('label.scan', params.model);
                    return await provider.scanLabel({ ...params, model });
                }, 'agent.label.scan');
            }
        },
        audio: {
            transcribe: async (params = {}) => {
                return withRetryableError(async () => {
                    const { provider, model } = await resolveProviderAndModel('audio.transcribe', params.model);
                    return await provider.transcribeAudio({ ...params, model });
                }, 'agent.audio.transcribe');
            }
        },
        text: {
            parse: async (params = {}) => {
                return withRetryableError(async () => {
                    const { provider, model } = await resolveProviderAndModel('text.parse', params.model);
                    return await provider.parseText({ ...params, model });
                }, 'agent.text.parse');
            },
            translate: async (params = {}) => {
                return withRetryableError(async () => {
                    const { provider, model } = await resolveProviderAndModel('text.translate', params.model);
                    return await provider.translateText({ ...params, model });
                }, 'agent.text.translate');
            }
        },
        /**
         * agent.purpose
         * @why Identifies what the user wants to do (Intent Detection).
         * @process 
         *   1. Resolves system capabilities.
         *   2. Hands over to the LLM provider for zero-shot or context-aware matching.
         */
        purpose: async (params = {}) => {
            return withRetryableError(async () => {
                const { provider, model } = await resolveProviderAndModel('agent.purpose', params.model);

                // Frontend-driven Two-Step Matching
                if (params.phase && params.context) {
                    return await provider.identifyPurposeWithContext({
                        text: params.text,
                        memory: params.memory || '',
                        phase: params.phase,
                        context: params.context,
                        model,
                        noWorkflow: params.noWorkflow
                    });
                }

                // Legacy mode
                const CapabilityManager = require('./capability');
                const systemCapabilities = await CapabilityManager.getCapabilities();

                return await provider.identifyPurpose({
                    text: params.text,
                    image: params.image,
                    memory: params.memory || '',
                    capabilities: systemCapabilities,
                    model,
                    noWorkflow: params.noWorkflow
                });
            }, 'agent.purpose');
        },
        chat: async (params = {}) => {
            return withRetryableError(async () => {
                const { provider, model } = await resolveProviderAndModel('agent.chat', params.model);
                return await provider.chat({ ...params, model });
            }, 'agent.chat');
        },
        focus: async (params = {}) => {
            return withRetryableError(async () => {
                const { provider, model } = await resolveProviderAndModel('agent.focus', params.model);

                if (!params.workflow_id || !params.user_input) {
                    throw jsonrpc.INTERNAL_ERROR('Missing required params: workflow_id, user_input');
                }

                const CapabilityManager = require('./capability');
                const allCapabilities = await CapabilityManager.getCapabilities();
                const cachedWf = allCapabilities.find(w => w.id === params.workflow_id || w.name === params.workflow_id);

                const workflow = {
                    id: params.workflow_id,
                    name: params.workflow_name || params.workflow_id,
                    desc: params.workflow_desc || '',
                    synonyms: params.synonyms || {},
                    required_inputs: params.required_inputs || [],
                    params: cachedWf ? cachedWf.params : [],
                    ai_meta: cachedWf ? cachedWf.ai_meta : undefined
                };

                return await provider.focus({
                    text: params.user_input,
                    memory: params.memory || '',
                    workflow,
                    currentParams: params.current_params || {},
                    missingFields: params.missing_fields || [],
                    model
                });
            }, 'agent.focus');
        },
        case: {
            generate: async (params = {}) => {
                return withRetryableError(async () => {
                    const { provider, model } = await resolveProviderAndModel('agent.case.generate', params.model);

                    const CapabilityManager = require('./capability');
                    const allCapabilities = await CapabilityManager.getCapabilities();

                    let workflow = allCapabilities.find(w =>
                        w.id === params.workflow_id ||
                        w.name === params.workflow_id ||
                        w.id === params.id ||
                        w.name === params.id
                    );

                    if (!workflow) {
                        const WorkflowManager = require('./workflow');
                        workflow = await WorkflowManager.getRawWorkflow(params.workflow_id || params.id);
                    }

                    if (!workflow) {
                        throw jsonrpc.INTERNAL_ERROR(`Workflow ${params.workflow_id || params.id} not found`);
                    }

                    return await provider.generateCases({
                        workflow,
                        count: params.count || 5,
                        model
                    });
                }, 'agent.case.generate');
            }
        },
        /**
         * agent.decide — structured, schema-bound decision (the AI ↔ manual boundary).
         * @why Fail-soft by design: provider/parse failure or low confidence returns
         *      escalate:true rather than throwing, so it is NOT wrapped in
         *      withRetryableError. See logic/decide.js for the inverted-gate + degradability rules.
         */
        decide: (params) => decideLogic.decide(params)
    }
};

module.exports = methods;
