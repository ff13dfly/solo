# Agent AI 大模型中枢

服务名：`agent` | 端口：`8730`

---

## 服务定位

统一的 AI 能力路由层。接收来自各客户端与后端服务的能力请求，按 capability 分发到 Gemini / Qwen / OpenAI / Bitexing / Ollama（本地模型）/ SOLO Peer（跨箱代理）等 Provider，屏蔽底层差异并统一记录 Token / 图片 / 履约维度成本账本。

---

## 模型选择（ADR-006）

三级优先级：

```
params.model（请求级，支持 '<provider>/<model>' 显式路由）
  > SYSTEM:CONFIG:AI_MODELS（Redis 运行时覆盖，经 agent.model.{list,set,reset} 管理）
  > 代码内置默认值（logic/model_config.js HARDCODED_DEFAULTS）
```

运行时配置写入 Redis key `SYSTEM:CONFIG:AI_MODELS`（JSON，进程内 60 秒缓存，`agent.model.set/reset` 写入时立即刷新缓存），无需重启服务。

---

## 模型选择策略 (Selection Strategy)

为了平衡成本、精度和响应速度，`agent` 服务支持本地优先与多云混合分发策略。详细的 Capability 键映射与默认模型请参考：

👉 **[AI 模型路由与分发策略 (MODEL_STRATEGY.md)](./docs/MODEL_STRATEGY.md)**

---

## 主要 Capability 与任务配方

- 任务配方与跨 Provider 契约坑位：[GUIDE.md](./GUIDE.md)
- Redis 存储与完整 RPC 清单：[docs/data.md](./docs/data.md)
- 模型策略与 Capability 键表：[docs/MODEL_STRATEGY.md](./docs/MODEL_STRATEGY.md)

---

## 环境变量 (Environment)

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `8730` | 服务监听端口 |
| `REDIS_URL` | `redis://localhost:6699` | Redis 地址 |
| `ROUTER_URL` | `http://localhost:8600` | Router 地址 |
| `AI_PROVIDER` | `qwen` | 默认 Provider（`qwen` \| `gemini` \| `openai` \| `bitexing` \| `ollama` \| `solo-peer` \| `mock`） |
| `GEMINI_API_KEY` / `GEMINI_BASE_URL` | - | Google AI Studio / Gemini Image 3 密钥与可选反代地址 |
| `DASHSCOPE_API_KEY` / `QWEN_CHAT_MODEL` / `QWEN_VL_MODEL` | - | 阿里云百炼 DashScope（Qwen / 万相）密钥与默认模型覆盖 |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_JSON_MODE` | - | OpenAI 或兼容端点密钥与 JSON 模式开关 |
| `BITEXING_API_KEY` / `BITEXING_BASE_URL` | - | 二级多模态聚合通道配置 |
| `REMOVE_BG_API_KEY` | - | 可选 `remove.bg` 抠图通道（仅在 `agent.image.ps` 未指定显式模型/prompt 时生效） |
| `OLLAMA_BASE_URL` / `OLLAMA_MODEL` / `OLLAMA_KEEP_ALIVE` / `OLLAMA_THINK` | `http://127.0.0.1:11434` / `qwen3.5:9b` | 本地原生 Ollama 多模态节点配置 |
| `SOLO_AGENT_PEER_URL` / `SOLO_AGENT_PEER_API_KEY` / `SOLO_AGENT_PEER_MODEL` | - / `ollama/qwen3.5:9b` | 跨箱 `solo-peer/<model>` 远端 SOLO Agent 委托配置 |
| `BODY_LIMIT` | `50mb` | JSON 请求体大小上限（支持多图 Base64，大资产推荐用 `sourceAssetId` + `storeAsset: true` 零 Base64 直桥） |
