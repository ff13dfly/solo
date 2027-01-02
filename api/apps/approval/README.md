# approval — Solo Approval Protocol (SAP) service

Gated, auditable change approval. An `approval.record` captures a **change intent**
(`target` + `payload` operations) and walks it through a state machine, accumulating
an append-only **evidence** trail. The service is **data-agnostic**: any
`service:entity:id` can be put behind approval without that service knowing about SAP.

Protocol spec: [`docs/protocol/zh/approval.md`](../../../docs/protocol/zh/approval.md).

## Methods

> Full parameter and return schemas live in [`handlers/introspection.js`](./handlers/introspection.js); task workflows live in [`GUIDE.md`](./GUIDE.md).

| Surface | Methods | Purpose |
| :--- | :--- | :--- |
| **Record (3-stage SAP)** | `approval.record.{request,verify,confirm,reject,get,list}` | Sequential `INIT → DISPATCHED → DONE` (or `REJECTED` / lazy `EXPIRED`) change-intent chain with 3 distinct principals and optional Ed25519 `stageDigest` signature verification |
| **Gate (m-of-n multi-sig)** | `approval.gate.{open,sign,reject,get,list}` | Parallel `OPEN → APPROVED` (or `REJECTED` / lazy `EXPIRED`) Ed25519 multi-signature gate over a definition hex `digest` (used by `orchestrator` high-risk lane) |
| **Policy (rules tier)** | `approval.policy.{set,delete,list,resolve}` | Admin subject-pattern (`exact` / trailing `*` glob) defaults & `requiredSigners` minimum floor |
| **Relay Token** | `approval.token.{set,status,clear}` | Admin `system.approval` bot token lifecycle (used to fetch active signer public keys via `user.key.public`) |

Method-level access is gated by the Router (`checkAccess`); the service records the
acting `uid` (`req.user`) and enforces **no self-verification / no duplicate signer**.

## State machines

- **Record**: `request → INIT ──verify──▶ DISPATCHED ──confirm──▶ DONE` (or `reject → REJECTED`, deadline → `EXPIRED`).
- **Gate**: `open → OPEN ──sign × m──▶ APPROVED` (or `reject → REJECTED`, deadline → `EXPIRED`).

## Evidence & Ed25519 Verification

- **Record lane**: When `signature` (bs58 Ed25519) is supplied on `request` / `verify` / `confirm`, `approval` fetches the actor's active `publicKey` via `user.key.public` and verifies `sha256("{target}\n{stage}\n{payloadHash}")`, recording `method: "ed25519"`; when omitted, it records `method: "server-attested"`.
- **Gate lane**: `signature` is **mandatory** on `approval.gate.sign` and is verified against the approver's **active** `publicKey` (`retired` history keys are rejected for live signing).

## Implementation notes

- **`state` vs `status`**: the SOLO Entity Factory reserves `status` for the
  `ACTIVE`/`DELETED` lifecycle (soft delete), so the SAP state machine is stored in `state`.
- **`approval.record.*` vs `yap.record.*`**: named to satisfy SOLO's
  `service.entity.action` convention (service = `approval`).

## Remaining Future Directions

§8 system-proxy auto-dispatch (`DISPATCHED → PENDING → DONE|FAILED`) · §6.3 AI pre-audit · §6.1 per-target dynamic authorization.

## Tests

`cd api && npx jest -c jest.ci.config.js apps/approval/tests` — hermetic CI suites (`record`, `gate`, `policy`, `returns-contract`).
