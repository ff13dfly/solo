const https = require('https');
const { createLogger } = require('../../../../library/logger');
const { DASHSCOPE_BASE_URL, COMPAT_CHAT_API, MODEL_CHAT, MODEL_VL } = require('./constants');

const text = require('./text');
const vision = require('./vision');
const intent = require('./intent');
const tools = require('./tools');
const generation = require('./generation');
const audio = require('./audio');

const logger = createLogger('agent');

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16MB response safety cap

function resolveTimeoutMs(raw, fallback = 60000) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5000) return fallback;
    return Math.min(Math.trunc(n), 300000);
}

class QwenProvider {
    constructor(config = {}) {
        this.config = config || {};
        this.apiKey = this.config.qwenApiKey;
        this.defaultChatModel = String(this.config.qwenChatModel || process.env.QWEN_CHAT_MODEL || MODEL_CHAT).trim() || MODEL_CHAT;
        this.defaultVlModel = String(this.config.qwenVlModel || process.env.QWEN_VL_MODEL || MODEL_VL).trim() || MODEL_VL;
        this.timeoutMs = resolveTimeoutMs(this.config.qwenTimeoutMs || process.env.QWEN_TIMEOUT_MS, 60000);
        this.requestFn = typeof this.config.requestFn === 'function' ? this.config.requestFn : https.request;
    }

    _resolveModel(model, fallback) {
        const effectiveFallback = fallback || this.defaultChatModel || MODEL_CHAT;
        const raw = String(model || '').trim().replace(/^qwen[/:]/i, '').trim();
        if (!raw || raw.toLowerCase() === 'qwen') return effectiveFallback;
        return raw;
    }

    _sanitizeErrText(msg, maxLen = 1000) {
        let s = String(msg || '');
        if (this.apiKey && s.includes(this.apiKey)) {
            s = s.split(this.apiKey).join('[REDACTED]');
        }
        return s.length > maxLen ? `${s.slice(0, maxLen)}...` : s;
    }

