# Bug 反馈：GeminiProvider 未读取 `GEMINI_BASE_URL` 导致 `agent.image.parse` 等接口绕过中继超时

> **投递日期**：2026-12-20  
> **来源**：`catalog`（`catalog-mini` 生产排障实证）  
> **涉及版本**：`api/publish/solo.v1.4.1.js`（`GeminiProvider`）

## 现象

在 `catalog-mini` 已配置 `GEMINI_BASE_URL='http://100.111.11.17:18443'`（Tailscale 私有中继，实测 `curl` 1.4s 可达）的情况下，`agent.image.parse`（`model: "gemini-2.5-pro"`）连续 5 天（2026-12-15 ~ 2026-12-20）全部失败：

```text
[agent] Network error in agent.image.parse: [GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent: fetch failed
[agent] Error processing agent.image.parse: { code: -32007, message: 'Agent 网络错误，请稍后重试' }
```

## 根因定位

在 `api/publish/solo.v1.4.1.js` 中：
- `GeminiProvider.generateImage`（第 87873 行）正确读取了 `config.geminiBaseUrl || process.env.GEMINI_BASE_URL`；
- 但 `GeminiProvider` 内所有使用 `@google/generative-ai` SDK 的 **14 处** `this.genAI.getGenerativeModel(...)` 调用（含第 88221 行 `extractProductInfo`、第 88267 行 `parseImage`、第 88318/88359/88402/88429/88454/88544/88573/88615/88635/88670/88718/88887/88900 行）均未传入第二个参数 `{ baseUrl: config.geminiBaseUrl || process.env.GEMINI_BASE_URL }`，导致 SDK 硬编码直连 `https://generativelanguage.googleapis.com`，在中国大陆节点必然超时。

## 建议修复

在 `GeminiProvider` 内封装一个统一 helper（如 `_getModel(modelParams, requestOptions)`），当 `this.config.geminiBaseUrl || process.env.GEMINI_BASE_URL` 非空时自动注入 `baseUrl` 到 `requestOptions`，覆盖全部 14 处 `getGenerativeModel` 调用。

---

## 处理结论（2026-12-21 · 已于 `v1.4.4` 修复）

- **统一 `GEMINI_BASE_URL` 解析与校验（`api/core/agent/lib/geminiImageClient.js`）**：新增 `normalizeGeminiBaseUrl` 与 `resolveGeminiBaseUrl`（优先级：显式参数 > `config.geminiBaseUrl` > `process.env.GEMINI_BASE_URL`），自动裁剪末尾斜杠（避免 `@google/generative-ai` 拼出 `//v1beta`），规范化输出 `${parsed.origin}${cleanPath}`，并拒绝非 `http:`/`https:` 协议、控制字符、`?`/`#`/`\` 与嵌入凭据且错误信息零回显；`callGeminiGenerateContent` 同步改为按 `resolveGeminiBaseUrl` 解析且用 `parsedTarget.protocol === 'https:'` 判定出站 CONNECT 代理。
- **全量覆盖 `GeminiProvider` 全部 15 处调用（`api/core/agent/providers/gemini.js`）**：新增 `_getModel(modelParams, requestOptions)` 与 `_sanitizeError(error)`，替换全部 15 处 `getGenerativeModel` 调用（含清除 `suggestCategoryAttrs` 内重复 `new GoogleGenerativeAI` 实例化、保留 `getEmbedding` 的 `{ apiVersion: 'v1beta' }` 选项）；`getEmbedding` 同步收敛走 `_resolveModel`（`stripGeminiPrefix` + 模型名白名单，封堵 `gemini/` 前缀 404 与路径穿越/query 注入）；上游 SDK 报错对自定义 `GEMINI_BASE_URL` 统一脱敏为 `[GEMINI_BASE_URL]`。
- **配置与文档补齐（`api/core/agent/config.js`、`api/core/agent/.env.example`）**：显式导出 `geminiBaseUrl: process.env.GEMINI_BASE_URL || ''` 并补充环境变量示例。
- **回归与 `run-2` 闭环**：新增纯内存套件 `api/core/agent/tests/gemini-base-url.test.js`（纳入 `api/jest.ci.config.js`），覆盖全部 15 条入口、真实 SDK `fetch` URL、末尾斜杠与非法 URL 拦截、模型名穿越防护、错误脱敏与源码护栏（断言仅 1 处 `.getGenerativeModel(` 和 1 处 `new GoogleGenerativeAI(`）。
