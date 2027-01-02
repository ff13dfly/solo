# AI 模型路由与分发策略 (MODEL_STRATEGY)

本文档说明 `agent` 服务（`logic/model_config.js` 与 `providers/index.js`）的模型解析优先级、6 类 Provider 拓扑以及 **19 个声明式 Capability 键**的真实内置默认值（`HARDCODED_DEFAULTS`）。

## 1. 三级解析优先级与 `<provider>/<model>` 语法

1. **请求级显式指定 (`params.model`)**：最高优先级。支持裸模型名（如 `gemini-2.5-flash`、`qwen3-vl-plus`、`wan2.6-t2i`）或显式前缀 `<provider>/<model>`（如 `ollama/qwen3.5:9b`、`gemini/gemini-3.1-flash-image`、`solo-peer/ollama/qwen3.5:9b`）。
2. **运行时覆盖 (`SYSTEM:CONFIG:AI_MODELS`)**：通过管理员 RPC `agent.model.set({ capability, model })` / `agent.model.reset({ capability })` 写入并立即刷新进程缓存（禁止写入未在 `HARDCODED_DEFAULTS` 中声明的野键）。
3. **代码内置兜底 (`HARDCODED_DEFAULTS`)**：未配置覆盖时的默认映射（见下表）。当 `AI_PROVIDER=ollama` 作为本地默认主脑时，未显式覆盖且本地支持的能力（如 `chat` / `decide` / `text.*` / `image.parse` / `image.classify` / `label.scan`）优先走本地 Ollama，生图/修图（`image.{generate,edit,ps,process}`）自动回退至已配置的云端生图 Provider。

> [!WARNING]
> Google 已从 `v1beta` 下线 `gemini-1.5-flash`，SOLO 代码库已全面迁移至 `gemini-2.5-flash` / `gemini-2.5-flash-lite` / `gemini-2.5-flash-image`（或显式调用 `gemini-3.1-flash-image`），切勿在 `agent.model.set` 中配置已下线的 `1.5` 模型名。

---

## 2. 声明式 Capability 映射表（与 `HARDCODED_DEFAULTS` 严格一致）

可通过 `agent.model.list {}` 实时查看各键的 `{ capability, effective, default, override }`：

| Capability Key (`agent.model.*`) | 对应 RPC / 内部消费方 | 代码内置默认值 (`default`) | 常用覆盖 / 备选模型 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `agent.chat` | `agent.chat` | `gemini-2.5-flash` | `qwen-plus` / `ollama/qwen3.5:9b` | 通用对话（`messages` 多轮结构目前在 `gemini` / `ollama` 原生生效） |
| `agent.decide` | `agent.decide`（`nexus` 哨兵） | `gemini-2.5-flash-lite` | `ollama/qwen3.5:9b` / `qwen-turbo` | 闭合选项（`choices`）高性价比结构化决策，低置信度自动 `escalate: true` |
| `agent.purpose` | `agent.purpose` | `gemini-2.5-flash` | `qwen-plus` | 自然语言意图与两阶段服务/工作流匹配 |
| `agent.focus` | `agent.focus` | `gemini-2.5-flash` | `qwen-plus` | 工作流缺参追问提取（注：生产使用建议覆盖为 `qwen-plus`） |
| `agent.case.generate` | `agent.case.generate` | `gemini-2.5-flash` | `qwen-plus` | 工作流测试用例生成（`QwenProvider` 完整实现） |
| `text.parse` | `agent.text.parse` | `gemini-2.5-flash` | `ollama/qwen3.5:9b` / `gpt-4o-mini` | 按 `schema` 提取结构化 JSON |
| `text.translate` | `agent.text.translate` | `gemini-2.5-flash` | `qwen-plus` / `ollama/qwen3.5:9b` | 带业务语境的多语种翻译 |
| `image.parse` | `agent.image.parse`（含 `mode: 'product'`） | `gemini-2.5-flash` | `qwen3-vl-plus` / `ollama/qwen3.5:9b` | 单图/多图 OCR、视觉问答与结构化 JSON 提取 |
| `image.classify` | `agent.image.classify` | `qwen3-vl-plus` | `gemini-2.5-flash` / `ollama/qwen3.5:9b` | 商品图像候选类目匹配 |
| `label.scan` | `agent.label.scan` | `qwen3-vl-plus` | `ollama/qwen3.5:9b` | 标签照提取 `sku` 与 `barcode` |
| `image.generate` | `agent.image.generate` | `null`（走 Provider 默认，如 `gemini-2.5-flash-image`） | `gemini/gemini-3.1-flash-image` / `qwen/wan2.6-t2i` | 文生图与多参考图融合，支持 `storeAsset: true` 直落 `storage.asset` |
| `image.edit` | `agent.image.edit` | `null`（走 Provider 默认） | `gemini/gemini-3.1-flash-image` / `qwen/wan2.6-image` | 多参考图修图/换景（不受 `REMOVE_BG_API_KEY` 劫持，默认无损 `postProcess: "none"`） |
| `image.ps` | `agent.image.ps` | `null`（走 Provider 默认或 `removebg`） | `gemini/gemini-3.1-flash-image` | 图像编辑与抠图合成 |
| `image.process` | `agent.image.process` | `qwen-bg-gen` | - | DashScope 商品背景生成（仅 `QwenProvider` 实现） |
| `audio.transcribe` | `agent.audio.transcribe` | `gemini-2.5-flash` | `qwen-audio-turbo` | 语音 Base64 转写文本 |
| `embedding` | 内部向量化路由 | `gemini-embedding-2` | `multimodal-embedding-v1` | 语义向量计算 |
| `agent.tensor.embedding` | 多模态向量兼容键 | `gemini-embedding-2` | `multimodal-embedding-v1` | 语义/多模态向量兼容键 |
| `agent.product.inquiry` | 商品问询增强键 | `gemini-2.5-flash` | `qwen-plus` | 预留的业务问询模型槽位 |
| `agent.category.attr.suggest` | 类目属性建议键 | `gemini-2.5-flash` | `qwen-plus` | 预留的类目属性预测模型槽位 |

---

## 3. 已接入的 6 类 Provider 拓扑

- **`qwen`（阿里云 DashScope）**：`qwen-turbo`/`qwen-plus`、`qwen3-vl-plus`、`wan2.6-*` / 背景生成；视觉接口原生支持公网 HTTP(S) URL 与 Base64。
- **`gemini`（Google Gemini / Gemini Image 3）**：`gemini-2.5-flash*`、`gemini-3.1-flash-image`、`gemini-embedding-2`；支持 `GEMINI_BASE_URL` 反代及 `1K`/`2K`/`4K` 多比例无损生图（视觉入参需传 Base64 / Data URI 或 `sourceAssetId`）。
- **`ollama`（本地原生多模态节点）**：默认对接 `OLLAMA_BASE_URL` 上的 `qwen3.5:9b`（支持 `think` 推理开关与多图 Base64），零云端 Token 成本（计量入 `tier: "local"`）。
- **`solo-peer`（跨箱 SOLO Agent 委托）**：通过 `solo-peer/<model>` 把请求转发至具备 GPU / Apple Silicon 算力的兄弟 SOLO 节点（计量入 `tier: "peer"`）。
- **`openai` / `bitexing`**：OpenAI 兼容接口与聚合多模态二级通道。
