# `core/agent`：`agent.image.{ps,generate}` 生产级电商生图契约缺口与 `AI_PROVIDER=ollama` 混合路由前缀 Bug

- **来源**：`catalog`（`api/apps/connector/workers/gen-hero-image.py`、`scene-generate.js`、`api/apps/content/logic/heroimage.js` —— Amazon US 2K 9 图流水线 & 拼多多 10 图视觉生成）
- **日期**：2026-12-01
- **状态**：已完成闭环（2026-12-01，含 SOLO `run-2` 对抗性安全深审 `F-01`～`F-12` 先红后绿全绿回归）
- **涉及代码**：
  - `api/core/agent/providers/index.js`（L45-L76 `resolveProviderType`）
  - `api/core/agent/providers/gemini.js`（L20-L85, L621-L700 `psImage`, L758-L791 `generateImage`）
  - `api/core/agent/logic/index.js`（L75-L100）
  - `api/core/agent/handlers/introspection.js`（L131-L175）
  - `api/core/agent/lib/tokenLogger.js`

---

## 背景

在 `catalog`（部署于 `catalog-mini` Apple Silicon 节点）中，本地多模态质检（`cutout-qa.js`、`output-image-qa.js`）与履约异常诊断（`erpsync.js`、`enrichment.js`）已全部收敛至 SOLO 原生 `core/agent`（`agent.image.parse`、`agent.text.parse`、`agent.decide`，默认走本地零成本 `ollama/qwen3.5:9b`）。

但在**云端商业主图/场景辅图生成与高清白底重拍**（Gemini Image 3：`gemini-3.1-flash-image-preview` / `gemini-3-pro-image-preview` / `gemini-2.5-flash-image`）这一环，`catalog` 仍保留了一个历史遗留 Python 子进程（`api/apps/connector/workers/gen-hero-image.py`）直接读取 `.env` 的 `GEMINI_API_KEY` 发 HTTP 调 Google `v1beta` 接口，未能切回 SOLO 原生 `agent.image.ps` / `agent.image.generate`。

逐行核对 `solo/api/core/agent/` 源码后，确认阻碍业务仓切回 SOLO 原生接口的共有 **5 个具体卡点**（含 1 个混合拓扑路由 Bug 与 4 个契约/实现缺口）。

---

## 问题 1（Bug）：`AI_PROVIDER=ollama` 混合主从拓扑下，`gemini/...` 命名空间前缀未剥离导致 404

在 `catalog-mini` 等边缘节点上，全局 `.env` 配置为 `AI_PROVIDER='ollama'`（保证日常高频 OCR/质检/判责默认走本地免费模型），仅在重绘场景主图时按需指定云端 Gemini 模型：

1. **传裸模型名被 `ollama` 截胡**：
   在 `api/core/agent/providers/index.js` L57-L60：
   ```js
   if (defaultType === 'ollama' || defaultType === 'solo-peer') {
       return defaultType;
   }
   ```
   该判断位于 L69 `if (rawModel.includes('gemini')) return 'gemini'` **之前**。因此当 `AI_PROVIDER='ollama'` 时，调用方传 `{ model: 'gemini-2.5-flash-image' }` 会被直接路由给 `OllamaProvider`（而 `OllamaProvider` 未实现 `psImage` / `generateImage`）。
2. **传 `gemini/<model>` 前缀又未在 `GeminiProvider` 内剥离**：
   若调用方按 L27 注释改传 `{ model: 'gemini/gemini-2.5-flash-image' }`，`ProviderFactory.resolveProviderType` 能正确返回 `'gemini'`，但 `logic/index.js` 与 `GeminiProvider`（L623 `const targetModel = model || 'gemini-2.5-flash-image'`、L760 同理）**未剥离 `gemini/`（或 `gemini:`）前缀**，直接把 `'gemini/gemini-2.5-flash-image'` 传给 `this.genAI.getGenerativeModel({ model: targetModel })`，导致请求 Google API 时拼出非法模型路径报错（`OpenAIProvider` / `QwenProvider` 同理需核查前缀剥离）。

---

## 问题 2：`agent.image.ps` 硬编码 `800×800` + `rgb(245,245,245)` 浅灰底 `sharp` 后处理，破坏实景图与纯白底合规性

在 `api/core/agent/providers/gemini.js` L654-L678，`psImage` 拿到 Gemini 返回的图片后，无条件执行了一段写死的 `sharp` 后处理：

```js
const trimmed = await sharp(buf).trim({ threshold: 15 }).toBuffer();
const { width, height } = await sharp(trimmed).metadata();
const pad = Math.round(Math.max(width, height) * 0.08);
const bg = { r: 245, g: 245, b: 245 };
const finalBuf = await sharp(trimmed)
    .extend({ top: pad, bottom: pad, left: pad, right: pad, background: bg })
    .resize(800, 800, { fit: 'contain', background: bg })
    .sharpen({ sigma: 0.8, m1: 1.5, m2: 2.0 })
    .jpeg({ quality: 88 })
    .toBuffer();
```

