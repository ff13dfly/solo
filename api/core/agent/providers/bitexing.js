const OpenAI = require('openai');
const axios = require('axios');
const { createLogger } = require('../../../library/logger');
const { collectImageInputs, extractJsonObject } = require('./qwen/helpers');
const logger = createLogger('agent');

/**
 * Bitexing Provider
 * @why Implements Agent reasoning using the Bitexing AI proxy for Gemini.
 * @attention This is a dedicated provider for the bitexingai.com gateway.
 */
class BitexingProvider {
    // --- INITIALIZATION ---
    constructor(config) {
        this.config = config;
        this.client = new OpenAI({
            apiKey: config.bitexingApiKey,
            baseURL: config.bitexingBaseUrl
        });
        // Default model for Bitexing is Gemini (Banana)
        this.defaultModel = "gemini-3.1-flash-image-preview";
    }

    /** Strip an explicit `bitexing/` or `bitexing:` namespace prefix (parity with other providers). */
    _resolveModel(model) {
        const raw = String(model || '').trim();
        if (!raw || raw.toLowerCase() === 'bitexing') return this.defaultModel;
        return raw.replace(/^bitexing[/:]/i, '').trim() || this.defaultModel;
    }

    // --- CORE LLM METHODS ---

    async parseImage({ image, images, prompt, schema, mimeType, model } = {}) {
        logger.info('[Bitexing] Parsing Image (Banana)...');
        const targetModel = this._resolveModel(model);
        
        try {
            // Same normalization/SSRF guard as OpenAI/Qwen: merges image + images[], sniffs
            // MIME for bare base64 (jpeg/png/webp/gif/bmp/avif/tiff allowlist), accepts only
            // public http(s) URLs (no credentials / internal or reserved hosts).
            const imageUris = collectImageInputs({ image, images, mimeType });
            if (imageUris.length === 0) {
                throw new Error('Missing required image input');
            }

            let effectivePrompt = (typeof prompt === 'string' && prompt.trim())
                ? prompt.trim()
                : "Describe this image";
            if (schema && typeof schema === 'object') {
                effectivePrompt = [
                    effectivePrompt,
                    '',
                    'Extract structured information strictly according to this JSON schema:',
                    JSON.stringify(schema, null, 2),
                    'Return ONLY valid JSON without markdown explanation.',
                ].join('\n');
            }
            
            const response = await this.client.chat.completions.create({
                model: targetModel,
                messages: [
                    {
                        role: "user",
                        content: [
                            { type: "text", text: effectivePrompt },
                            ...imageUris.map((url) => ({ type: "image_url", image_url: { url } })),
                        ],
                    },
                ],
            });

            const text = response.choices[0].message.content;

            const parsed = extractJsonObject(text);
            if (parsed && !Array.isArray(parsed)) {
                return {
                    success: true,
                    data: parsed,
                    metadata: { provider: 'bitexing', model: targetModel }
                };
            }

            return {
                success: true,
                data: { text },
                metadata: { provider: 'bitexing', model: targetModel }
            };
        } catch (error) {
            logger.error('[Bitexing] Image Error:', error);
            throw error;
        }
    }

    async psImage({ image, mask, prompt, model }) {
        logger.info('[Bitexing] Processing PS (Axios Native)...');
        const targetModel = this._resolveModel(model);
        
        try {
            const formData = new FormData();
            
            // Convert base64 to Blob for FormData
            const imgBuffer = Buffer.from(image.replace(/^data:image\/\w+;base64,/, ""), 'base64');
            const imgBlob = new Blob([imgBuffer], { type: 'image/jpeg' });
            formData.append('image', imgBlob, 'image.jpg');
            
            if (mask) {
                const maskBuffer = Buffer.from(mask.replace(/^data:image\/\w+;base64,/, ""), 'base64');
                const maskBlob = new Blob([maskBuffer], { type: 'image/png' });
                formData.append('mask', maskBlob, 'mask.png');
            }
            
            formData.append('prompt', prompt || "Background replacement");
            formData.append('model', targetModel);
            formData.append('response_format', 'b64_json');

            const response = await axios.post(`${this.config.bitexingBaseUrl}/images/edits`, formData, {
                headers: {
                    'Authorization': `Bearer ${this.config.bitexingApiKey}`,
                    ...formData.headers // Modern Node handles this automatically, but extra safety
                }
            });

            return {
                success: true,
                image: response.data.data[0].b64_json,
                metadata: { provider: 'bitexing', model: targetModel }
            };
        } catch (error) {
            const errorMsg = error.response ? JSON.stringify(error.response.data) : error.message;
            logger.error('[Bitexing] PS Axios Error:', errorMsg);
            throw new Error(errorMsg);
        }
    }

    async parseText({ text, schema, model }) {
        logger.info('[Bitexing] Parsing Text...');
        const targetModel = this._resolveModel(model);
        
        try {
            const prompt = `
                Analyze the following text and extract information according to this schema:
                ${JSON.stringify(schema ?? {}, null, 2)}
                
                Text: "${text}"
                
                Return ONLY valid JSON.
            `;

            const response = await this.client.chat.completions.create({
                model: targetModel,
                messages: [{ role: "user", content: prompt }],
                response_format: { type: "json_object" }
            });

            const output = response.choices[0].message.content;
            return {
                success: true,
                data: JSON.parse(output),
                metadata: { provider: 'bitexing', model: targetModel }
            };
        } catch (error) {
            logger.error('[Bitexing] Text Error:', error);
            throw error;
        }
    }

    async chat(params) {
        const { text, model } = params;
        logger.info('[Bitexing] Chatting...');
        const targetModel = this._resolveModel(model);
        const lang = this.config.language || 'zh';
        const PromptBuilder = require('../logic/prompt');

        try {
            const prompt = PromptBuilder.buildChat(text, this.config, lang);
            const response = await this.client.chat.completions.create({
                model: targetModel,
                messages: [{ role: "user", content: prompt }]
            });

            return {
                success: true,
                text: response.choices[0].message.content,
                metadata: { provider: 'bitexing', model: targetModel }
            };
        } catch (error) {
            logger.error('[Bitexing] Chat Error:', error);
            throw error;
        }
    }

    async suggestCategoryAttrs({ categoryPath, model }) {
        logger.info('[Bitexing] Suggesting attributes:', categoryPath.join(' > '));
        const targetModel = this._resolveModel(model);
        const PromptBuilder = require('../logic/prompt');
        const { system, user } = PromptBuilder.buildCategoryAttrSuggest(categoryPath);
        
        try {
            const response = await this.client.chat.completions.create({
                model: targetModel,
                messages: [
                    { role: "system", content: system },
                    { role: "user", content: user }
                ],
                response_format: { type: "json_object" }
            });

            const text = response.choices[0].message.content.trim();
            const attrs = JSON.parse(text);
            return attrs;
        } catch (error) {
            logger.error('[Bitexing] Suggest Error:', error);
            throw error;
        }
    }

    // Required placeholders
    async transcribeAudio() { throw new Error("Audio not implemented for Bitexing yet."); }
    async identifyPurposeWithContext() { throw new Error("Method not implemented for Bitexing."); }
    async identifyPurpose() { throw new Error("Method not implemented for Bitexing."); }
    async focus() { throw new Error("Method not implemented for Bitexing."); }
}

module.exports = BitexingProvider;
