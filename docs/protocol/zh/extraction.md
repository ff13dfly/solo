# AI 辅助产品信息提取协议 (Extraction Protocol)

> [!NOTE]
> 本协议的提取能力已实现（覆盖 `gemini` / `qwen` / `openai` / `bitexing` / `ollama` / `solo-peer`）：图像提取调用 `agent.image.parse`（通用视觉解析或 `mode: 'product'` 商品结构化提取），纯文本 / 蒸馏 DOM 结构化提取调用 `agent.text.parse({ text, schema?, model?, think? })`。

## 1. 目标概述
本协议定义了利用 AI 的视觉识别（Vision）和多语言处理能力，通过产品实拍照片自动提取、翻译并更新产品信息的标准化流程。

### 核心设计原则
- **无状态 AI 调用**：前端传递预处理后的 Base64 / Data URI 图像（`qwen`/`openai`/`bitexing` 亦支持公网 HTTP(S) URL），`agent` 仅负责实时解析，不存储中间状态。
- **前端暂存 (Staging)**：识别结果缓存在前端预览区，由用户人工确认。
- **类目驱动 (Category-Driven)**：提取规则（`schema`）由类目元数据或业务方动态下发。
- **多图角色标注**：通过 `images: [{ image, mimeType?, role? }]` 与 `prompt` 传递多视角语义角色（注：`agent.image.parse` 无顶层 `meta` 参数）。

---

## 2. 交互流程

### 第一阶段：规则下发 (Discovery)
- **Schema 获取**：前端从所属分类或业务配置获取目标 JSON `schema` 字段定义。
- **多图准备**：前端根据业务场景准备多张图片视角（如正面、铭牌、标签等）。

### 第二阶段：采集与压缩 (Ingestion)
- **客户端预压缩**：利用 Canvas 将长边限制在 1200px 左右，转换为 JPEG/WebP（单图 ≤ 10MB，多图合计 ≤ 24MB）。
- **角色标记**：在 `images[]` 元素上附加可选 `role` / `mimeType`，并在 `prompt` 中补充业务提示。

### 第三阶段：AI 语义解析 (Analysis)
- **接口调用**：调用 `agent.image.parse({ image?, images?, prompt?, schema?, mode?, lang?, model?, think? })`（产品分组结构化提取传 `mode: 'product'` 与 `images[]`）。
- **返回契约**：统一返回 `{ success, text?, data?, metadata }`；当传入 `schema` 时，`data` 为解析后的结构化 JSON 对象（若需字段级 `confidence` 或 `bounding_box`，在 `schema` / `prompt` 中显式声明即可）。

### 第四阶段：本地化校验 (Localization & Verification)
- **事实溯源**：区分内容是“原生提取 (Extracted)”还是“AI 翻译 (Translated)”。
- **标记机制**：纯 AI 翻译内容默认附加 `pending_verify` 状态，需人工二次核对。
- **去重合并**：多图冗余信息由 AI 在语义层完成去重。

### 第五阶段：确认与提交 (Commit)
- **本地持久化**：中间结果暂存在 LocalStorage/IndexedDB 以支持 Session 恢复。
- **正式更新**：用户确认后，同步数据至商品库并清理本地暂存。

---

## 3. 技术优势
1. **高性能**：前端预压缩将响应耗时控制在 5s 以内。
2. **高灵活性**：松耦合的 `meta` 接口支持适配任意业务场景。
3. **数据可审计**：通过置信度与溯源标记确保自动化录入的质量可控。

---

## 4. 相关实现与配方
- **网页 DOM 结构化提取**：使用浏览器插件 + Fulfillment 状态机驱动 AI 提取的完整端到端配方，请参见 [浏览器插件 + Fulfillment + AI DOM 提取操作手册](../../runbook/browser-extension-ai-extraction.md)。
