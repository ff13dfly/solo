---
name: solo-service
description: Use when creating OR modifying a microservice under api/apps/ in this Solo-based project ({{PROJECT_NAME}}, Solo v{{SOLO_VERSION}}). Enforces the wire contract a Solo Router will accept — method naming, introspection↔index sync, the Entity Factory, no service-to-service direct calls, a self-describing GUIDE.md — points you at the shipped authoring guides + the api/sample template, and ends on a hard autocheck gate. Invoke before writing any service code, and again before declaring a service done.
---

# solo-service — write a service the Router will actually accept

This project runs on a **Solo bundle** (`api/publish/solo.v{{SOLO_VERSION}}.js`). Your code lives only in **`api/apps/<service>/`** and talks to everything else through the Router.

> **Read-only `[Solo]` boundary**: Never edit `api/publish/solo.*.js`, `api/library/`, `api/autocheck/`, `api/sample/`, or shipped `docs/authoring/*` — upgrades overwrite them.
> Upgrade runs **from the Solo source repo**: `cd <solo repo> && bash deploy/scaffold/upgrade.sh <this project dir>`.

## Step 0 — read the authoritative contract (don't reinvent it)

Read only what your task touches, in this order:

0. **`docs/authoring/modeling.md`** — read FIRST if service/entity boundaries aren't settled yet (`autocheck` checks wire compliance, not domain partitioning).
1. **`docs/README.md` → `docs/authoring/service.md`** + **`api/sample/`** — copy `api/sample/` and adapt; never start from a blank directory.
2. **`api/library/README.md`** — catalog of all 40+ shared modules (`entity`, `slot`, `lock`, `category`, `indexer`, `outbound`, `peer-relay`, `sealed-envelope`, `pagination`, `validate`, `clock`, …). `require` them; don't rewrite them.
3. **Events / Automations** → `docs/authoring/events.md`.
4. **Short synchronous multi-step orchestration** → `docs/authoring/workflows.md` (+ `workflow-examples/`).
5. **Long-running / async callback / node-lane / irreversible fulfillment lifecycle** → `docs/authoring/fulfillment.md` (+ `fulfillment-examples/`). Never hand-roll parallel Redis state machines or `EXECUTING -> EXECUTING` + `meta.phase` sub-routers.

## Hard wire rules (enforced by `autocheck` — details & rationale in `service.md`)

1. **Method & FK naming (`rpc-naming`)**: `{service}.{entity}.{action}` (2–4 lowercase dot segments, no `camelCase` or `snake_case`); foreign keys `{targetService}Id`; nesting ≤ 3 levels.
2. **Declaration ↔ registration parity (`introspection` / `route-consistency`)**: every business method in `handlers/introspection.js` MUST be wired in `index.js`, and vice versa. Boot-window guard in `index.js`: `if (!Methods) return jsonrpc.error(res, jsonrpc.SERVICE_NOT_READY(), req.body?.id, 503);`.
3. **Five fleet-standard system methods (`guide-check`)**: register `ping`, `methods`, `entities`, `events`, and `guide` (`'guide': () => require('../../library/guide').readGuide('<service>', __dirname)` + co-located `GUIDE.md`). **`events` and `guide` are registered in `index.js` ONLY — never declare them in `handlers/introspection.js`.**
4. **No direct service-to-service HTTP (`relay-check`)**: always go through the Router (`relay.call(...)`, `_tasks`, or `_event`; cross-box stacks use `library/peer-relay.js`).
5. **Bind host & request context (`bind-address` / `owner-context`)**:
   - `app.listen(PORT, bindAddr('<service>'), cb)` (`bindAddr` from `library/ports.js`).
   - Wrap `/jsonrpc` dispatch in `await walContext.run(requestContext(req), async () => { ... })` (`library/entity.js`) so WAL audit and passport `constraints.$owner` row isolation execute automatically.
