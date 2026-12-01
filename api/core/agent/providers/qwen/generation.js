const { MODEL_BG_GEN, MODEL_WANX_T2I, BG_GEN_API, WANX_T2I_API } = require('./constants');
const { createLogger } = require('../../../../library/logger');
const tokenLogger = require('../../lib/tokenLogger');

const logger = createLogger('agent');

const ASPECT_TO_WANX_SIZE = Object.freeze({
    '1:1':  '1024*1024',
    '3:4':  '768*1024',
    '4:3':  '1024*768',
    '9:16': '720*1280',
    '16:9': '1280*720',
    '4:5':  '800*1000',
    '5:4':  '1000*800',
    '2:3':  '832*1248',
    '3:2':  '1248*832',
    '21:9': '1344*576',
});

/**
 * Qwen / DashScope Wanxiang Image Generation Capability
 * @why Implements AIGC (Text-to-Image & Background Gen) via Alibaba DashScope.
 */
module.exports = {
    async generateImage({ prompt, model, aspectRatio, n = 1, fulfillmentId, profileId } = {}) {
        logger.info('[Qwen/Wanxiang] Generating image from prompt...');
        const count = Math.max(1, Math.min(4, Math.trunc(Number(n) || 1)));
        const rawModel = String(model || '').trim().replace(/^qwen[/:]/i, '').trim();
        const targetModel = rawModel || MODEL_WANX_T2I || 'wanx2.1-t2i-turbo';
        const size = (aspectRatio && ASPECT_TO_WANX_SIZE[aspectRatio]) || '1024*1024';

        const submitRes = await this._callApi(WANX_T2I_API, {
            input: { prompt },
            parameters: { n: count, size },
        }, targetModel, { 'X-DashScope-Async': 'enable' });

        const taskId = submitRes.output && submitRes.output.task_id;
        if (!taskId) {
            throw new Error(submitRes.message || 'No task_id returned by DashScope Wanxiang text2image');
        }
        const result = await this._pollTask(taskId);
        const urls = ((result.output && result.output.results) || []).map((r) => r && r.url).filter(Boolean);
        if (!urls.length) {
            throw new Error('No output URL in DashScope Wanxiang text2image result');
        }

        tokenLogger.log({
            method: 'agent.image.generate',
            model: targetModel,
            provider: 'qwen',
            images: urls.length,
            hasImageOutput: true,
            fulfillmentId,
            profileId,
        });

        return {
            success: true,
            url: urls[0],
            mimeType: 'image/png',
            _rawItems: urls.map((u) => ({ url: u, mimeType: 'image/png' })),
            metadata: { provider: 'qwen/wanxiang', model: targetModel, task_id: taskId, count: urls.length },
        };
    },

    async processImage({ image, scene = 'studio', model, n = 1, fulfillmentId, profileId } = {}) {
        logger.info('[Qwen] Processing image for ecommerce...');
        const count = Math.max(1, Math.min(4, Math.trunc(Number(n) || 1)));
        const rawModel = String(model || '').trim().replace(/^qwen[/:]/i, '').trim();
        const effModel = (rawModel && rawModel !== 'qwen-bg-gen') ? rawModel : (MODEL_BG_GEN || 'background-generation');

        logger.info('[Qwen] Calling DashScope Background Generation...');
        const bgRes = await this._callApi(BG_GEN_API, {
            input: {
                main_image_url: image,
                prompt: `professional ecommerce ${scene} background, simple white or studio setup, high resolution, soft lighting`
            },
            parameters: {
                n: count,
                ref_prompt: scene
            }
        }, effModel);

        if (bgRes.output && bgRes.output.results) {
            const urls = bgRes.output.results.map((r) => r && r.url).filter(Boolean);
            tokenLogger.log({
                method: 'agent.image.process',
                model: effModel,
                provider: 'qwen',
                images: urls.length || 1,
                hasImageOutput: true,
                fulfillmentId,
                profileId,
            });
            return {
                success: true,
                url: urls[0],
                mimeType: 'image/png',
                _rawItems: urls.map((u) => ({ url: u, mimeType: 'image/png' })),
                metadata: { provider: 'qwen', model: effModel, request_id: bgRes.request_id, count: urls.length }
            };
        }

        throw new Error(bgRes.message || 'Image generation failed');
    }
};