这在真实电商视觉生产中会触发两个致命问题：
1. **实景辅图被误裁切并锁死 `800×800`**：图生图（参考商品净底图生成厨房/卫浴/木工台三维实景辅图，或 `4:5` / `3:4` / `16:9` 海报底图）并不是抠白底任务，跑 `trim({ threshold: 15 })` + `extend(rgb(245,245,245))` + `resize(800, 800)` 会直接把 2K 实景图裁坏、贴上灰边并压低分辨率。
2. **纯白主图违反平台机审红线**：Amazon US `#1` 主图与拼多多 `#9` 活动白底图均强制要求纯白背景 **`#FFFFFF` (`rgb(255,255,255)`)**，且 Amazon US 要求边长 **`>= 1600px`（2K）** 以开启悬停放大镜；填充 `rgb(245,245,245)` + 压到 `800×800` 会直接被机审判定为“灰底/低分辨率违规”。

此外，`logic/index.js` L77-L81 在配置了 `removeBgApiKey` 且未显式传 `model` 时，会将 `agent.image.ps` 静默劫持到 `RemoveBgProvider`（忽略 `prompt` 场景重绘指令）。

---

## 问题 3：缺少 Gemini Image 3 核心画幅/分辨率参数（`aspectRatio` / `imageSize`）与预览模型容错

对比 `catalog` 生产在用的 Gemini Image 3 调用能力，`agent.image.ps` 与 `agent.image.generate`（`introspection.js` L131-L175）目前缺少：
1. **画幅与分辨率配置（`imageConfig`）**：
   - `aspectRatio`：`'1:1' | '4:5' | '3:4' | '2:3' | '9:16' | '5:4' | '4:3' | '3:2' | '16:9'`（如天猫/抖音竖版主图、Amazon A+ 横幅 `16:9` / `3:2`）；
   - `imageSize`：`'1K' | '2K' | '4K'`（2K 影棚超清出图）；
   - `responseModalities: ['IMAGE']` 纯图像模态控制（当前写死 `['TEXT', 'IMAGE']`，偶发只回文本不回图）。
2. **预览模型别名映射与 `imageSize` 400 自动降级重试**：
   - Google 图像模型常用短名（如 `gemini-3.1-flash-image`、`gemini-3-pro-image`）对应 REST `v1beta` 真实模型 ID 带 `-preview` 后缀，且部分轻量模型对 `imageConfig.imageSize` 返回 HTTP `400` 时需自动剥离 `imageSize` 重试一次。
3. **参考图输入限制**：
   - `psImage`（L633）将输入写死为单张 `mimeType: 'image/jpeg'`（实际业务常传入透明 PNG 或净底 PNG，甚至多张参考图 `images[]` 进行部件与比例锁定）。
4. **出站代理兼容**：
   - 国内边缘节点（如 `catalog-mini`）访问 `generativelanguage.googleapis.com` 依赖 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量，需确保 `core/agent` 内置调用链路（`undici` / `EnvHttpProxyAgent` 或原生 REST 客户端）统一透传代理配置，无需子进程各自探测端口。

---

## 问题 4：2K 原图 Base64 经 Router JSON-RPC 往返易撞包体上限

单张 2K PNG 原图通常在 **2.5MB ~ 4.8MB**（Base64 编码后 **3.4MB ~ 6.4MB**），若一次请求输入净底 PNG Base64 或生成多张候选图（`n: 2~4`）返回 Base64，极易顶穿 Router JSON-RPC 请求/响应体上限（以及 `storage.asset.upload` 的 `5,242,880` Base64 字符上限）。

若 `agent.image.{ps,generate}` 能支持可选的 **SOLO Storage 资产直通模式**（例如输入支持 `assetId` / 本地 CAS URL，输出支持 `storeAsset: true` 直接写入 Solo OSS + `storage.asset` 并返回 `{ assetId, url, width, height, size, mimeType }`），就能彻底省掉跨进程数兆 Base64 序列化开销。

---

## 问题 5：跨 Provider 返回结构分裂 + 按张计费未接入统一成本账本

1. **返回契约分裂**（`introspection.js` L20, L128-L137 注释已标记）：
   - `qwen` 返回 `{ success, url, metadata }`，而 `gemini` 返回 `{ success, image, mimeType, metadata }`，调用方必须绑定底层 Provider 分支解析。
