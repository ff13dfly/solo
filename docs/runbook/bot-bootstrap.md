# Bot Account Bootstrap Runbook

How to provision and wire up the internal system bot accounts (`system.*`)
that SOLO services use to make Router-mediated RPC calls via `api/library/relay.js`.

This is an **idempotent** procedure — run it on initial deployment and whenever
a SOLO upgrade adds new methods to `deploy/bot-permits.js`. After tokens are
seeded, `library/relay.js` rotates them automatically (single-flight lock +
10-minute heartbeat before the 2-hour renewal threshold).

> Authoritative permit source of truth: [`deploy/bot-permits.js`](../../deploy/bot-permits.js) (mirrored to `deploy/scaffold/bot-permits.js`, CI-checked).
> Protocol reference: [`docs/protocol/zh/security.md §7`](../protocol/zh/security.md).
> Related: [`docs/runbook/nexus-agent-bootstrap.md`](./nexus-agent-bootstrap.md) (per-Sentinel narrow bot accounts).

---

## Recommended: One-Command Automated Bootstrap (`deploy/seed-bots.js`)

In both the SOLO source repo and any scaffolded downstream project, run:

```bash
# Production / Zero-Redis-Direct mode (authenticates via Router admin Z-Login RPC):
ROUTER_URL=http://127.0.0.1:8600 ADMIN_USER=admin ADMIN_PASSWORD='<admin_password>' \
  node deploy/seed-bots.js

# Local dev mode (reads REDIS_URL + ROUTER_URL from .env):
node deploy/seed-bots.js
```

`seed-bots.js` automatically reads `PRODUCTION_BOTS` from `deploy/bot-permits.js`,
creates or updates all **9 production system bots** (`botClass: 'internal'`,
`allow_all: false`), syncs their exact least-privilege `permit.services` maps,
issues fresh tokens, and injects them via each service's `<service>.token.set` RPC:

| Bot UID | Host Service | Key Granted Capabilities (see `deploy/bot-permits.js` for full list) |
|---------|--------------|-----------------------------------------------------------------------|
| `system.notification` | `notification` | `gateway.{email,sms,webhook}.send`, `user.profile` |
| `system.nexus` | `nexus` | `notification.send`, `event.emit`, `agent.{chat,decide}`, `user.permit.get`, `orchestrator.run.enqueue` |
| `system.orchestrator` | `orchestrator` | `notification.send`, `event.emit`, `user.permit.get`, `approval.gate.*` |
| `system.ingress` | `ingress` | `event.emit`, `notification.send` |
| `system.user` | `user` | `gateway.{email,sms}.send` (for Passport self-service OTP delivery) |
| `system.gateway` | `gateway` | `storage.asset.{get,resolve,upload,presign,commit}`, `event.emit` (email attachments & IMAP asset save) |
| `system.approval` | `approval` | `user.key.public`, `event.emit`, `notification.send` |
| `system.fulfillment` | `fulfillment` | `event.emit`, `notification.send`, `agent.chat`, `fulfillment.instance.{reap,flush,reindex}`, `fulfillment.barrier.*` (+ project `transition.prepare` targets) |
| `system.agent` | `agent` | `storage.asset.{get,resolve,upload,presign,commit}` (`storeAsset: true` image/asset bridge) |

> **Downstream project custom `transition.prepare` / `call_method` targets**:
> Add explicit method names (never `'*'`) to `deploy/bot-permits.js` in your
> project and re-run `node deploy/seed-bots.js`.

---

## Manual Inspection & Verification via RPC

To verify a service's relay token status (admin auth required):

```bash
curl -X POST "$ROUTER_URL/jsonrpc" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"notification.token.status","params":{}}'
```

Expected response:

```json
{
  "hasToken": true,
  "sub": "system.notification",
  "expiresAt": 1767225600000,
  "ttlMs": 86399000,
  "needsRotation": false,
  "expired": false
}
```

If `hasToken: false` or `expired: true`, re-run `node deploy/seed-bots.js` (or
manually issue a token via `user.bot.issue.token { uid: "system.<service>" }`
and inject it with `<service>.token.set { token, expiresAt, sub: "system.<service>" }`).

---

## Emergency Revoke

If a service relay token is suspected leaked:

```bash
# 1. Clear the cached relay token on the service:
curl -X POST "$ROUTER_URL/jsonrpc" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"notification.token.clear","params":{}}'

# 2. Revoke all live Redis sessions for that bot (or suspend the bot via user.bot.suspend):
curl -X POST "$ROUTER_URL/jsonrpc" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"jsonrpc":"2.0","id":2,"method":"user.token.revoke","params":{"uid":"system.notification"}}'
```

Internal calls from that service will fail closed (`NO_TOKEN`) until a new
token is provisioned via `node deploy/seed-bots.js`.
