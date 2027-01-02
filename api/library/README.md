# Core Shared Libraries (`api/library`)

This directory contains the "Soul and Contracts" of the system. These libraries are shared across microservices to ensure architectural consistency, protocol compliance, and developer efficiency.

## The Architectural Trade-off: Coupling vs. Stability

Using a shared library in a microservices environment involves a deliberate strategic choice.

### 1. The Benefit: High Stability & Consistency
- **Unified Language**: By using shared `constants.js`, we ensure that the Router, Portal, and all Microservices speak the same lifecycle language (e.g., `ACTIVE`, `DELETED`).
- **Reduced Human Error**: IDE autocompletion for constants and factory methods prevents "silent failures" caused by typos in hardcoded strings.
- **Global Agility**: If a system-wide protocol change is required (e.g., changing status strings to integers), it can be implemented in one place rather than across dozens of repositories.
- **Developer Velocity**: Common patterns (CRUD, ID generation, Logging) are provided out-of-the-box, allowing engineers to focus on business domain logic.

### 2. The Cost: Explicit Coupling
- **Dependency Chains**: Microservices become dependent on the presence of the `library` directory.
- **Monorepo Gravity**: This approach is optimized for a Monorepo. Decoupling a single service for independent deployment outside this repo requires more effort (copying the lib or packaging it as an NPM module).

## Library Catalog

