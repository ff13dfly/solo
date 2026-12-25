# Threat model: SOLO
<!-- threat-model-format: 1 -->

## System
SOLO is an open-source Node.js microservice framework and single-bundle runtime (`api/publish/solo.v*.js`) shipped alongside shared libraries (`api/library/`), static checker (`api/autocheck/`), browser extension kit (`client/extension-kit/`), and operator/system/mobile web portals (`portal/`, `client/mobile/`). Downstream projects consume SOLO by pinning a git tag via `deploy/scaffold/upgrade.sh` and running Router (`:8600`) in front of internal core/app microservices backed by Redis and local/OSS object storage. `tests/`, `api/sample/`, `e2e/`, `docs/`, and `deploy/mock/` do not ship into production runtime bundles.

## Principals
- P1 Anonymous external caller: unauthenticated internet or LAN client. Controls: HTTP requests to Router (`/jsonrpc`, `/health`), public RPC methods, signed/public `local-oss` URLs, webhook/ingress payloads, and `fulfillment.instance.callback` (`flcb_` tokens). Trusted for: nothing.
- P2 External passport / row-scoped user (`principalType: 'passport'` or `$owner`-constrained permit): authenticated end user or external tenant. Controls: RPC parameters to permitted methods and uploaded asset contents. Trusted for: reading/mutating only rows matching their `$owner` constraint.
- P3 Integrator bot (`principalType: 'integrator'`, `botClass: 'integrator'`): third-party or external-integration service token with scoped permit. Controls: RPC calls within its permit. Trusted for: its explicitly granted methods only; never trusted as an internal system bot.
- P4 Authenticated operator / regular staff user (`principalType: 'human'`, `permit: 'user'`): signed-in human operator. Controls: RPC params within assigned role/permit and browser/extension actions. Trusted for: permitted business operations; not trusted for admin privileges or cross-service token forgery.
- P5 Internal service / system bot (`principalType: 'system'`, `botClass: 'internal'`): SOLO microservice calling Router via `library/relay.js` or `_tasks` dispatch. Controls: internal RPC payloads and task descriptors. Trusted for: service-to-service calls within its allowlist/permit; cannot escalate past Router policy.
- P6 Host operator / administrator (`permit: 'admin'`): controls `.env`, Redis, Ed25519 `.keypair`, `SYSTEM:CONFIG:*`, role/permit assignments, and `deploy/` scripts. Trusted for: host and cluster configuration (Redis and internal microservice ports are bound to loopback/private network behind Router, not exposed to the internet).

## Assets
- A1 Router Ed25519 private key (`.keypair`) and `X-Router-Token` integrity: forgery grants arbitrary `admin`/`system` impersonation across all downstream microservices.
- A2 User, bot, and passport session tokens & credentials in Redis (`SESSION:*`, `USER:*`, `user:bot:*`, `PASSPORT:*`): theft or bypass enables account takeover or privilege escalation.
- A3 Multi-tenant `$owner`-scoped business entities, slot indexes, and storage assets (`EntityFactory`, `library/slot.js`, `apps/storage`): cross-tenant read/write/delete breaks tenant isolation.
- A4 Irreversible fulfillment/workflow state transitions and `flcb_` callback tokens (`apps/fulfillment`, `core/orchestrator`): replay, spoofing, or condition bypass triggers unauthorized external side effects.
- A5 Host network, internal metadata/LAN services, and local filesystem (`library/outbound.js`, `library/ssrf.js`, `local-oss-server.js`, `core/agent`): SSRF or path traversal exposes internal services or host files.
- A6 AI provider API keys (`GEMINI_API_KEY`, `DASHSCOPE_API_KEY`, `OPENAI_API_KEY`) and operator spend quota (`core/agent`): leakage or unguarded prompt/tool injection causes credential theft or unbounded cost.

