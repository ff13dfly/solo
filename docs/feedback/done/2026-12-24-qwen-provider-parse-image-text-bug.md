# Bug 反馈：`QwenProvider.parseImage` 丢弃调用方 `prompt`/多图与 Base64 前缀，且 `parseText` 忽略 `schema`

> **投递日期**：2026-12-24  
> **来源**：`catalog`（`catalog-mini` 生产 `enrich-sku-tags.js` 切换千问多模态 API 实测）  
> **涉及版本**：`api/publish/solo.v1.4.1.js`（`QwenProvider`：`providers/qwen/vision.js`、`providers/qwen/text.js`、`providers/qwen/constants.js`）

---

## 1. 依据分类

- **实测证据**：在 `catalog-mini`（`DASHSCOPE_API_KEY` 有效，查询 `https://dashscope.aliyuncs.com/compatible-mode/v1/models` 返回 HTTP 200 及 60 个可用模型，含 `qwen3-vl-plus`、`qwen3.8-max`、`qwen3.7-max`、`qwen3.6-plus`、`qwen3.5-plus`）经 SOLO Router `agent.image.parse` 调用 `model: "qwen/qwen-vl-max"` 的运行日志。
- **源码引用**：`api/publish/solo.v1.4.1.js` 中 `QwenProvider` 的 `parseImage`、`extractProductInfo` 与 `parseText` 实现。

---

## 2. 实测现象

1. 在 `catalog-mini` 上使用有效 `DASHSCOPE_API_KEY` 调用 `agent.image.parse`（传 `image` 裸 Base64、`images[]`、`prompt` 为结构化打标 JSON 提示词、`model: "qwen/qwen-vl-max"`）：
   - Router 返回 `{ success: false, error: '{"code":"InvalidParameter","message":"Model not exist."}' }`（`logs/catalog_daemon.log:2026-12-24T09:20:02.002Z`）；
   - 核查百炼 `/compatible-mode/v1/models` 发现旧名 `qwen-vl-max` 在当前账号已不存在，现役多模态主力为 `qwen3-vl-plus` / `qwen3.8-max` / `qwen3.7-max` / `qwen3.6-plus`。
2. 进一步对照 `QwenProvider` 源码确认，即便换成现役模型名，**`agent.image.parse` 与 `agent.text.parse` 仍无法承接任何自定义结构化提示词业务调用**。

---

## 3. 根因定位（`api/publish/solo.v1.4.1.js`）

### 3.1 `QwenProvider.parseImage`（第 105141–105157 行）三处契约缺失

```js
// api/publish/solo.v1.4.1.js:105141-105157
async parseImage({ image, scene, lang, model }) {
  const targetModel = model || MODEL_VL;
  const targetLang = lang || this.config.language || "zh";
  const prompt = PromptBuilder.buildVision(scene, targetLang);
  const response = await this._callApi(VL_API, {
    input: {
      messages: [{
        role: "user",
        content: [
          { image },
          { text: prompt }
        ]
      }]
    }
  }, targetModel);
```

1. **完全忽略 `params.prompt`**：签名未解构 `prompt`，无条件用 `PromptBuilder.buildVision(scene, targetLang)` 覆盖调用方提示词（对照 `OllamaProvider.parseImage` 第 85405 行：`const effectivePrompt = prompt || ...`）。
2. **不支持 `params.images[]` 多图输入**：仅发送单张 `{ image }`，调用方传入的附加多角度参考图被静默丢弃（对照 `OllamaProvider.parseImage` 第 85399–85404 行支持 `image` + `images[]`）。
3. **裸 Base64 未补齐 Data URL 前缀**：直接把裸 Base64 放入 `{ image }`，未检测补齐 `data:image/jpeg;base64,`（同文件 `extractProductInfo` 第 105088 行却正确拼接了 `data:image/jpeg;base64,${img.data}`）。

### 3.2 `QwenProvider.parseText`（第 104960–104972 行）忽略 `schema`

```js
// api/publish/solo.v1.4.1.js:104960-104972
async parseText({ text, schema, model }) {
  const response = await this._callApi(TEXT_API, {
    input: {
      messages: [
        { role: "system", content: "You are a helpful assistant that outputs JSON." },
        { role: "user", content: text }
      ]
    },
    parameters: { result_format: "message" }
  }, targetModel);
```