| Module | Responsibility | Why it's shared |
| :--- | :--- | :--- |
| `abort.js` | Opt-in read cancellation | `throwIfAborted(signal)` for long read-only loops: `entity.list/listAll/multiGet({ signal })`, `fulfillment.instance.list` and `storage.asset.list` stop between chunks once the caller's `req.signal` fires. Never wired into writes/maintenance (those run to completion). |
| `auth.js` | Service-side auth middleware | Parses the signed `X-Router-Token` into `req.user` / `req.userName` / `req.principalType` / `req.permit` / `req.constraints` (see CLAUDE.md §7). |
| `bootstrap.js` | Service boot helpers | Redis connect + seeds default categories **and indexes them into `{SERVICE}:CONFIG:CATEGORY_IDX`** so `category.list` can find them. |
| `category.js` | Federated Categories | Coordinates shared namespaces via the Router (reserve) + local CRUD. |
| `clock.js` | Injectable Time Source | Drop-in replacement for `Date.now()`. Production behaves identically; tests with `CLOCK_TEST_MODE=true` can `freeze`/`fastForward`/`reset` time without touching system clock. Time-manipulation methods throw outside test mode (payment-system safety). |
| `config.js` | Shared config resolution | Central place for env-driven config (ports, redis URL) so services don't each reinvent it. |
| `constants.js` | System states & enums | Prevents semantic drift between Router, UI, and Logic. |
| `contract.js` | Return-schema validator | Validates handler return payloads against `returns_schema` / `returns` declared in `introspection.js` using the shared `validate.js` dialect. |
| `cors.js` | Env-driven CORS policy | `corsOptionsFromEnv()` — open in localhost dev by default, locked down in production via `CORS_ORIGINS=none` or an origin allowlist. |
| `crypto.js` | Hashing & signing primitives | One implementation of SHA-256 / Ed25519 helpers — no per-service crypto. |
| `entity-compact.js` | Cold archival & hot-window slimming | Internal sub-module backing `entity.compact()` (`ttlDays` monthly JSONL cold archive + `fsyncSync`, budgeted `sScan`/keyset cursor, and two-stage CAS payload slimming). |
| `entity-field-index.js` | Declarative equality secondary indexes | Internal sub-module backing `createEntity(..., { indexFields })` (`list({ where })` ZSET equality lookup + `migrateFieldIndexes()` backfill with SHA-256 type-tagged keys and `$owner` isolation preservation). |
| `entity.js` | CRUD & Indexing Factory | Standardizes Redis key naming, anti-collision IDs, MULTI/EXEC, and WAL. Auto-enforces passport row isolation (`constraints.$owner`) when the service injects `requestContext(req)` — stamp on create, NOT_FOUND on cross-owner access, filtered lists. |
| `env.js` | `.env` 文本解析（零依赖） | 给**自己读 .env 的脚本**用（运维脚本 / e2e harness）。输出与服务侧 `dotenv.parse()` **逐字节一致**（含剥引号）。带 CLI 供 shell 调用：`node api/library/env.js <file> <KEY>`。 |
| `fieldmask.js` | Field-level visibility | Masks `sensitiveFields` consistently (orthogonal to row-level `constraints`). |
| `filestore.js` | Content-addressed (CAS) storage | SHA-256 addressed blobs — same content → same path, de-duplicated. |
| `generator.js` | ID Generation | Guarantees entropy-safe Base58 identifiers. |
| `guide.js` | Fleet-standard `guide` helper | `readGuide(serviceName, dir)` — serves the service's co-located `GUIDE.md` over JSON-RPC (`system.guide { service }`). |
| `health.js` | HTTP health & Prometheus probes | Mounts `GET /health` (liveness), `GET /readyz` (Redis readiness), and `GET /metrics` (process + custom queue gauges). |
| `indexer.js` | RediSearch index management | FT.*/JSON index lifecycle — single source of truth for index schemas. |
| `injection-detect.js` | Prompt-injection heuristic scan | Lightweight pattern backstop for untrusted free-text inputs (`ingress` / `agent`) to flag instruction-override payloads for review. |
| `jsonlogic.js` | JsonLogic evaluation | Shared rule engine for declarative conditions (e.g. fulfillment transitions). |
| `jsonrpc.js` | Protocol & Error Catalog | Ensures every service responds with valid JSON-RPC 2.0 (`CODES` single source of truth). |
| `lock.js` | Distributed lock & claimOnce | Redis mutual-exclusion lock (`withLock` / `acquireLock` / `extendLock` / `releaseLock`) with random owner token + Lua compare-and-del safety, plus `claimOnce` short-lived idempotent dedup gate. |
| `logger.js` | Audit Trace Storage | Implements standardized hash-sharded / daily-indexed WAL & error-queue reporting. |
| `optimistic.js` | Optimistic locking | Read-modify-write with version checks; auto-falls back to plain RMW when `duplicate()` is unavailable. |
| `outbound.js` | SSRF-hardened HTTP client | Standalone worker-safe outbound HTTP/HTTPS client with socket-level DNS pinning, redirect re-validation, `trustedPeers` (`host=ip`), and opt-in HTTPS-only `trustedHttpsHosts` (RFC1918/CGNAT org endpoints, never loopback/metadata). |
| `pagination.js` | List paging normalization | `resolvePaging()` — folds the legacy `page`/`pageSize` dialect into the fleet-standard `limit`/`offset`/`cursor` that `entity.list()` reads. Use it in any `*.list` that must keep accepting both. |
| `passport.js` | External-identity anchors | Account-less, anchor-bound device tokens for external users (see authority.md). |
| `peer-relay.js` | Cross-box SOLO JSON-RPC client | Official inter-stack Router client supporting `ApiKey`, Bot `Bearer` auto-refresh, and single-flight challenge-response login with `meta.hop` loop brake. |
| `permit.js` | Permit helpers | `isAdmin` (`req.permit === 'admin'`), footprint precheck — the compressed-permit contract (§7). |
| `ports.js` | Service port & bind resolution | `portFor()` / `urlFor()` / `bindAddr()` with env override — keeps ports consistent with `services.json`. |
| `process.js` | Process / worker helpers | Shared worker lifecycle / message correlation utilities. |
| `relay.js` | Intra-box bot-token lifecycle | The ONLY place that mints/rotates local Router relay bot tokens (security.md §7.7) — services must not reimplement. |
| `risk.js` | Workflow footprint risk classifier | Classifies method sets into LOW (read-only) vs HIGH (write/unknown) risk to prevent confused-deputy approval bypasses. |
| `router-auth.js` | `parseRouterToken` | Decodes + Ed25519-verifies the Router token (`user`, `userName`, `principalType`, `permit`, `context`, `constraints`, `meta`); the canonical §7 parser new services should reuse. |
| `sealed-envelope.js` | Zero-plaintext credential envelope | Hybrid `RSA-OAEP-256 + AES-256-GCM` (`solo.sealed/v1`) sealing/opening so SOLO Redis/meta never stores raw external credentials. |
| `search.js` | In-Memory Search & RediSearch Utils | `applySearch` pipeline (match→keyword→filter→sort→paginate) for small datasets; `escapeTag` for RediSearch TAG queries. Single source of truth — do not reimplement in microservices. |
| `slot.js` | Scoped business-key slots | Thin `$owner`-aware unique natural-key slot index (`createSlotIndex`) with Lua compare-and-del/set soft-delete self-healing and batched `getMany` over `entity.multiGet`. |
| `ssrf.js` | SSRF & private-IP classifier | Canonical hostname/IPv4/IPv6 (mapped, NAT64, 6to4, Teredo, ULA, CGNAT/ECS metadata, rebinding domain) denylist shared by `outbound`, `storage`, and `gateway`. |
| `validate.js` | Param-string hygiene | `PATTERNS` registry + `checkString`/`hasControlChars`/`isBlank`/`normalizeString`. Backs the Router's param validator and per-service semantic checks (declare in the schema, enforce at the Router, implement here). |
| `vector.js` | Vector search helpers | ⚠️ **未实现桩**（占位、零生产引用，保留文件以兼容下游测试套件；见 `docs/planning/BACKLOG.md` §6）。 |
| `walarchiver.js` | Redis Stream → Disk WAL drainer | Consumer-group worker draining `WAL.STREAM` into daily-indexed on-disk WAL files with disk-watermark backpressure. |