6. **`X-Router-Token` fields (`service.md §5`)**: Router `checkAccess` already verified method-level permits. Read parsed fields from `req` (never treat `req.user` as an object):
   - `req.user`: caller UID string (`'uid-abc'`), `'anonymous'`, or `null`
   - `req.userName`: sanitized display name string (`''` when unknown/anonymous)
   - `req.principalType`: `'human' | 'system' | 'integrator' | 'passport' | 'guest' | null`
   - `req.permit`: `'admin' | 'user'` (`isAdmin = req.permit === 'admin'`)
   - `req.context`: `'task'` when dispatched via Router `_tasks`, else `null`
   - `req.constraints`: data-level constraints (`$owner` single `value` or multi-value `values[]`, enforced automatically by `EntityFactory`; custom Redis paths must filter via `getConstraints(req).$owner`).
   - `req.signal`: `AbortSignal` fired on client disconnect — pass `{ signal: req.signal }` into heavy read-only `entity.list` / `listAll` / `multiGet` calls (`library/abort.js`).
7. **Entity Factory, secondary indexes/slots & external stores (`entity-factory` / `soft-delete-check`, `service.md §6.6–§6.8`)**:
   - Use `createEntity(redis, { serviceName: config.serviceName, entityName: '<entity>', indexFields?, walIgnoreFields?, retention?, ... })` + explicit `sensitiveFields` in `entities.js`. Use `indexFields` (≤ 8 scalar fields) + `entity.list({ where })` (`migrateFieldIndexes()` once for existing data) for `O(log N + limit)` equality filtering; use `entity.listAll()` for full scans; use `entity.destroy()` (or `retention` + `entity.compact()`) when purging `>=100KB` payloads (`softDelete` keeps full bytes in Redis).
   - **Business-key lookups & distributed locks**: reuse **`library/slot.js` (`createSlotIndex`)** for `$owner`-scoped unique natural-key / idempotency slots (auto-heals `DELETED` tombstones) and **`library/lock.js` (`withLock` / `claimOnce`)** for mutex/dedup. For custom multi-member sets, remember `entity.get` returns `DELETED` rows (check `rec.status !== 'DELETED'`) and clean up your keys in `delete`.
   - Large multi-filter / JOIN / analytical tables in PostgreSQL etc. must declare `// SAFE: external-store` and implement `$owner`, `sensitiveFields` masking, and WAL audit explicitly.
8. **Three-tier file storage (`modeling.md §0 ★`)**: never build a parallel file service.
   - `<= 3.7MB`: `storage.asset.upload` (JSON-RPC base64)
   - `3.7MB – 128MB`: **`storage.asset.presign` → HTTP PUT → `storage.asset.commit`** (full CAS SHA-256 dedup & byte ACL)
   - `> 128MB` or external CDN: serve bytes externally + register `storage.asset.external` pointer.
9. **Pagination & no `redis.keys` (`pagination-safety`, `service.md §6.5`)**:
   - Unbounded `*.list` methods MUST declare fleet-standard `limit` / `offset` / `cursor` (prefer O(limit) `cursor`; use `library/pagination.js` `resolvePaging()` only for legacy `page`/`pageSize` compat). Bounded lists (`params: []`) must state `"bounded set, intentionally not paginated"` in `description`.
   - Never call `redis.keys()` in request paths (boot-only index rebuilds require `// SAFE: <reason>`).
10. **CJK search, time & logging (`clock-check` / `logging`, `service.md §6.7`)**:
    - Chinese RediSearch `TEXT` indexes MUST set `language: 'chinese'` and run `indexer.rebuild(entity)` on schema change.
    - Store timestamps as numeric **epoch ms** via `library/clock.js` (`clock.now()`, `clock.toMs()`, `clock.toMsOr()`), or declare `{ type: 'datetime', format: 'iso' }` in `entities.js` for explicit ISO exceptions.
    - Use `library/logger.js` (`createLogger`), never `console.log`.
11. **Frontend UI & deploy layout**:
    - Never call `window.alert()` / `window.confirm()` / `window.prompt()` — use in-app Modal / Toast.
    - Keep Solo's root `deploy/` flat and untouched; multi-domain repos put site-specific proxy/deploy scripts under `<site>/deploy/`.

## Step N — mandatory verification gate

```bash
node api/autocheck/checker.js api/apps/<service> --static
bash deploy/precheck.sh        # after registering the service in deploy/services.json
```

When `redis-stack-server` is reachable, also run full dynamic autocheck (`node api/autocheck/checker.js api/apps/<service>`). Fix every ERROR and address WARN rules (`guide-check`, `bind-address`, `owner-context`) before declaring the service done.

> Build against `docs/authoring/*` + `api/sample/` + `api/library/`, never against unshipped protocol drafts.
