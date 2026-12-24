const PromptBuilder = require('../../logic/prompt');
const { createLogger } = require('../../../../library/logger');
const { MODEL_VL, MODEL_EMBED, EMBED_API } = require('./constants');
const {
    MAX_IMAGES_PER_REQUEST,
    normalizeImageUri,
    collectImageInputs,
    extractJsonObject,
    extractCompatContent,
    extractCompatUsage,
} = require('./helpers');
const tokenLogger = require('../../lib/tokenLogger');

const logger = createLogger('agent');
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

module.exports = {
    async extractProductInfo({ images, schema, meta, model }) {
        logger.info('[Qwen] Extracting Product Info (Grouped Strategy)...');
        const targetModel = this._resolveModel(model, this.defaultVlModel || MODEL_VL);
        const lang = this.config.language || 'zh';

        const safeImages = (Array.isArray(images) ? images : (images ? [images] : [])).slice(0, MAX_IMAGES_PER_REQUEST);
        const appearanceGroup = safeImages.filter(img =>
            ['front', 'left', 'right', 'label'].includes(img?.meta?.role) || !img?.meta?.role
        );
        const technicalGroup = safeImages.filter(img =>
            ['back', 'nameplate', 'specs', 'specs_close'].includes(img?.meta?.role)
        );

        if (appearanceGroup.length === 0 && technicalGroup.length > 0) appearanceGroup.push(...technicalGroup);
        if (technicalGroup.length === 0 && appearanceGroup.length > 0) technicalGroup.push(...appearanceGroup);

        const runExtraction = async (groupImages, focus) => {
            if (groupImages.length === 0) return null;
            const prompt = PromptBuilder.buildProductExtraction(lang, schema, meta, focus);
            const imageUris = collectImageInputs({ images: groupImages });
            if (imageUris.length === 0) return null;
            const content = imageUris.map((url) => ({
                type: 'image_url',
                image_url: { url },
            }));
            content.push({ type: 'text', text: prompt });

            const response = await this._callCompatApi({
                messages: [{ role: 'user', content }],
            }, targetModel);

            const text = extractCompatContent(response);
            if (typeof text === 'string' && text) {
                const parsed = extractJsonObject(text);
                if (parsed && !Array.isArray(parsed)) return parsed;
                logger.warn(`[Qwen] Group ${focus} parse failed:`, text.substring(0, 100));
            }
            return null;
        };

        try {
            const [resA, resB] = await Promise.all([
                runExtraction(appearanceGroup, 'appearance'),
                runExtraction(technicalGroup, 'technical')
            ]);

            if (!resA && !resB) throw new Error('Both extraction groups failed to return valid data');

            const finalResults = {};
            const languages = ['zh', 'en', 'ja', 'ko'];

            languages.forEach(l => {
                const rawA = resA?.[l];
                const rawB = resB?.[l];
                const dataA = (rawA && typeof rawA === 'object' && !Array.isArray(rawA)) ? rawA : {};
                const dataB = (rawB && typeof rawB === 'object' && !Array.isArray(rawB)) ? rawB : {};
                finalResults[l] = {};
                const allFields = new Set([...Object.keys(dataA), ...Object.keys(dataB)]);

                allFields.forEach(field => {
                    if (PROTO_KEYS.has(field)) return;
                    const valA = Object.prototype.hasOwnProperty.call(dataA, field) ? dataA[field] : undefined;
                    const valB = Object.prototype.hasOwnProperty.call(dataB, field) ? dataB[field] : undefined;
                    let winner = valA;
                    const isTechField = ['specs', 'sku', 'model'].includes(field.toLowerCase());
                    const isAppField = ['name', 'description', 'title'].includes(field.toLowerCase());

                    if (isTechField && (valB?.confidence || 0) > 0) winner = valB;
                    else if (isAppField && (valA?.confidence || 0) > 0) winner = valA;
                    else if ((valB?.confidence || 0) > (valA?.confidence || 0)) winner = valB;

                    finalResults[l][field] = winner || { value: null, confidence: 0 };
                });
            });

            return {
                success: true,
                data: finalResults,
                metadata: { provider: 'qwen', model: targetModel, strategy: 'grouped', groups: { a: appearanceGroup.length, b: technicalGroup.length } }
            };
        } catch (error) {
            if (error._isNetwork) throw error;
            logger.error('[Qwen] Grouped Extraction Failed:', error.message);
            return { success: false, error: `分组提取失败: ${error.message}`, metadata: { provider: 'qwen', model: targetModel } };
        }
    },

    async parseImage({ image, images, prompt, schema, scene, lang, model, mimeType, think } = {}) {
        logger.info('[Qwen] Parsing Image...');
        const targetModel = this._resolveModel(model, this.defaultVlModel || MODEL_VL);
        const targetLang = lang || this.config.language || 'zh';

        try {
            const imageUris = collectImageInputs({ image, images, mimeType });
            if (imageUris.length === 0) {
                throw new Error('Missing required image input');
            }

            let effectivePrompt = (typeof prompt === 'string' && prompt.trim())
                ? prompt.trim()
                : PromptBuilder.buildVision(scene, targetLang);

            if (schema && typeof schema === 'object') {
                effectivePrompt = [
                    effectivePrompt,
                    '',
                    'Extract structured information strictly according to this JSON schema:',
                    JSON.stringify(schema, null, 2),
                    'Return ONLY valid JSON without markdown explanation.',
                ].join('\n');
            }

            const content = imageUris.map((url) => ({
                type: 'image_url',
                image_url: { url },
            }));
            content.push({ type: 'text', text: effectivePrompt });

            const payload = {
                messages: [{ role: 'user', content }],
            };
            if (typeof think === 'boolean') {
                payload.enable_thinking = think;
            }

            const response = await this._callCompatApi(payload, targetModel);
            const text = extractCompatContent(response);
            if (text === null) {
                throw new Error(response?.error?.message || response?.message || 'No output from Qwen VL');
            }

            const usage = extractCompatUsage(response);
            if (usage) {
                tokenLogger.log({
                    method: 'agent.image.parse',
                    model: targetModel,
                    provider: 'qwen',
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                });
            }

            const maybeJson = extractJsonObject(text);
            return {
                success: true,
                text,
                ...(maybeJson && !Array.isArray(maybeJson) ? { data: maybeJson } : {}),
                metadata: {
                    provider: 'qwen',
                    model: targetModel,
                    request_id: response.id || response.request_id,
                    usage,
                }
            };
        } catch (error) {
            if (error._isNetwork) { logger.warn('[Qwen] Image Network Error (Will retry):', error.message); throw error; }
            logger.error('[Qwen] Image Error:', error.message);
            return { success: false, error: error.message, metadata: { provider: 'qwen', model: targetModel } };
        }
    },

    async scanLabel({ image, model, mimeType, prompt: customPrompt, think } = {}) {
        logger.info('[Qwen] Scanning label...');
        const targetModel = this._resolveModel(model, this.defaultVlModel || MODEL_VL);
        const prompt = customPrompt || '请识别图片中产品标签上的SKU编号（料号/货号/型号）和条形码数值。只返回JSON，格式：{"sku":"...","barcode":"..."}。如果某项找不到，设为null。';

        try {
            const imageUri = normalizeImageUri(image, mimeType);
            if (!imageUri) throw new Error('Missing required image input');

            const payload = {
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'image_url', image_url: { url: imageUri } },
                        { type: 'text', text: prompt }
                    ]
                }],
            };
            if (typeof think === 'boolean') payload.enable_thinking = think;

            const response = await this._callCompatApi(payload, targetModel);

            const text = extractCompatContent(response) || '';
            const usage = extractCompatUsage(response);
            if (usage) tokenLogger.log({ method: 'agent.label.scan', model: targetModel, provider: 'qwen', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
            const parsed = extractJsonObject(text);
            if (parsed && !Array.isArray(parsed)) {
                const sku = parsed.sku === undefined || parsed.sku === null ? null : String(parsed.sku);
                const barcode = parsed.barcode === undefined || parsed.barcode === null ? null : String(parsed.barcode);
                return { success: true, sku, barcode };
            }
            return { success: true, sku: null, barcode: null };
        } catch (error) {
            if (error._isNetwork) throw error;
            logger.error('[Qwen] scanLabel Error:', error.message);
            return { success: false, error: error.message, sku: null, barcode: null };
        }
    },

    async classifyImage({ image, categories, lang, model, mimeType, think } = {}) {
        logger.info('[Qwen] Classifying image against category list...');
        const targetModel = this._resolveModel(model, this.defaultVlModel || MODEL_VL);
        const targetLang = lang || this.config.language || 'zh';

        // Build a compact category list for the prompt (leaf nodes preferred)
        const catLines = (categories || [])
            .map(c => `${c.id}: ${c.label?.[targetLang] || c.label?.zh || c.id}`)
            .join('\n');

        const prompt = targetLang === 'zh'
            ? `你是商品分类专家。请根据图片中的商品，从下列系统分类中选出最匹配的一个。\n\n分类列表：\n${catLines}\n\n只返回 JSON，格式：{"categoryId":"...","categoryName":"...","confidence":0.0-1.0,"reason":"一句话说明"}`
            : `You are a product classification expert. Based on the product in the image, choose the best matching category from the list below.\n\nCategory list:\n${catLines}\n\nReturn JSON only: {"categoryId":"...","categoryName":"...","confidence":0.0-1.0,"reason":"one sentence"}`;

        try {
            const imageUri = normalizeImageUri(image, mimeType);
            if (!imageUri) throw new Error('Missing required image input');

            const payload = {
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'image_url', image_url: { url: imageUri } },
                        { type: 'text', text: prompt }
                    ]
                }],
            };
            if (typeof think === 'boolean') payload.enable_thinking = think;

            const response = await this._callCompatApi(payload, targetModel);

            const text = extractCompatContent(response);
            if (text !== null) {
                const usage = extractCompatUsage(response);
                if (usage) tokenLogger.log({ method: 'agent.image.classify', model: targetModel, provider: 'qwen', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
                const result = extractJsonObject(text);
                if (result && !Array.isArray(result)) {
                    const confidence = typeof result.confidence === 'number' && Number.isFinite(result.confidence)
                        ? result.confidence
                        : 0;
                    return {
                        success: true,
                        categoryId: result.categoryId !== undefined && result.categoryId !== null ? String(result.categoryId) : '',
                        categoryName: result.categoryName !== undefined && result.categoryName !== null ? String(result.categoryName) : '',
                        confidence,
                        reason: result.reason !== undefined && result.reason !== null ? String(result.reason) : '',
                        metadata: { provider: 'qwen', model: targetModel },
                    };
                }
                throw new Error('No JSON in response');
            }
            throw new Error(response?.error?.message || response?.message || 'No output from Qwen VL');
        } catch (error) {
            if (error._isNetwork) throw error;
            logger.error('[Qwen] classifyImage Error:', error.message);
            return { success: false, error: error.message, metadata: { provider: 'qwen', model: targetModel } };
        }
    },

    async psImage({ image, mimeType, prompt, model, n = 1, fulfillmentId, profileId, _methodName = 'agent.image.ps' } = {}) {
        logger.info(`[Qwen/Wanxiang] ${_methodName}...`);
        const { WANX_EDIT_API, MODEL_WANX_EDIT } = require('./constants');
        const rawModel = String(model || '').trim().replace(/^qwen[/:]/i, '').trim();
        const targetModel = rawModel || MODEL_WANX_EDIT;
        const count = Math.max(1, Math.min(4, Math.trunc(Number(n) || 1)));

        try {
            const dataUri = normalizeImageUri(image, mimeType);
            if (!dataUri) throw new Error('Missing required image input');

            // Step 1: Submit async task
            const submitRes = await this._callApi(WANX_EDIT_API, {
                input: {
                    function: 'erase-background',
                    image: dataUri,
                    ...(prompt ? { prompt } : {}),
                },
                parameters: { n: count },
            }, targetModel, { 'X-DashScope-Async': 'enable' });

            const taskId = submitRes.output?.task_id;
            if (!taskId) throw new Error(submitRes.message || 'No task_id returned by Wanxiang');
            logger.info(`[Qwen/Wanxiang] Task submitted: ${taskId}`);

            // Step 2: Poll until done
            const result = await this._pollTask(taskId);
            const urls = (result.output?.results || []).map((r) => r && r.url).filter(Boolean);
            const url = urls[0];
            if (!url) throw new Error('No output URL in Wanxiang result');

            tokenLogger.log({
                method: _methodName,
                model: targetModel,
                provider: 'qwen',
                images: urls.length,
                hasImageOutput: true,
                fulfillmentId,
                profileId,
            });

            return {
                success: true,
                url,
                mimeType: 'image/png',
                _rawItems: urls.map((u) => ({ url: u, mimeType: 'image/png' })),
                metadata: { provider: 'qwen/wanxiang', model: targetModel, task_id: taskId, count: urls.length }
            };
        } catch (error) {
            if (error._isNetwork) throw error;
            logger.error(`[Qwen/Wanxiang] ${_methodName} Error:`, error.message);
            throw error;
        }
    },

    async getMultimodalEmbedding({ image, text, model, mimeType } = {}) {
        logger.info('[Qwen] Getting Multimodal Embedding...');
        const targetModel = this._resolveModel(model, MODEL_EMBED);

        try {
            const contents = [];
            if (image) {
                const dataUri = normalizeImageUri(image, mimeType);
                if (dataUri) contents.push({ image: dataUri });
            }
            if (text) {
                contents.push({ text });
            }
            if (contents.length === 0) {
                throw new Error('Missing required image or text input for multimodal embedding');
            }

            const response = await this._callApi(EMBED_API, {
                input: { contents }
            }, targetModel);

            const embedding = response.output?.embeddings?.[0]?.embedding;
            if (!embedding) throw new Error(response.message || 'No embedding returned by Qwen');

            if (response.usage) {
                tokenLogger.log({
                    method: 'agent.tensor.embedding',
                    model: targetModel,
                    provider: 'qwen',
                    inputTokens: response.usage.input_tokens || 0,
                    outputTokens: 0 // Embeddings usually have 0 output tokens
                });
            }

            return {
                success: true,
                embedding,
                metadata: {
                    provider: 'qwen',
                    model: targetModel,
                    request_id: response.request_id,
                    usage: response.usage ? {
                        inputTokens: response.usage.input_tokens,
                        totalTokens: response.usage.input_tokens
                    } : null
                }
            };
        } catch (error) {
            logger.error('[Qwen] Embedding Error:', error.message);
            throw error;
        }
    }
};
