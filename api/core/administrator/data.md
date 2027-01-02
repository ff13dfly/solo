# Administrator Service Data & API

> Method parameters and return contracts are governed by [`handlers/introspection.js`](./handlers/introspection.js) (enforced in CI by `deploy/check-doc-drift.js` and `tests/returns-contract.test.js`).

## Data Structure (Redis & In-Memory)

`administrator` enforces a **single-administrator** security model and manages no business entities (`entities` returns `{}`).

| Key / Store | Type | TTL / Lifecycle | Purpose |
| :--- | :--- | :--- | :--- |
| `administrator:user:<username>` | `String (JSON)` | Persistent | Single administrator credential record (`{ username, salt, iterations, login_hash, role: "admin", permit: { allow_all: true }, updatedAt }`). Falls back to self-destructing `seed.json` only before first `admin.password.reset`. |
| `challengeStore` (in-process `Map`) | Memory | 60s (`challengeTtl`), burned on first `verify` | One-time login challenge `{ username, expiresAt }`. Swept every 60s. |
| `session:<token>` | `String (JSON)` | 1800s (`sessionTtl`, shortened to 60s on `admin.self.lock`) | Live admin session read by Router (`{ username, role: "admin", permit: { allow_all: true, ... }, loginAt, ttl, lockedAt? }`). |
| `USER:SESSIONS:__admin__` | `Set` | Persistent (cleaned on reset / lock) | Reverse index of active administrator session tokens for revocation on `admin.password.reset` and `admin.self.lock`. |
| `ERROR:QUEUE:<service>` | `List` | Bounded queue | Per-service error log entries written by `library/logger.js` and queried/cleared via `admin.log.error` / `admin.log.clear`. |
| `config:<service>` | `Hash` | Persistent | Per-service runtime configuration overrides (`field = key`, `value = string`), read by `library/config.js` and edited via `setting.config.*`. |
| `SYSTEM:CONFIG:SCHEMA:<service>` | `String (JSON)` | Published at service boot | Declared config keys & defaults published by `library/config.js` (`{ service, publishedAt, keys }`), read by `setting.config.schema`. |
| `SYSTEM:INDEX_SCHEMA:<service>` | `String (JSON)` | Published at service boot | RediSearch index definitions published by `library/indexer.js`, read by `setting.index.schema`. |
| `NEXUS:CONTROL:PAUSED` / `ORCHESTRATOR:CONTROL:PAUSED` | `String` (`"1"`) | Set on `pause`, deleted on `resume` | Automation plane pause flags flipped directly by `setting.automation.{pause,resume,status}`. |
| `SYSTEM:DISPLAY` | `Hash` | Persistent | Display Protocol Layer ②-B overrides (`field = "${service}_${entity}"`, `value = JSON(EntityDisplay)`), managed via `setting.display.*`. |

---

## Registered RPC Surface (19 Business + System Methods)

### Identity & Just-in-Time Lock
- `admin.login.request({ username })` *(public)* → `{ challenge, salt, iterations }`
- `admin.login.verify({ username, challenge, response })` *(public)* → `{ success: true, token }`
- `admin.password.reset({ username, password })` *(admin)* → `{ success: true, username }` (writes Redis, revokes `USER:SESSIONS:__admin__`, unlinks matching `seed.json`)
- `admin.self.lock({})` *(admin bearer token)* → `{ ok: true, tokenExpiresIn: 60 }` (shortens caller session to 60s, revokes sibling admin sessions, closes `administrator` HTTP port)

### Fleet Error Logs
- `admin.log.error({ service?, limit?, offset? })` *(admin, `ai: true`)* → `{ logs, service? }`
- `admin.log.clear({ service? })` *(admin, `ai: true`)* → `{ success: true, service? }`

### Service Config & Index Schemas
- `setting.config.get({ service })` *(admin)* → bare hash object `{ [key]: stringValue }`
- `setting.config.set({ service, key, value })` *(admin)* → `{ ok: true }` (`value` is string on wire)
- `setting.config.del({ service, key })` *(admin)* → `{ ok: true }`
- `setting.config.list({})` *(admin)* → bare `string[]` of service names with overrides
- `setting.config.schema({ service })` *(admin)* → `{ service, publishedAt, keys } | null`
- `setting.index.schema({ service })` *(admin)* → `{ [entity]: { name, prefix, schema } } | null`

### Automation Plane Switch (`nexus` + `orchestrator`)
- `setting.automation.status({})` *(admin)* → `{ services: { nexus: { paused }, orchestrator: { paused } }, allPaused, anyPaused }`
- `setting.automation.pause({})` *(admin)* → `{ paused: true }`
- `setting.automation.resume({})` *(admin)* → `{ paused: false }`

### Display Protocol Store (Layer ②-B)
- `setting.display.list({})` → `{ items: [{ scope, manifest }] }`
- `setting.display.get({ id?, service?, entity? })` → `EntityDisplay | null`
- `setting.display.set({ manifest, id?, service?, entity? })` *(admin)* → `{ ok: true, scope, warnings }`
- `setting.display.delete({ id?, service?, entity? })` *(admin)* → `{ ok: true, scope }`

### Fleet-Standard System Methods
- `ping`, `methods`, `entities`, `events`, `guide`