## Wanted
- W1 Authentication, session-renewal, or permit-enforcement bypass at Router or downstream `library/auth.js` (including `integrator` bot escalation to `system`, `$owner` stripping on `_tasks`, or blacklisted-field gate bypass). Where: S1, S2. Why: defeats central trust boundary (A1, A2).
- W2 Cross-tenant `$owner` read/write/delete/hijack in entity storage, slot indexes, cursor pagination, WAL compaction, or storage assets. Where: S3, S4. Why: breaks tenant data isolation (A3).
- W3 SSRF, DNS-rebinding, redirect-pivot, or Host-header fronting to loopback, cloud metadata (`169.254.169.254` / `100.100.100.200`), or unauthorized LAN hosts in outbound HTTP, webhooks, peer-relay, or AI providers. Where: S5, S7. Why: exposes internal mesh and cloud metadata (A5).
- W4 Path traversal, symlink/sidecar escape (`.meta`/`.cache`), SVG/HTML XSS, or presigned-URL signature bypass in `local-oss` or `filestore`. Where: S4. Why: arbitrary file read/write or stored XSS (A3, A5).
- W5 Fulfillment/orchestrator condition bypass, callback token (`flcb_`) replay/spoofing, or unsafe expression/script evaluation. Where: S6. Why: unauthorized state transitions or arbitrary code execution (A4).
- W6 Prompt-injection bypass of `agent.decide` inverted gate, secret leakage (`apiKey`/`baseUrl`) in errors/logs, or unauthenticated DoS/OOM via unbounded request/response payloads. Where: S1, S7. Why: compromises AI decisions, keys, or service availability (A6).

## Not wanted
- N1 Vulnerabilities requiring P6 (host operator / `admin` permit / direct Redis write / local `.env` modification) without a privilege escalation path from P1–P4.
  Reason: trusted principal; admin is the cluster owner. Source: `docs/security/V1_3_7_RUN2_AUDIT_REPORT.md`.
- N2 Defects confined strictly to non-shipping test fixtures, `api/sample/`, or `deploy/mock/`.
  Reason: does not ship in `solo.v*.js` production bundles. Source: `deploy/build.sh`.
- N3 Missing defense-in-depth HTTP headers on internal loopback-only microservice ports when Router/reverse-proxy is the sole external ingress (unless directly exploitable on Router or `local-oss`).
  Reason: handled at ingress boundary. Source: `deploy/README.md`.

## Validation
- V1 Every finding must name the principal (P1–P5), entry RPC/HTTP route or API call, exact file + line trace through the bypassed control, and concrete security impact on A1–A6.
- V2 DoS/resource-exhaustion claims must show a bounded unauthenticated or low-privilege request (not requiring P6) that exceeds declared Router/service limits (`validator.js`, `MAX_RESPONSE_BYTES`).
- V3 Local verification uses hermetic Jest suites (`cd api && npx jest --config jest.ci.config.js`) and static autocheck (`bash deploy/precheck.sh`); no live external API calls or production probes.

## Surfaces
### S1 Router JSON-RPC Gateway, Auth & `_tasks` Dispatch
- paths: `api/router/**`, `api/library/auth.js`, `api/library/router-auth.js`, `api/library/permit.js`, `api/library/cors.js`, `api/library/validate.js`
- reached by: P1, P2, P3, P4, P5
- input: HTTP headers (`Authorization`, `X-Router-Token`), JSON-RPC `method`/`params`, downstream `_tasks` arrays
- invariants:
  - I1 Every non-public RPC call resolves session state against Redis (`resolveSessionUser`), fails closed on Redis outage for privileged/bot sessions, and checks `checkPermission` (strict `permit.allow_all === true`). Enforced: `api/router/handlers/auth.js` `resolveSessionUser`, `checkPermission`.
  - I2 Downstream services verify Ed25519 `X-Router-Token` signature, expiry, and `principalType` allowlist before trusting `req.user`, `req.permit`, `req.constraints`, or `req.context`. Enforced: `api/library/router-auth.js` `parseRouterToken`, `api/library/auth.js` `middleware`.
  - I3 `_tasks` dispatch enforces whitelist, strips `principalType: 'system'` when `$owner` constraints apply, and never swallows deterministic RPC rejections. Enforced: `api/router/handlers/tasks.js` `processTasks`, `extractRpcError`.
  - I4 Request sizes, types, and schema `maxLength` bounds are enforced before forwarding. Enforced: `api/router/handlers/validator.js` `validateParams`.
- sinks: `forwardRequest`, `processTasks` HTTP dispatch, Redis session TTL mutation (`maybeRenewSession`).

