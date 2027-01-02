# Nexus Agent Bootstrap Runbook

How to register an AI agent in the Nexus control plane and wire it up so
it actually receives and responds to events.

This procedure is repeated each time a new agent is added to the system.

> Related: `docs/runbook/bot-bootstrap.md` (system bot accounts)
> Reference: `api/core/nexus/README.md §3`

---

## Prerequisites

- Solo dev stack is running (`bash deploy/dev.sh`)
- System bot accounts are bootstrapped (`system.nexus` token deployed)
- You can log in to portal/system as admin

---

## Step 1 — Create a bot account (Track 1 only)

If the agent is an **internal bot** (Track 1) that needs to make outbound
RPC calls through the Router, create a bot account first.

In **portal/system → Bot Accounts**, click **+ NEW BOT**:

| Field | Value |
|-------|-------|
| Service | Select the service hosting the agent |
| Description | What this bot is used for |

Then configure its permit (**PERMIT** button) to grant only the methods it
actually needs. `allow_all` is forbidden for bot accounts (§7.3).

Finally click **INJECT** to issue a token and deploy it to the service.

> Skip this step for Track 2 external agents — they manage their own tokens.

---

## Step 2 — Register the Agent in Nexus

In **portal/system → Nexus Agents**, click **+ NEW AGENT**:

| Field | Notes |
|-------|-------|
| Name | Human-readable display name |
| Authority Role | Bot account UID from Step 1 (`system.<name>`). **Enforced**: `create`/`update` pre-audits `data_fetchers` (+ `agent.decide` when `autorun` is set) against this bot's permit, and runtime calls run via `relay.callAs` under the token injected via `nexus.sentinel.token.set` (missing token aborts to DLQ without fallback) |
| Description | What this Sentinel does |
| Track | `internal` for host-embedded AI, `external` for external processes |
| Reachability | How events reach this Sentinel (see table below) |
| Webhook URL | Required if Reachability = `webhook` |
| Event Subscriptions | One stream key per line, e.g. `EVENT:WORKFLOW:STATUS` (dynamically discovered without restart) |

### Reachability modes

| Mode | Meaning | Needs BROADCAST? |
|------|---------|-----------------|
| `built-in` | Sentinel is embedded in a host service, triggered in-process | No |
| `polling` | Sentinel polls its notification inbox (`notification.inbox.list/ack`) | No |
| `webhook` | Events delivered to an HTTP endpoint via `gateway.webhook.send` | **Yes** |
| `sse` | **Unimplemented (fail-closed)**: rejected with `-32602` by `nexus.sentinel.broadcast` and `notification.config.set` | N/A (rejected) |

---

## Step 3 — Broadcast (`webhook` only)

If reachability is `webhook`, the Sentinel's delivery config must be
explicitly pushed to the notification service. Without this step, messages
are stored in the Sentinel's inbox but never actively delivered.

Click **BROADCAST** on the Sentinel row (or call `nexus.sentinel.broadcast`).

Expected result: `Delivery config pushed to notification (webhook)`

**Why this is a manual step:** BROADCAST writes to notification's config
store on behalf of nexus. Making it explicit keeps the cross-service
contract visible — it is not a hidden side effect of agent creation.
See `api/core/nexus/README.md §3` for the full rationale.

---

## Step 4 — Verify

Check the agent row in Nexus Agents:

- **Status**: `ACTIVE`
- **ONLINE** dot: lit if the agent has sent a heartbeat in the last 60 s

To confirm notification config was set:

```bash
curl -X POST $ROUTER/jsonrpc \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"notification.config.get\",\"params\":{\"targetId\":\"<agent_id>\"}}"
```

Expected for a webhook Sentinel (URL credentials are automatically redacted in the view):

```json
{
  "targetId": "<sentinel_id>",
  "rules": [{ "type": "*", "channel": "webhook", "params": { "url": "https://...", "urlFingerprint": "..." } }]
}
```

If `rules` is empty, BROADCAST did not complete — retry Step 3.

---

## Day-to-day

- **Update webhook URL / subscriptions / context in place**: call `nexus.sentinel.update` (preserves ID and history), then re-BROADCAST if `webhookUrl` changed.
- **Swap a Sentinel**: register new Sentinel → BROADCAST if needed → `nexus.sentinel.disable` old Sentinel. No code changes.
- **Disable / Re-enable**: click DISABLE (`nexus.sentinel.disable` clears `NEXUS:SUB` subscriptions and soft-drops the cached token; `nexus.sentinel.enable` re-activates).

---

## Emergency

If an agent is suspected of misbehaving, click **DISABLE** in the Nexus
Agents page. Event routing stops immediately. The agent's notification
inbox is preserved but no new messages will be delivered.

To fully remove: disable the agent, then delete its bot account in Bot
Accounts if one was provisioned.
