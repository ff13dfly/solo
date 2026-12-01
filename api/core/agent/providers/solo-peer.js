/**
 * Cross-Box SOLO Peer Agent Provider (`api/core/agent/providers/solo-peer.js`)
 *
 * Allows a headless Linux SOLO node without a local GPU (e.g. `BC001` / `BC002`)
 * to delegate `agent.*` inference calls to another SOLO stack that hosts local
 * multimodal compute (e.g. `catalog-mini` Mac mini M4 running Ollama `qwen3.5:9b`)
 * via the standard SOLO Router `/jsonrpc` protocol (`library/peer-relay.js`).
 *
 * Model routing syntax:
 *   - `solo-peer/ollama/qwen3.5:9b` -> calls remote `agent.*` with `model: "ollama/qwen3.5:9b"`
 *   - `solo-peer/qwen-max`          -> calls remote `agent.*` with `model: "qwen-max"`
 *   - `solo-peer`                   -> calls remote `agent.*` with default model (`ollama/qwen3.5:9b`)
 *
 * Business services on the caller node still only call local `relay.call('agent.*')`;
 * cross-box transport, auth handshake, token refresh, and hop guard are encapsulated here.
 */

const { createPeerRelay } = require('../../../library/peer-relay');
const { createLogger } = require('../../../library/logger');
const tokenLogger = require('../lib/tokenLogger');

const logger = createLogger('agent');

function stripSoloPeerPrefix(model, fallback = 'ollama/qwen3.5:9b') {
    const raw = String(model || '').trim();
    if (!raw || raw.toLowerCase() === 'solo-peer') return fallback;
    const stripped = raw.replace(/^solo-peer[/:]/i, '').trim();
    if (/^solo-peer(?:$|[/:])/i.test(stripped)) {
        throw new Error(`SoloPeerProvider: recursive solo-peer model routing is not allowed ("${raw}")`);
    }
    return stripped || fallback;
}

class SoloPeerProvider {
    constructor(config = {}) {
        this.config = config;
        this.defaultDownstreamModel = config.peerAgentDefaultModel || 'ollama/qwen3.5:9b';
        this.peerRelay = config.peerRelay || createPeerRelay({
            endpoint: config.peerAgentUrl || process.env.SOLO_AGENT_PEER_URL || '',
            apiKey: config.peerAgentApiKey || process.env.SOLO_AGENT_PEER_API_KEY || '',
            token: config.peerAgentToken || process.env.SOLO_AGENT_PEER_TOKEN || '',
            user: config.peerAgentUser || process.env.SOLO_AGENT_PEER_USER || '',
            password: config.peerAgentPassword || process.env.SOLO_AGENT_PEER_PASSWORD || '',
            timeoutMs: Number(config.peerAgentTimeoutMs || process.env.SOLO_AGENT_PEER_TIMEOUT_MS || 60000),
            fetchFn: config.fetchFn,
        });
    }

    resolveDownstreamModel(model) {
        return stripSoloPeerPrefix(model, this.defaultDownstreamModel);
    }

    _logPeerUsage(method, downstreamModel, res) {
        const usage = res && res.metadata && res.metadata.usage;
        const inputTokens = Number((usage && (usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokenCount)) || 0);
        const outputTokens = Number((usage && (usage.outputTokens ?? usage.completion_tokens ?? usage.candidatesTokenCount)) || 0);
        const images = Array.isArray(res && res.items)
            ? res.items.length
            : (res && (res.image || res.assetId || res.url) && /^agent\.image\.(?:ps|edit|generate|process)$/.test(method) ? 1 : 0);
        tokenLogger.log({
            method,
            model: downstreamModel,
            provider: 'solo-peer',
            tier: 'peer',
            inputTokens,
            outputTokens,
            images,
            costUsd: 0,
        });
    }

    _decorateMetadata(res, downstreamModel, method) {
        if (method && res && res.success !== false) {
            this._logPeerUsage(method, downstreamModel, res);
        }
        if (!res || typeof res !== 'object') return res;
        return {
            ...res,
            metadata: {
                ...(res.metadata || {}),
                provider: 'solo-peer',
                upstreamProvider: res.metadata?.provider || 'remote',
                model: downstreamModel,
            },
        };
    }

