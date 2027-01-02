# Agent Service Data & API

> Typed parameter and return contracts live in [`../handlers/introspection.js`](../handlers/introspection.js) (enforced in CI by `deploy/check-doc-drift.js` and `tests/returns-contract.test.js`). Provider divergence and zero-Base64 `storage.asset` bridge patterns are documented in [`../GUIDE.md`](../GUIDE.md).

`agent` manages no shared business entities (`entities` returns `{}`), but maintains runtime model routing state, a relay bot token for `storage.asset` hydration/persistence, and a unified multi-tier AI usage ledger in Redis.

## Redis Keys

| Key Pattern | Type | Lifecycle | Purpose |
| :--- | :--- | :--- | :--- |
| `SYSTEM:CONFIG:AI_MODELS` | `String (JSON)` | Persistent (60s in-process cache; busted immediately on `agent.model.set/reset`) | Per-capability model override map `{ [capability]: model \| null }`. |
| `RELAY:TOKEN:agent` | `String (JSON)` | Managed by `library/relay.js` & `agent.token.*` | Bot session token (`system.agent`) used by `lib/imageAssetBridge.js` to read `sourceAssetId` and persist `storeAsset: true` outputs to `storage.asset.*`. |
| `AGENT:TOKEN:DAILY:<YYYY-MM-DD>` / `HOURLY:<YYYY-MM-DD>:<HH>` | `Hash` | Retention-bounded telemetry | Aggregated token, image, call, and `costUsd` counters broken down by provider, model, and tier (`local` / `cloud` / `peer` / `rpa`). |
| `AGENT:TOKEN:RECENT` | `List` | Bounded ring buffer | Most recent AI invocation records (`agent.stats.token` returns the latest 10). |
| `AGENT:TOKEN:BUCKET:<ts>` | `Hash` | Time-bucketed series | Fine-grained buckets queried by `agent.stats.range({ start, end, step })`. |
| `AGENT:TOKEN:FL:<fulfillmentId>` / `AGENT:TOKEN:PROFILE:<profileId>:<YYYY-MM-DD>` | `Hash` | Retention-bounded ledger | Per-fulfillment-instance and per-profile layered usage ledger queried by `agent.stats.fulfillment`. |
| `AGENT:TOKEN:DEDUP:<idempotencyKey>` | `String` | 7d TTL | Idempotency guard for external/heterogeneous usage writes via `agent.stats.record`. |
| `system:capability:list` / `ORCHESTRATOR:WORKFLOW:<id>` | Read-only | Managed by Router / Orchestrator | Read by `agent.purpose`, `agent.focus`, and `agent.case.generate` for intent matching and workflow schema lookup. |

---

## Registered RPC Surface (25 Business + System Methods)

### Conversation, Reasoning & Structured Extraction
- `agent.chat({ text?, messages?, model? })` *(`ai: true`, rate-limited 5/min per caller identity)* → `{ success, content?, text?, metadata }`
- `agent.decide({ instruction, context?, choices?, schema?, confidence_threshold?, risk_tolerance?, model? })` → `{ decision, confidence, reason, escalate, fields?, metadata }` (fail-soft inverted gate for `nexus` Sentinels & workflows)
- `agent.text.parse({ text, schema?, model?, think? })` *(`ai: true`)* → `{ success, data, metadata }`
- `agent.text.translate({ text, targetLang, sourceLang?, context?, model? })` *(`ai: true`)* → `{ success, translatedText, sourceLang, metadata }`
- `agent.purpose({ text?, image?, memory?, phase?, context?, noWorkflow?, model? })` *(`ai: true`)*
- `agent.focus({ workflow_id, current_params, missing_fields, user_input, memory?, workflow_name?, workflow_desc?, synonyms?, required_inputs?, model? })` *(`ai: true`)*
- `agent.case.generate({ workflow_id, id?, count?, model? })` *(`ai: true`)* → `{ success, workflow_id?, cases?, prompt?, error? }`

### Vision, Image Generation/Editing & Audio
- `agent.image.parse({ image?, images?, mimeType?, prompt?, scene?, lang?, mode?, schema?, model?, think? })` *(`ai: true`)* → `{ success, text?, data?, metadata }`
- `agent.image.generate({ prompt, image?, sourceAssetId?, images?, mimeType?, model?, aspectRatio?, imageSize?, responseModalities?, n?, postProcess?, background?, targetSize?, storeAsset?, assetVisibility?, assetTtlSec?, returnBase64?, fulfillmentId?, profileId? })` → `{ success, assetId?, url?, image?, items?, metadata, ... }`
- `agent.image.edit({ ... })` / `agent.image.ps({ ... })` *(`ai: true`)* → multi-reference editing & compositing (`agent.image.edit` never routes to `remove.bg`; `postProcess: "none"` lossless default)
- `agent.image.process({ image, scene?, model?, n?, storeAsset?, assetVisibility?, assetTtlSec?, fulfillmentId?, profileId? })` → DashScope background generation
- `agent.image.classify({ image, mimeType?, categories, provider?, lang?, model? })` → `{ success, categoryId?, categoryName?, confidence?, reason?, metadata, error? }`
- `agent.label.scan({ image, mimeType?, prompt?, think?, model? })` → `{ success, sku, barcode, error? }`
- `agent.audio.transcribe({ audio, mimeType?, model? })` *(`ai: true`)* → `{ success, text, metadata }`

### Provider & Runtime Model Governance
- `agent.providers({})` → `{ providers: [{ id, name, vision }], default }`
- `agent.model.list({})` *(admin or stats-authorized)* → `{ models: [{ capability, effective, default, override }] }`
- `agent.model.set({ capability, model? })` *(admin)* → `{ capability, model, effective }`
- `agent.model.reset({ capability })` *(admin)* → `{ capability, effective, reset: true }`

### Telemetry Ledger & Relay Token Lifecycle
- `agent.stats.token({})` → `{ daily, recent }` (last 30 days + last 10 calls)
- `agent.stats.hourly({ date })` → bare `Array` of 24 hourly buckets
- `agent.stats.range({ start, end, step? })` → bare `Array` of time-step buckets
- `agent.stats.fulfillment({ id?, ids?, profile?, days? })` → `{ items, item?, profile? }`
- `agent.stats.record({ provider, model?, tier?, method?, calls?, inputTokens?, outputTokens?, images?, costUsd?, fulfillmentId?, profileId?, idempotencyKey? })` *(admin or internal `system.*` bot)* → `{ recorded, duplicate, tier, costUsd }`
- `agent.token.{set,status,clear}` *(admin)* — manages `RELAY:TOKEN:agent`
- `ping`, `methods`, `entities`, `events`, `guide`