- 与 `OllamaProvider.parseText`（第 85347–85356 行把 `JSON.stringify(schema)` 拼入提示词）不同，`QwenProvider.parseText` 仅在解析响应时判断 `if (schema) data = JSON.parse(content)`，从未把 `schema` 传给模型，导致依赖 `schema` 传递结构化指令或超长载荷的调用方（如 `catalog/api/shared/local-agent-rpc.js`）直接丢失全部约束。

---

## 4. 建议修复（按价值排序）

1. **P0 — 对齐 `QwenProvider.parseImage` 与 `OllamaProvider` / `GeminiProvider` 契约**：
   - 解构 `{ image, images, prompt, scene, lang, model }`，`effectivePrompt = prompt || PromptBuilder.buildVision(scene, targetLang)`；
   - 统一合并 `image` 与 `images[]`，对不以 `http://` / `https://` / `data:` 开头的 Base64 字符串自动补齐 `data:image/jpeg;base64,`；
   - 保持对百炼现役模型（如 `qwen3-vl-plus`、`qwen3.8-max`、`qwen3.6-plus`）的兼容（注意 `qwen3.5+` 原生多模态系列在 DashScope OpenAI-compatible 端点 `/compatible-mode/v1/chat/completions` 上同时支持纯文本与多图 `image_url`，且原生支持 `response_format: { type: "json_object" }`）。
2. **P1 — 对齐 `QwenProvider.parseText` 的 `schema` 注入**：
   - 当 `schema` 非空时，将 `JSON.stringify(schema)` 与 JSON 输出指令注入 `messages`（与 `OllamaProvider.parseText` 保持同构）。
3. **P2 — 更新默认模型与定价表**：
   - `providers/qwen/constants.js` 与计费表补充 `qwen3-vl-plus`、`qwen3.6-plus`、`qwen3.7-max`、`qwen3.8-max` 等现役型号，避免默认/文档指向已下线的旧模型名。

---

## 5. 处理结论（已合入 `v1.4.6`）

- **全量核实并按统一兼容端点 + 去型号硬编码方案收口**：
  - `api/core/agent/providers/qwen/index.js` 新增 `_callCompatApi` 接入百炼统一 OpenAI 兼容端点 `/compatible-mode/v1/chat/completions`（支持 Buffer 分片 UTF-8 安全拼接、16MB 响应上限、断流防挂死、429/5xx 可重试标注、错误脱敏）；支持 `QWEN_CHAT_MODEL` / `QWEN_VL_MODEL` / `QWEN_TIMEOUT_MS` 环境变量覆盖默认兜底模型。
  - `api/core/agent/providers/qwen/vision.js`：`parseImage` 补齐 `prompt`、`images[]`、`schema`、`mimeType`、`think` 与自动 Data URI / MIME 魔数识别并兼容返回 `{ success, text, data?, metadata }`；`scanLabel` / `classifyImage` / `extractProductInfo` 同步切至 `_callCompatApi` 与统一图片规范化，消除 `QWEN_VL_MODEL` 切新模型时的端点割裂及 `...result` 注入风险。
  - `api/core/agent/providers/qwen/text.js`：`parseText` 切至 `_callCompatApi`，在传入 `schema` 时注入 JSON Schema 约束并使用线性无 ReDoS 的 `extractJsonObject` 清洗 `<think>` 与代码围栏。
  - 跨 provider 对齐：`GeminiProvider.parseImage`、`OpenAIProvider.parseImage`、`OllamaProvider.parseImage` 同步对齐 `images[]` 多图合并与 `schema` 注入；`introspection.js` 补全 `agent.image.parse` / `agent.text.parse` / `agent.image.classify` / `agent.label.scan` 参数声明；`constants.js` / `model_config.js` 默认 VL 升至 `qwen3-vl-plus`；`tokenLogger.js` 补齐 `qwen3*` 现役单价。
  - 已完成 `run-2` 对抗性安全审计（清零 13 项 P1/P2）并新增回归套件 `api/core/agent/tests/qwen-multimodal-and-parse.test.js` 纳入 CI 白名单。
