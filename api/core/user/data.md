# User Service Data & API

> Method parameters and typed return contracts live in [`handlers/introspection.js`](./handlers/introspection.js) (verified in CI by `deploy/check-doc-drift.js` and `tests/returns-contract.test.js`). Task workflows and pitfalls live in [`GUIDE.md`](./GUIDE.md).

## Data Structure (Redis)

| Key Pattern | Type | TTL / Lifecycle | Purpose |
| :--- | :--- | :--- | :--- |
| `user:<uid>` | `String (JSON)` | Persistent (`status: ACTIVE \| DELETED`) | Internal user record (`{ id, name, email, phone, lang, salt, hash, way, permit, devices, status, categories, meta, role?, last?, deletedAt?, slidingSession?, maxSessionAgeSec?, createdAt, updatedAt }`). `salt`/`hash` never leave the service. |
| `user:name:<normalizedName>` | `String` | Persistent | Case-insensitive, trimmed username → `<uid>` index. |
| `user:ids` | `Set` | Persistent | Set of internal user `<uid>`s. |
| `challenge:<normalizedName>:<challenge>` | `String` | 120s, burned on first `verify` | Per-attempt login challenge enabling concurrent logins on the same account. |
| `session:<token>` | `String (JSON)` | Per-tier / bot / passport TTL | Live session payload consumed by Router (`uid`, `name`, `role`, `permit`, `type`/`botClass`, `slidingSession`, `maxSessionAgeSec`, `loginAt`, `ttl`). |
| `USER:SESSIONS:<uid>` | `Set` | Persistent for internal/bot; 24h for passport | Reverse index of active session tokens for `<uid>` (covers internal users, `system.*` bots, and passport anchors). |
| `user:bot:<uid>` / `user:bot:ids` | `String (JSON)` / `Set` | Persistent (`ACTIVE \| SUSPENDED`) | Passwordless machine/integrator bot record (`id: "system.<name>"`, `botClass: "internal" \| "integrator"`, `permit`, `desc`, `status`, `createdAt`, `updatedAt?`). |
| `USER:ROLE:<role>` / `USER:ROLE:IDS` | `String (JSON)` / `Set` | Persistent | Named RBAC permit template (`{ id, scope: "internal"\|"external"\|"both", name, services, constraints, createdAt, updatedAt }`). |
| `USER:PASSPORT:<anchor>` / `USER:PASSPORT:IDS` | `String (JSON)` / `Set` | Persistent (`ACTIVE \| DISABLED \| PENDING`) | External principal record (`{ id: anchor, role, bot, app, name, meta, status, upgradedTo?, createdAt, updatedAt }`). |
| `PASSPORT:SALT:<anchor>` | `String` | Persistent | Server-only per-anchor salt for device proof and OTP hashing. |
| `PASSPORT:PROOFS:<anchor>` | `Hash` | Persistent | `deviceId` → hashed proof entry JSON. |
| `USER:PASSPORT:OTP:<anchor>` / `LOCK:<anchor>` / `OTPREQ:<anchor>` | `String` | 300s / 900s / 60s | Pending OTP record (one-time consumed), 5-attempt failure lockout, and 3/60s `otp.request` fixed-window throttle counter. |
| `USER:SIGNKEY:<uid>` | `String (JSON)` | Persistent | Password-encrypted Ed25519 signing keypair + retired public-key `history[]` for `approval` sign-offs. |
| `USER:CONFIG:CATEGORY:<KEY>` / `USER:CONFIG:CATEGORY_IDX` | `String (JSON)` / `Set` | Persistent | Federated category records managed by `library/category.js` (seeded with `POWER` tier category: `normal`, `operator`). |

---

## Registered RPC Surface

### Authentication, Sessions & Password Lifecycle
- `user.register({ name, salt, hash, email?, phone? })` *(public, `ai: true`)* → `{ success, uid }`
- `user.login.request({ name })` *(public)* → `{ challenge, salt, iterations }`
- `user.login.verify({ name, challenge, response, deviceId? })` *(public)* → `{ success, token, uid, permit, categories }`
- `user.session.logout({ all?, token? })` *(public, requires bearer session)* → `{ success, uid, revoked }`
- `user.session.status({ uids?, names? })` *(admin or delegated)* → `{ items }` (desensitized session counts & TTL bounds)
- `user.principal.resolve({ uids })` *(admin or delegated)* → `{ items }` (desensitized `kind`, `name`, `botClass`, `status`)
- `user.password.reset({ uid, salt, hash })` *(admin, self, or delegated for non-admin target)* → `{ success, uid, revoked }`

### Internal User Accounts
- `user.profile({ uid })` *(`ai: true`, self / admin / redacted internal `system.*` bot)* → `UserProfile`
- `user.account.status({})` *(`ai: true`)* → `{ active, total }`
- `user.account.list({ includeDeleted?, keyword?, limit?, offset?, page?, pageSize? })` *(admin or delegated, `ai: true`)* → `{ users, total, page, pageSize }`
- `user.account.update({ uid, categories?, lang?, email?, phone?, meta?, slidingSession?, maxSessionAgeSec? })` *(admin or delegated, `ai: true`)* → `{ success, uid, ... }`
- `user.account.remove({ id })` *(admin)* → `{ success, id?, message?, revoked }`
- `user.account.restore({ id })` *(admin)* → `{ success, id? }`
- `user.account.check({ id })` *(admin)* → `{ canDestroy }`
- `user.account.destroy({ id })` *(admin)* → `{ success, id, revoked }`

### Permits, Roles & Categories
- `user.permit.get({ uid })` *(admin or self, `ai: true`)* → `{ uid, permit }`
- `user.permit.update({ uid, permit })` *(admin, `ai: true`)* → `{ success, uid }`
- `user.permit.batch({ permits })` *(admin, `ai: true`)* → `{ results }`
- `user.role.set({ role, services?, ownerField?, constraints?, scope?, name? })` *(admin)* → `{ role, scope }`
- `user.role.list({})` / `user.role.get({ role })` *(permit-gated)*
- `user.role.assign({ uid, role })` *(admin or delegated)* → `{ uid, role }`
- `user.category.{create,update,delete,list,get}` & `user.category.item.{add,get,update,remove}` *(`ai: true`)*

### Machine Bots, Passports & Signing Keys
- `user.bot.{create,list,get,update,delete,issue.token,suspend,resume}` *(admin)*
- `user.token.refresh({})` *(public, bot bearer session only)* → `{ token, expiresAt }`
- `user.token.revoke({ uid })` *(admin or delegated for non-admin target)* → `{ uid, revoked }`
- `user.passport.{register,list,get,disable}` *(permit-gated)* & `user.passport.{verify,otp.request,otp.verify,device.issue,upgrade}` *(public, gated by `config.passport.issuance`)*
- `user.key.{generate,sign,public,status,revoke}` (self-only `generate`/`sign`, admin `revoke`)
- `ping`, `methods`, `entities`, `events`, `guide`