    async _postJson(path, payloadObj, extraHeaders = {}) {
        return new Promise((resolve, reject) => {
            if (!this.apiKey) return reject(new Error('Missing DashScope API Key'));

            const payload = JSON.stringify(payloadObj);
            const options = {
                hostname: DASHSCOPE_BASE_URL,
                path,
                method: 'POST',
                headers: {
                    ...extraHeaders,
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${this.apiKey}`,
                    'Content-Length': Buffer.byteLength(payload),
                }
            };

            let settled = false;
            let wallTimer = null;
            const settle = (fn, val) => {
                if (settled) return;
                settled = true;
                if (wallTimer) {
                    clearTimeout(wallTimer);
                    wallTimer = null;
                }
                fn(val);
            };
            const rejectNetwork = (err) => {
                const safeErr = err instanceof Error ? err : new Error(String(err || 'Network error'));
                safeErr.message = this._sanitizeErrText(safeErr.message);
                safeErr._isNetwork = true;
                settle(reject, safeErr);
            };

            const req = this.requestFn(options, (res) => {
                const chunks = [];
                let totalBytes = 0;

                res.on('data', (chunk) => {
                    if (settled) return;
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
                    totalBytes += buf.length;
                    if (totalBytes > MAX_RESPONSE_BYTES) {
                        const err = new Error(`DashScope response exceeded maximum size of ${MAX_RESPONSE_BYTES} bytes`);
                        if (typeof res.resume === 'function') res.resume();
                        if (typeof req.destroy === 'function') req.destroy(err);
                        settle(reject, err);
                        return;
                    }
                    chunks.push(buf);
                });

                res.on('error', (err) => rejectNetwork(err));
                res.on('aborted', () => rejectNetwork(new Error('DashScope response aborted')));
                res.on('close', () => {
                    if (!settled && res.complete === false) {
                        rejectNetwork(new Error('DashScope response closed prematurely'));
                    }
                });

                res.on('end', () => {
                    if (settled) return;
                    const data = Buffer.concat(chunks, totalBytes).toString('utf8');
                    try {
                        const response = JSON.parse(data);
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            settle(resolve, response);
                        } else {
                            const err = new Error(this._sanitizeErrText(JSON.stringify(response)) || `API Error: ${res.statusCode}`);
                            err.status = res.statusCode;
                            if (res.statusCode === 429 || res.statusCode >= 500) {
                                err._isNetwork = true;
                            }
                            settle(reject, err);
                        }
                    } catch (e) {
                        const err = new Error(`Invalid JSON response (HTTP ${res.statusCode}): ${this._sanitizeErrText(data, 300)}`);
                        err.status = res.statusCode;
                        if (res.statusCode === 429 || res.statusCode >= 500) {
                            err._isNetwork = true;
                        }
                        settle(reject, err);
                    }
                });
            });

            const timeoutErr = () => new Error(`DashScope API timeout after ${Math.round(this.timeoutMs / 1000)}s`);
            wallTimer = setTimeout(() => {
                const err = timeoutErr();
                if (typeof req.destroy === 'function') req.destroy(err);
                rejectNetwork(err);
            }, this.timeoutMs);
            if (wallTimer && typeof wallTimer.unref === 'function') wallTimer.unref();

            if (typeof req.setTimeout === 'function') {
                req.setTimeout(this.timeoutMs, () => {
                    const err = timeoutErr();
                    if (typeof req.destroy === 'function') req.destroy(err);
                    rejectNetwork(err);
                });
            }
            req.on('error', (e) => rejectNetwork(e));
            req.write(payload);
            req.end();
        });
    }

    async _callApi(path, body, model, extraHeaders = {}) {
        const cleanModel = this._resolveModel(model, model);
        return this._postJson(path, {
            model: cleanModel,
            input: body.input,
            parameters: body.parameters || {}
        }, extraHeaders);
    }

    /**
     * Call DashScope's unified OpenAI-compatible chat completions endpoint
     * (`/compatible-mode/v1/chat/completions`), which supports legacy qwen-*,
     * qwen3-vl-*, and native multimodal qwen3.5+ / qwen3.8-max uniformly.
     */
    async _callCompatApi(body, model, extraHeaders = {}) {
        const cleanModel = this._resolveModel(model, this.defaultChatModel);
        return this._postJson(COMPAT_CHAT_API, {
            ...body,
            model: cleanModel,
        }, extraHeaders);
    }

    /** Poll a DashScope async task until SUCCEEDED / FAILED (max 90s) */
    async _pollTask(taskId, { pollInterval = 2000, maxWait = 90000 } = {}) {
        const { TASK_QUERY_API } = require('./constants');
        const deadline = Date.now() + maxWait;

        const query = () => new Promise((resolve, reject) => {
            const options = {
                hostname: DASHSCOPE_BASE_URL,
                path: `${TASK_QUERY_API}/${taskId}`,
                method: 'GET',
                headers: { 'Authorization': `Bearer ${this.apiKey}` }
            };
            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => {
                    try { resolve(JSON.parse(data)); }
                    catch (e) { reject(new Error(`Invalid task response: ${data}`)); }
                });
            });
            req.setTimeout(15000, () => req.destroy(new Error('Task query timeout')));
            req.on('error', reject);
            req.end();
        });

        while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, pollInterval));
            const res = await query();
            const status = res.output?.task_status;
            if (status === 'SUCCEEDED') return res;
            if (status === 'FAILED') throw new Error(res.output?.message || `Wanxiang task failed: ${taskId}`);
            // PENDING / RUNNING → keep polling
        }
        throw new Error(`Wanxiang task timeout (${taskId})`);
    }
}

Object.assign(QwenProvider.prototype, text, vision, intent, tools, generation, audio);

module.exports = QwenProvider;