### S2 Identity, Session, Bot & Admin Management
- paths: `api/core/user/**`, `api/core/administrator/**`, `api/library/passport.js`, `api/library/crypto.js`
- reached by: P1, P2, P3, P4, P5, P6
- input: Login/OTP credentials, registration usernames, bot permit updates, principal/session status queries
- invariants:
  - I5 `user.bot.*` prevents privilege escalation (`assertPermitSafe`), revokes sessions on `internal -> integrator` downgrade, and enforces strict keyspace isolation on `user.principal.resolve` (blocking `integrator` callers and `OTP:`/`LOCK:`/`IDS` keys). Enforced: `api/core/user/logic/bot.js` `assertPermitSafe`, `api/core/user/logic/user.js` `resolvePrincipals`.
  - I6 Sliding session renewal is opt-in per account (`admin`-only toggle) and hard-bounded by `maxSessionAgeSec` via atomic Lua extension. Enforced: `api/router/handlers/auth.js` `runSafeSessionExtend`, `computeRemainingMaxAgeSec`.
- sinks: Redis `SESSION:*`/`USER:*`/`user:bot:*` writes, session revocation, OTP verification.

### S3 Entity Storage, WAL, Locks & Unique Slot Indexes
- paths: `api/library/entity.js`, `api/library/lock.js`, `api/library/slot.js`, `api/library/optimistic.js`, `api/library/indexer.js`, `api/library/search.js`, `api/library/vector.js`, `api/library/walarchiver.js`, `api/library/fieldmask.js`, `api/library/pagination.js`, `api/library/category.js`, `api/library/config.js`, `api/library/contract.js`, `api/library/clock.js`, `api/library/constants.js`, `api/library/env.js`, `api/library/generator.js`, `api/library/guide.js`, `api/library/health.js`, `api/library/logger.js`, `api/library/ports.js`, `api/library/process.js`, `api/library/risk.js`, `api/library/bootstrap.js`, `api/apps/collection/**`, `api/apps/market/**`, `api/apps/planner/**`, `api/apps/approval/**`
- reached by: P2, P3, P4, P5
- input: Entity CRUD fields, query filters/cursors, slot keys, lock keys/TTLs
- invariants:
  - I7 `EntityFactory` enforces `$owner` row-scoping from `walContext` across get/list/update/delete and protects identity/audit fields from `walIgnoreFields`. Enforced: `api/library/entity.js` `EntityFactory`.
  - I8 Distributed locks use random 128-bit owner tokens with atomic Lua compare-and-del/pexpire; slot indexes isolate by `$owner` and forbid cross-owner dangling-pointer auto-heal. Enforced: `api/library/lock.js` `releaseLock`, `extendLock`; `api/library/slot.js` `createSlotIndex`.
- sinks: Redis JSON/Set/ZSet mutations, WAL log appends, cold-archive file writes.

### S4 Object Storage & Local OSS Server
- paths: `api/apps/storage/**`, `api/library/filestore.js`, `deploy/local-oss.js`
- reached by: P1, P2, P3, P4, P5
- input: Object keys, presigned URL query params, `x-oss-process` image specs, uploaded file bytes
- invariants:
  - I9 `safeResolve` blocks path traversal and case/trailing-dot access to `.meta`/`.cache` sidecars; `applyProcess` rejects XML/SVG markup and caps input pixels. Enforced: `api/apps/storage/oss/local-oss-server.js` `safeResolve`, `applyProcess`.
  - I10 `storage.asset.*` enforces `$owner` isolation (including multi-value `$owner.values` fail-closed) and rejects non-admin/non-system cross-tenant reads. Enforced: `api/apps/storage/logic/asset.js` `isScopedExternal`.
- sinks: Filesystem read/write/delete, `sharp` image decoding, HTTP response `Content-Type`/`Cache-Control`.