2. **图像按张计费与 `fulfillmentId` 归因缺失**：
   - `psImage` / `generateImage` 调 `tokenLogger.log` 时仅记录了 `inputTokens` / `outputTokens` 与 `hasImageOutput: true`，未记录生成张数 `images` 及按张折算成本（如 `gemini-2.5-flash-image` / `gemini-3.1-flash-image-preview` 单张计费），也未透传可选 `fulfillmentId` / `profileId`（与 `agent.stats.fulfillment` 分层账本对齐）。

---

## 建议方案（100% 向后兼容现有调用方）

### 1. 修复 `ProviderFactory` 命名空间剥离（`providers/index.js` + `logic/index.js`）
- 新增统一工具函数 `parseModelSpec(config, rawModel)` → `{ providerType, modelName }`：
  - 当传 `'gemini/gemini-3.1-flash-image-preview'` 时，`providerType = 'gemini'`，传给 Provider 内部的 `modelName` 自动剥离前缀为 `'gemini-3.1-flash-image-preview'`；
  - 当 `AI_PROVIDER='ollama'` 但调用的能力（如 `image.generate` / `image.ps`）在 `OllamaProvider` 上不支持且 `rawModel` 明确匹配 `gemini-*` / `qwen-*` 时，或通过 `agent.model.set({ capability: 'image.ps', model: 'gemini/gemini-3.1-flash-image-preview' })` 配置能力级覆盖时，精准路由到目标云端 Provider。

### 2. 升级 `agent.image.ps`（或新增语义更清晰的 `agent.image.edit`）与 `agent.image.generate` 契约

保留现有参数默认兼容，补充可选生产参数：

```json
{
  "prompt": "...",
  "image": "<base64 或可选>",
  "mimeType": "image/png",
  "images": [{ "data": "<base64>", "mimeType": "image/png" }],
  "sourceAssetId": "可选：直接从 storage 读取源图免传 Base64",
  "model": "gemini/gemini-3.1-flash-image-preview",
  "aspectRatio": "1:1",
  "imageSize": "2K",
  "n": 1,
  "postProcess": "none",
  "storeAsset": true,
  "fulfillmentId": "可选：自动归入 agent.stats.fulfillment 账本"
}
```

- **`postProcess`**：
  - 新调用传 `'none'`（推荐未来设为默认，或对 `agent.image.edit` 默认 `'none'`）：**严禁跑 `sharp` 灰底缩放**，100% 原样返回模型生成的原尺寸像素；
  - 旧调用若依赖 800×800 行为，保留 `'pad_800'` 显式档位（且支持指定 `background: '#FFFFFF'`）。
- **统一返回契约**：
  - 当 `storeAsset: true` 时，由 `agent` 服务经内部 Solo OSS / `storage.asset` 落盘，统一返回 `items: [{ assetId, url, mimeType, width, height, size }]`（无论底层是 Gemini 还是 Qwen/万相，上层消费同一结构）；
  - 未开启 `storeAsset` 时，同时保留向后兼容字段并统一提供 `mimeType`。
- **统一生图计量**：
  - 生成成功后自动将 `images: n`、模型单价与可选 `fulfillmentId` 写入 `tokenLogger` / `agent.stats` 分层账本。

---

## `catalog` 侧后续收敛计划

待 SOLO 上游 `core/agent` 处理上述契约后，`catalog` 将一次性完成清理：
1. **彻底移除 `gen-hero-image.py` 中的 `gemini()`、`dashscope_bg()`、`.env` 密钥读取与自建 HTTP 代理探测**；
2. Python / Swift Worker 退化为纯本地零成本确定性像素算子（`BiRefNet` / `Apple Vision` 抠图、`Real-ESRGAN` 超分、`Pillow` `#FFFFFF` 纯白底合成与像素硬检）；
3. `connector` 的 `scene-generate.js` / `image-auto.js` 统一通过 `relay.call('agent.image.ps', { storeAsset: true, postProcess: 'none', imageSize: '2K', ... })` 调取云端生图并自动归入 SOLO `agent.stats.*` 台账。

---

## SOLO 上游处理结论与落地清单（2026-12-01）

经核查，反馈所述的 **5 项卡点 100% 属实**，现已全部按 SOLO 原生架构完成落地并通过强制 `run-2` 对抗性安全深审：

1. **混合主从模型路由与前缀剥离（`api/core/agent/providers/index.js`、`logic/model_config.js`、`providers/{gemini,qwen,solo-peer}.js`）**：
   - 新增 `modelConfig.resolveSpec(capability, paramsModel)` 区分「硬编码兜底」与「显式覆盖（调用方 `params.model` 或 `agent.model.set`）」；
   - 新增 `ProviderFactory.parseModelSpec`：统一剥离 `gemini/`、`qwen/`、`openai/`、`ollama/`、`bitexing/`、`mock/` 前缀；`AI_PROVIDER=ollama` 时保留日常文本/VL 零成本本地路由，同时对显式云端模型及 `ollama` 不支持的生图/修图能力自动路由至已配置密钥的云端 Provider；`AI_PROVIDER=solo-peer` 无本机云端密钥时原样保留 `gemini/...` 前缀转发至对端节点。