    async chat(params = {}) {
        const downstreamModel = this.resolveDownstreamModel(params.model);
        const res = await this.peerRelay.call('agent.chat', {
            ...params,
            model: downstreamModel,
        }, { propagateHop: true });
        return this._decorateMetadata(res, downstreamModel, 'agent.chat');
    }

    async parseText(params = {}) {
        const downstreamModel = this.resolveDownstreamModel(params.model);
        const res = await this.peerRelay.call('agent.text.parse', {
            ...params,
            model: downstreamModel,
        }, { propagateHop: true });
        return this._decorateMetadata(res, downstreamModel, 'agent.text.parse');
    }

    async translateText(params = {}) {
        const downstreamModel = this.resolveDownstreamModel(params.model);
        const res = await this.peerRelay.call('agent.text.translate', {
            ...params,
            model: downstreamModel,
        }, { propagateHop: true });
        return this._decorateMetadata(res, downstreamModel, 'agent.text.translate');
    }

    async parseImage(params = {}) {
        const downstreamModel = this.resolveDownstreamModel(params.model);
        const res = await this.peerRelay.call('agent.image.parse', {
            ...params,
            model: downstreamModel,
        }, { propagateHop: true });
        return this._decorateMetadata(res, downstreamModel, 'agent.image.parse');
    }

    async extractProductInfo(params = {}) {
        const downstreamModel = this.resolveDownstreamModel(params.model);
        const res = await this.peerRelay.call('agent.image.parse', {
            ...params,
            mode: 'product',
            model: downstreamModel,
        }, { propagateHop: true });
        return this._decorateMetadata(res, downstreamModel, 'agent.image.parse');
    }

    async classifyImage(params = {}) {
        const downstreamModel = this.resolveDownstreamModel(params.model);
        const res = await this.peerRelay.call('agent.image.classify', {
            ...params,
            model: downstreamModel,
        }, { propagateHop: true });
        return this._decorateMetadata(res, downstreamModel, 'agent.image.classify');
    }

    resolveImageDownstreamModel(model) {
        const raw = String(model || '').trim();
        if (!raw || raw.toLowerCase() === 'solo-peer') return undefined;
        return stripSoloPeerPrefix(raw, undefined);
    }

    _preparePeerImageParams(params = {}) {
        const {
            _methodName,
            sourceAssetId: _dropSrcAsset,
            storeAsset: _dropStore,
            assetVisibility: _dropVis,
            visibility: _dropVis2,
            assetTtlSec: _dropTtl,
            returnBase64: _dropRetB64,
            fulfillmentId: _dropFid,
            profileId: _dropProf,
            ...rest
        } = params;

        const out = { ...rest };
        if (Buffer.isBuffer(out.image)) {
            const mime = out.mimeType || 'image/png';
            out.image = `data:${mime};base64,${out.image.toString('base64')}`;
        }
        if (Buffer.isBuffer(out.mask)) {
            out.mask = `data:image/png;base64,${out.mask.toString('base64')}`;
        }
        if (Array.isArray(out.images)) {
            out.images = out.images.map((it) => {
                if (Buffer.isBuffer(it)) {
                    return { data: it.toString('base64'), mimeType: 'image/png' };
                }
                if (it && typeof it === 'object' && Buffer.isBuffer(it.buffer)) {
                    return { data: it.buffer.toString('base64'), mimeType: it.mimeType || 'image/png' };
                }
                if (it && typeof it === 'object') {
                    const { assetId: _dropItemAsset, buffer: _dropBuf, ...cleanIt } = it;
                    return cleanIt;
                }
                return it;
            });
        }
        return out;
    }

    _attachRawItemsFromPeer(res) {
        if (!res || typeof res !== 'object' || res.success === false) return res;
        if (Array.isArray(res.items) && res.items.length > 0) {
            const rawItems = res.items.map((it) => {
                if (it && typeof it.image === 'string' && it.image) {
                    return {
                        buffer: Buffer.from(it.image, 'base64'),
                        mimeType: it.mimeType || 'image/png',
                        width: it.width || null,
                        height: it.height || null,
                    };
                }
                if (it && typeof it.url === 'string' && it.url) {
                    return { url: it.url, mimeType: it.mimeType || 'image/png' };
                }
                return null;
            }).filter(Boolean);
            if (rawItems.length > 0) {
                return { ...res, _rawItems: rawItems };
            }
        }
        return res;
    }

