module.exports = {
    DASHSCOPE_BASE_URL: 'dashscope.aliyuncs.com',
    MODEL_CHAT: 'qwen-turbo',
    MODEL_VL: 'qwen3-vl-plus',
    MODEL_AUDIO: 'qwen-audio-turbo',
    MODEL_BG_GEN: 'background-generation',
    // 万相 (Wanxiang) image editing & text-to-image — async task API
    MODEL_WANX_EDIT: 'wanx2.1-imageedit',
    MODEL_WANX_T2I: 'wanx2.1-t2i-turbo',
    MODEL_EMBED: 'multimodal-embedding-v1',
    // OpenAI-compatible unified chat/multimodal endpoint (supports legacy qwen-* and qwen3/3.5+ omni models)
    COMPAT_CHAT_API: '/compatible-mode/v1/chat/completions',
    TEXT_API: '/api/v1/services/aigc/text-generation/generation',
    VL_API: '/api/v1/services/aigc/multimodal-generation/generation',
    BG_GEN_API: '/api/v1/services/aigc/background-generation/generation',
    WANX_EDIT_API: '/api/v1/services/aigc/image2image/image-synthesis',
    WANX_T2I_API: '/api/v1/services/aigc/text2image/image-synthesis',
    EMBED_API: '/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding',
    TASK_QUERY_API: '/api/v1/tasks',  // GET /api/v1/tasks/{task_id}
};