2. **无损像素默认策略与新增语义方法 `agent.image.edit`（`api/core/agent/lib/geminiImageClient.js`、`logic/index.js`、`handlers/introspection.js`）**：
   - 移除强制 `800×800` + `rgb(245,245,245)` 灰边缩放，默认 `postProcess: 'none'` 100% 原分辨率无损透出模型原始像素；保留显式 `'pad_800'`（默认 `800px`）与 `'white_square'`（默认 `1600px`），默认填充色统一升级为纯净 `#FFFFFF`；
   - 新增 `agent.image.edit` 语义入口（永不被 `REMOVE_BG_API_KEY` 劫持），且 `agent.image.ps` 仅在无 `prompt`/模型/画幅/存储参数时才回退 `RemoveBgProvider`。
3. **Gemini Image 3 完整契约、万相文生图与零依赖 HTTP `CONNECT` 代理隧道（`api/core/agent/lib/geminiImageClient.js`、`providers/qwen/generation.js`）**：
   - 原生支持 `imageConfig`（`aspectRatio` 含 `'21:9'` 共 10 档、`imageSize`: `'1K'|'2K'|'4K'`）、`responseModalities: ['IMAGE']`、多参考图 `images[]`（保留 PNG Alpha / WebP / JPEG 真实 MIME，不再写死 `image/jpeg`）、候选张数 `n`（`1..4`）；
   - 内置短模型名展开（`gemini-3.1-flash-image` → `gemini-3.1-flash-image-preview` 等）、HTTP `400` 粘性剥离 `imageSize` 重试、HTTP `404` 自动降级 `gemini-2.5-flash-image`、HTTP `429`/`502`~`504` 快速熔断转 `RETRY_LATER (-32007)`；
   - 基于 Node 原生 `http` + `tls` 实现零外部依赖的 `GEMINI_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY`（兼容 `NO_PROXY`）隧道连接；同时补齐 `QwenProvider.generateImage`（万相异步文生图）。
4. **`storage.asset` 零 Base64 直通桥接与跨租户归属（`api/core/agent/lib/imageAssetBridge.js`、`api/apps/storage/logic/asset.js`、`deploy/bot-permits.js`）**：
   - 为 `system.agent` 配置最小权限 `storage.asset.{get,resolve,upload,presign,commit}` 及 `agent.token.{set,status,clear}`；
   - 输入侧 `sourceAssetId` / `images[].assetId` 在 `core/agent` 内走 `canCallerReadAsset`（`$owner` 空集与匿名会话严格 fail-closed）与套接字级 IP 锁定的 `outboundRequest` 拉取原图；
   - 输出侧 `storeAsset: true` 走 `storage.asset.presign` + HTTP `PUT` + `storage.asset.commit`（直通上限 128MB），并通过仅限 `admin` / `system.*` Bot 可用的 `onBehalfOf` 将生成资产所有权归还真实调用方 `uid`，跨 Gemini / Qwen 统一返回 `{ assetId, url, sha256, mimeType, width, height, size, items }`。
5. **按张计费与 `fulfillmentId` 分层账本对齐（`api/core/agent/lib/tokenLogger.js`）**：
   - 补齐 `gemini-3.1-flash-image`、`gemini-3-pro-image`、`gemini-3.1-flash-lite-image`、`wanx2.1-*` / `wan2.6-*` 单张计费表，按实际落地产出张数 `images * imageOut + tokenCost` 计入 `AGENT:TOKEN:DAILY` / `AGENT:TOKEN:FULFILLMENT:<id>` / `AGENT:TOKEN:PROFILE`（按实际生效的 `effectiveModel` 结算）。
6. **`run-2` 对抗性安全深审闭环**：
   - 检出并先红后绿修复 `F-01`（`storeAsset` 归属权 `onBehalfOf` 对齐防私有资产锁死）、`F-02`（`$owner: { values: [] }` 与 `guest` fail-closed）、`F-03`（外部资产 DNS Rebinding 套接字锁定拦截）、`F-04`（`SoloPeerProvider` 跨箱 `Buffer` 转 Data URI 与无本地 Key 原样透传）、`F-05`～`F-12`（JSON-RPC 整数错误码、代理连接超时双向销毁、幂等锁回滚、`sharp` 像素炸弹防护等），沉淀纯内存回归套件 `api/tests/unit/agent-image-generation-hybrid.test.js` 并纳入 `api/jest.ci.config.js`。