## Entity Factory 的边界：它维护什么、不维护什么

`entity.js` 按 **id** 寻址。**按业务键**的索引不在框架职责内，是各服务自己的——这是刻意的
划分（形状差得太远，收进来只会把 N 种手写变成 N 种配置），不是待补的缺口。逐项写死：

| 能力 | Entity Factory | 你自己写的二级索引 |
|---|---|---|
| 按 id 的 CRUD + 索引 + MULTI/EXEC + WAL | ✅ 全包 | — |
| 批量按 id 读（`entity.multiGet`）、全量游标遍历（`entity.listAll`）、分页、`$owner` 行隔离、敏感字段掩码 | ✅ 全包 | — |
| 标量字段等值二级索引（`indexFields` ≤8 + `list({ where })` + `migrateFieldIndexes()`） | ✅ 声明式 opt-in | — |
| 按业务键唯一槽位（`$owner` 隔离 + 软删悬空自愈 + 批量反查） | ❌ 不膨胀进 `entity.js` | ✅ 复用薄工具 `library/slot.js`（`createSlotIndex`） |
| 复杂多级回退 / 枚举集合 | ❌ **无原语** | 业务层自管 |
| 删除时清理你的键 | ❌ **无 hook，不通知** | 在你自己的 `delete` 里调 `slot.release()` |
| 软删后把记录藏起来 | ⚠️ **只有 `list` 藏，`get` 不藏** | `slot.get()` / `slot.claim()` 已内置活性核验与原子自愈；裸键需自行判 `status` |

🔴 **最后一行是唯一会静默咬人的那条**：`softDelete: true` 时 `delete` 只盖 `status='DELETED'`，
`get({id})` **照常返回该记录**，而 `list()` 默认 `status = ACTIVE` 会过滤掉。于是存了 id 的
幂等槽在重试时交回一条已删记录，调用方看到正常对象、日志打「已创建」，活儿静默丢掉。
`.catch(() => null)` 挡不住——它只覆盖硬删。

这个不对称**不能就地抹平**：`restore()` 正是靠 `get` 读出 DELETED 记录再翻回 ACTIVE
（`entity.js` 的 `restore`），让 `get` 默认过滤会当场废掉它。所以它是要绕开的契约，不是 bug。
下发给项目的完整说明在 `deploy/scaffold/docs/authoring/service.md` §6.6。

## Test Coverage

Unit and contract tests live in `tests/` (50+ test files promoted into the CI whitelist `api/jest.ci.config.js`). Most suites are pure memory / Map-backed fake-Redis hermetic tests (`abort`, `auth`, `bootstrap`, `category`, `clock`, `config`, `constants`, `contract`, `cors`, `crypto`, `entity-field-index`, `env`, `fieldmask`, `filestore`, `generator`, `guide`, `health`, `indexer`, `injection-detect`, `jsonlogic`, `jsonrpc`, `lock`, `logger`, `optimistic`, `outbound`, `pagination`, `passport`, `peer-relay`, `permit`, `ports`, `process`, `relay`, `risk`, `router-auth`, `sealed-envelope`, `search`, `slot`, `ssrf`, `validate`, `vector`), complemented by dedicated `redis-stack-server` suites (`entity-{coverage,owner-scope,cursor-pagination,wal-stream,bulk-write,list-order}`, `walarchiver`). When changing a module, keep its suite green; when adding a module, add a hermetic test and register it in `api/jest.ci.config.js` (and register the module in the `## Library Catalog` table above — CI `check-doc-drift.js` enforces 1:1 parity).

## Guiding Principles

1. **Protocol over Implementation**: We prefer sharing **Protocols** (how data looks) via **Logic Factories** (how we write data).
2. **显式优于隐式 (Explicit > Implicit)**: We prefer explicit code dependencies (`require(lib/constants)`) over implicit runtime dependencies (hoping everyone writes the same string).
3. **Core is Sacred**: Changes to `api/library` affect the entire ecosystem. Any modification must maintain backward compatibility or trigger a system-wide audit.