    async psImage(params = {}) {
        const downstreamModel = this.resolveImageDownstreamModel(params.model);
        const targetMethod = params._methodName === 'agent.image.edit' ? 'agent.image.edit' : 'agent.image.ps';
        const rpcParams = this._preparePeerImageParams(params);
        if (downstreamModel) rpcParams.model = downstreamModel;
        else delete rpcParams.model;
        const res = await this.peerRelay.call(targetMethod, rpcParams, { propagateHop: true });
        return this._attachRawItemsFromPeer(this._decorateMetadata(res, downstreamModel || res?.metadata?.model || 'remote-default', targetMethod));
    }

    async generateImage(params = {}) {
        const downstreamModel = this.resolveImageDownstreamModel(params.model);
        const rpcParams = this._preparePeerImageParams(params);
        if (downstreamModel) rpcParams.model = downstreamModel;
        else delete rpcParams.model;
        const res = await this.peerRelay.call('agent.image.generate', rpcParams, { propagateHop: true });
        return this._attachRawItemsFromPeer(this._decorateMetadata(res, downstreamModel || res?.metadata?.model || 'remote-default', 'agent.image.generate'));
    }

    async scanLabel(params = {}) {
        const downstreamModel = this.resolveDownstreamModel(params.model);
        const res = await this.peerRelay.call('agent.label.scan', {
            ...params,
            model: downstreamModel,
        }, { propagateHop: true });
        if (res && res.success !== false) {
            this._logPeerUsage('agent.label.scan', downstreamModel, res);
        }
        return res;
    }

    /**
     * decide — delegates `agent.decide` to the remote SOLO peer and adapts the
     * response back into the provider contract expected by local `logic/decide.js`.
     */
    async decide({ instruction, context, choices, schema, model, threshold, confidence_threshold, risk_tolerance }) {
        const downstreamModel = this.resolveDownstreamModel(model);
        const effThreshold = confidence_threshold !== undefined ? confidence_threshold : threshold;
        try {
            const res = await this.peerRelay.call('agent.decide', {
                instruction,
                context,
                choices,
                schema,
                ...(effThreshold !== undefined ? { confidence_threshold: effThreshold } : {}),
                ...(risk_tolerance !== undefined ? { risk_tolerance } : {}),
                model: downstreamModel,
            }, { propagateHop: true });
            if (!res || typeof res !== 'object') {
                return {
                    success: false,
                    error: 'Empty response from solo-peer agent.decide',
                    metadata: { provider: 'solo-peer', model: downstreamModel },
                };
            }
            this._logPeerUsage('agent.decide', downstreamModel, res);
            if (res.escalate && (res.decision === null || res.decision === undefined)) {
                return {
                    success: false,
                    error: res.reason || 'Remote peer escalated decision',
                    metadata: {
                        ...(res.metadata || {}),
                        provider: 'solo-peer',
                        model: downstreamModel,
                    },
                };
            }
            return {
                success: true,
                data: {
                    decision: res.decision,
                    confidence: res.confidence,
                    reason: res.reason,
                    ...(res.escalate ? { escalate: true } : {}),
                    ...(res.fields ? { fields: res.fields } : {}),
                },
                metadata: {
                    ...(res.metadata || {}),
                    provider: 'solo-peer',
                    upstreamProvider: res.metadata?.provider || 'remote',
                    model: downstreamModel,
                },
            };
        } catch (error) {
            logger.error('[SoloPeer] Decide Error:', error.message);
            return {
                success: false,
                error: error.message,
                metadata: { provider: 'solo-peer', model: downstreamModel },
            };
        }
    }

    async focus({ text, memory, workflow, currentParams, missingFields, model }) {
        const downstreamModel = this.resolveDownstreamModel(model);
        const res = await this.peerRelay.call('agent.focus', {
            workflow_id: workflow?.id || workflow?.name || 'workflow',
            workflow_name: workflow?.name,
            workflow_desc: workflow?.desc,
            synonyms: workflow?.synonyms,
            required_inputs: workflow?.required_inputs,
            user_input: text,
            memory,
            current_params: currentParams,
            missing_fields: missingFields,
            model: downstreamModel,
        }, { propagateHop: true });
        return this._decorateMetadata(res, downstreamModel, 'agent.focus');
    }
}

module.exports = SoloPeerProvider;
module.exports.stripSoloPeerPrefix = stripSoloPeerPrefix;