### S5 Outbound HTTP, SSRF Defense, Gateway, Ingress & Peer Relay
- paths: `api/library/outbound.js`, `api/library/ssrf.js`, `api/library/peer-relay.js`, `api/library/relay.js`, `api/library/sealed-envelope.js`, `api/core/gateway/**`, `api/core/ingress/**`, `api/core/notification/**`, `api/core/mcp/**`
- reached by: P1, P2, P3, P4, P5
- input: Webhook target URLs, peer endpoints, ingress webhook payloads, SMTP/SMS parameters
- invariants:
  - I11 All outbound requests resolve DNS, pin the resolved IP, reject private/loopback/metadata/IPv6-special ranges (`assertPublicHost`, `isInternalOrReservedHost`), and drop `trustedPeers`/`trustedHttpsHosts` + sensitive headers on cross-origin redirects. Enforced: `api/library/outbound.js` `outboundRequest`, `assertPublicHost`; `api/library/ssrf.js` `isInternalOrReservedHost`.
  - I12 `trustedHttpsHosts` is strictly HTTPS-only, restricted to org-private IPs (excluding loopback, link-local, and `100.100.100.200`), and pins the `Host` header to the target URL. Enforced: `api/library/outbound.js` `isOrgPrivateIp`, `pinnedHttpRequest`.
- sinks: `http`/`https` outbound connections, SMTP/webhook delivery, ingress RPC forwarding.

### S6 Fulfillment Engine, Orchestrator & Nexus Scheduler
- paths: `api/apps/fulfillment/**`, `api/core/orchestrator/**`, `api/core/nexus/**`, `api/library/jsonlogic.js`
- reached by: P1, P2, P3, P4, P5
- input: Fulfillment profiles/transitions, one-time `flcb_` callback tokens, workflow definitions, cron schedules
- invariants:
  - I13 `fulfillment.instance.callback` requires a valid, unrevoked, single-use `flcb_` token bound to instance + transition; transitions enforce optimistic `expectedTransitionId` and JsonLogic guards without `eval`. Enforced: `api/apps/fulfillment/logic/instance.js`, `api/library/jsonlogic.js`.
  - I14 Orchestrator and Nexus enforce actor/footprint prechecks and approval gates before executing privileged workflow steps. Enforced: `api/core/orchestrator/logic/runner.js`, `api/core/nexus/logic/scheduler.js`.
- sinks: Cross-service `_tasks` / `peer_rpc_with_callback` dispatch, state transitions, delayed scheduled executions.

### S7 AI Agent Core & Multimodal Providers
- paths: `api/core/agent/**`, `api/library/injection-detect.js`
- reached by: P2, P3, P4, P5
- input: User prompts, untrusted `context` objects, image Base64/Data URIs/URLs, model specs
- invariants:
  - I15 `agent.decide` enforces an inverted closed-choice gate and fails soft to `escalate: true` on parse failure, out-of-set decision, or low confidence; `injection-detect.js` flags untrusted context injections. Enforced: `api/core/agent/logic/decide.js` `decide`.
  - I16 Multimodal image URI inputs reject internal/reserved hosts (SSRF), embedded credentials, non-image Data URIs, malformed Base64, deep nesting, and oversized payloads; upstream error messages redact API keys and `GEMINI_BASE_URL`. Enforced: `api/core/agent/providers/qwen/helpers.js` `normalizeImageUri`, `api/core/agent/providers/qwen/index.js` `_sanitizeErrText`, `api/core/agent/providers/gemini.js` `_sanitizeError`.
- sinks: External LLM HTTP calls, image/JSON parsing, token ledger recording (`tokenLogger.js`).

### S8 Web Portals, Mobile Client, Extension Kit & Build Tooling
- paths: `portal/**`, `client/**`, `deploy/**`, `api/autocheck/**`
- reached by: P1, P4, P6
- input: Web UI inputs, browser extension messages (`client/extension-kit`), scaffold upgrade targets
- invariants:
  - I17 `api/autocheck` statically verifies RPC naming, introspection parity, and public-surface allowlists prior to release bundling. Enforced: `api/autocheck/checker.js`, `deploy/precheck.sh`.
- sinks: DOM rendering, extension messaging/storage, shell build/upgrade scripts.

## Global invariants
- G1 Secrets (`apiKey`, session tokens, `flcb_` tokens, `.keypair` private material) are never emitted in RPC error responses, task error queues, or structured logs. Enforced: `api/library/logger.js` `redactSensitive`, `api/router/handlers/tasks.js` `sanitizeTaskErrorMessage`.
- G2 No service trusts client-supplied `req.user`/`req.permit`/`$owner` without a verified Ed25519 `X-Router-Token` from Router. Enforced: `api/library/router-auth.js` `parseRouterToken`, `api/library/auth.js` `middleware`.
