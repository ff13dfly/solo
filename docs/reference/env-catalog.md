# SOLO Environment Variable Catalog

> Machine-verified against `api/{router,library,core,apps,monolith-entry.js}` and `deploy/gen-entry.js` by `deploy/check-doc-drift.js`.
> Every `process.env.<NAME>` and `intFromEnv('<NAME>', ...)` read by production framework code MUST appear here so security/runtime gates are never undocumented.

## 1. Global Runtime, Network, Outbound Security & WAL (`router` / `library` / all services)

| Variable | Read By |
| :--- | :--- |
| `ADMINISTRATOR_SERVICE_URL` | `router` |
| `AUTH_ALLOW_LOCAL_BYPASS` | `library` |
| `BIND_ADDR` | `library` |
| `BODY_LIMIT` | `apps/storage, core/agent, core/gateway, router` |
| `CATEGORY_RPC_TIMEOUT_MS` | `library` |
| `CLOCK_TEST_MODE` | `library` |
| `DEBUG` | `apps/approval, apps/fulfillment, apps/planner, apps/storage, core/administrator, core/agent, core/gateway, core/ingress, core/mcp, core/nexus, core/notification, core/orchestrator, core/user, library, router` |
| `ENABLE_STATIC_ASSETS` | `router` |
| `EVENT_DEDUP_TTL_SEC` | `core/orchestrator, router` |
| `EVENT_MAX_DEPTH` | `router` |
| `EVENT_MAXLEN` | `router` |
| `EVENT_MAXLEN_OVERRIDES` | `router` |
| `LOG_DIR` | `core/ingress, core/orchestrator, library` |
| `MAX_ARRAY_LENGTH` | `router` |
| `MAX_STRING_LENGTH` | `router` |
| `NODE_ENV` | `apps/storage, core/agent` |
| `PARAM_VALIDATION` | `router` |
| `PORT` | `library` |
| `RATE_LIMIT_DISABLED` | `router` |
| `REDISEARCH_MAXPREFIXEXPANSIONS` | `library` |
| `REDIS_URL` | `apps/approval, apps/fulfillment, apps/planner, apps/storage, core/administrator, core/agent, core/gateway, core/ingress, core/mcp, core/nexus, core/notification, core/orchestrator, core/user, router` |
| `ROUTER_FORWARD_TIMEOUT_MS` | `router` |
| `ROUTER_PUBLIC_KEY` | `apps/approval, apps/fulfillment, apps/planner, apps/storage, core/administrator, core/agent, core/gateway, core/ingress, core/mcp, core/nexus, core/notification, core/orchestrator, core/user` |
| `ROUTER_TOKEN_MAX_AGE_MS` | `library` |
| `ROUTER_URL` | `apps/approval, apps/fulfillment, apps/planner, core/administrator, core/agent, core/gateway, core/ingress, core/mcp, core/nexus, core/notification, core/orchestrator, core/user, library` |
| `SERVICE_NAME` | `apps/approval, apps/fulfillment, apps/planner, apps/storage, core/administrator, core/agent, core/gateway, core/ingress, core/mcp, core/nexus, core/notification, core/orchestrator, core/user` |
| `SESSION_RENEW_CHECK_COOLDOWN_MS` | `router` |
| `SESSION_RENEW_MAX_CACHE_ENTRIES` | `router` |
| `SOLO_KEYPAIR_PATH` | `router` |
| `SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS` | `library` |
| `SOLO_OUTBOUND_TRUSTED_PEERS` | `library` |
| `SOLO_PASSWORD_PATH` | `router` |
| `SOLO_PEER_URL` | `apps/fulfillment, library` |
| `SOLO_SERVICE` | `monolith-entry.js` |
| `SOLO_SERVICES_JSON` | `deploy/gen-entry.js` |
| `SOLO_START_ALL` | `deploy/gen-entry.js` |
| `TASK_MAX_ATTEMPTS` | `router` |
| `TASK_MAX_TIMEOUT_MS` | `router` |
| `TASK_RETRY_BASE_MS` | `router` |
| `TASK_TIMEOUT_MS` | `router` |
| `TRUST_PROXY` | `router` |
| `UPLOAD_DIR` | `apps/storage, router` |
| `WAL_ARCHIVER` | `library` |
| `WAL_DISK_CHECK_MS` | `library` |
| `WAL_DISK_CRIT_MB` | `library` |
| `WAL_DISK_CRIT_PCT` | `library` |
| `WAL_DISK_WARN_MB` | `library` |
| `WAL_DISK_WARN_PCT` | `library` |
| `WAL_STREAM` | `library` |
| `WAL_STREAM_KEEP` | `library` |
| `WAL_STREAM_MAXLEN` | `library` |

## 2. AI Provider & Cross-Box Peer Inference (`core/agent`)

| Variable | Read By |
| :--- | :--- |
| `AI_PROVIDER` | `core/agent` |
| `BITEXING_API_KEY` | `core/agent` |
| `BITEXING_BASE_URL` | `core/agent` |
| `DASHSCOPE_API_KEY` | `core/agent` |
| `GEMINI_API_KEY` | `core/agent` |
| `GEMINI_BASE_URL` | `core/agent` |
| `GEMINI_IMAGE_TIMEOUT_MS` | `core/agent` |
| `GEMINI_PROXY` | `core/agent` |
| `HTTP_PROXY` | `core/agent` |
| `HTTPS_PROXY` | `core/agent` |
| `LOCAL_OSS_ENDPOINT` | `apps/storage, core/agent` |
| `LOCAL_OSS_OUTWARD_ORIGIN` | `apps/storage, core/agent` |
| `NO_PROXY` | `core/agent` |
| `OLLAMA_BASE_URL` | `core/agent` |
| `OLLAMA_KEEP_ALIVE` | `core/agent` |
| `OLLAMA_MODEL` | `core/agent` |
| `OLLAMA_THINK` | `core/agent` |
| `OLLAMA_TIMEOUT_MS` | `core/agent` |
| `OPENAI_API_KEY` | `core/agent` |
| `OPENAI_BASE_URL` | `core/agent` |
| `OPENAI_JSON_MODE` | `core/agent` |
| `QWEN_CHAT_MODEL` | `core/agent` |
| `QWEN_TIMEOUT_MS` | `core/agent` |
| `QWEN_VL_MODEL` | `core/agent` |
| `REDIS_CAPABILITY_KEY` | `core/agent` |
| `REMOVE_BG_API_KEY` | `core/agent` |
| `SOLO_AGENT_PEER_API_KEY` | `core/agent` |
| `SOLO_AGENT_PEER_MODEL` | `core/agent` |
| `SOLO_AGENT_PEER_PASSWORD` | `core/agent` |
| `SOLO_AGENT_PEER_TIMEOUT_MS` | `core/agent` |
| `SOLO_AGENT_PEER_TOKEN` | `core/agent` |
| `SOLO_AGENT_PEER_URL` | `core/agent` |
| `SOLO_AGENT_PEER_USER` | `core/agent` |
| `STORAGE_PUBLIC_BASE_URL` | `core/agent` |

## 3. Outbound Channels & Inbound Webhooks (`core/gateway` / `core/ingress` / `core/notification`)

| Variable | Read By |
| :--- | :--- |
| `EMAIL_API_KEY` | `core/gateway` |
| `EMAIL_API_PROVIDER` | `core/gateway` |
| `EMAIL_API_URL` | `core/gateway` |
| `EMAIL_CHANNEL` | `core/gateway` |
| `EMAIL_FROM` | `core/gateway` |
| `EMAIL_SMTP_HOST` | `core/gateway` |
| `EMAIL_SMTP_OPTIONS` | `core/gateway` |
| `EMAIL_SMTP_PASS` | `core/gateway` |
| `EMAIL_SMTP_PORT` | `core/gateway` |
| `EMAIL_SMTP_SECURE` | `core/gateway` |
| `EMAIL_SMTP_USER` | `core/gateway` |
| `GATEWAY_ALLOW_INSECURE_IMAP` | `core/gateway` |
| `GATEWAY_ALLOW_LOCAL_ATTACHMENTS` | `core/gateway` |
| `GATEWAY_ALLOW_LOCAL_IMAP` | `core/gateway` |
| `GATEWAY_ATTACH_MAX_BYTES` | `core/gateway` |
| `GATEWAY_ATTACH_MAX_COUNT` | `core/gateway` |
| `GATEWAY_SECRET_KEY` | `core/gateway` |
| `GATEWAY_STRICT_VARIABLES` | `core/gateway` |
| `INGRESS_MAX_FEDERATION_HOPS` | `core/ingress` |
| `INGRESS_REVIEW_MAXLEN` | `core/ingress` |
| `NOTIFICATION_DEDUP_TTL_SEC` | `core/notification` |
| `NOTIFICATION_DLQ_ALERT_SCAN_MS` | `core/notification` |
| `NOTIFICATION_DLQ_ALERT_THRESHOLD` | `core/notification` |
| `NOTIFICATION_DLQ_MAXLEN` | `core/notification` |
| `NOTIFICATION_WORKER` | `core/notification` |
| `OPS_INBOX` | `core/ingress, core/notification, core/orchestrator` |
| `REMOVEBG_API_KEY` | `core/gateway` |
| `RMBG_LOCAL_URL` | `core/gateway` |
| `SMS_ALIYUN_ENDPOINT` | `core/gateway` |
| `SMS_ALIYUN_KEY_ID` | `core/gateway` |
| `SMS_ALIYUN_KEY_SECRET` | `core/gateway` |
| `SMS_ALIYUN_SIGN_NAME` | `core/gateway` |
| `SMS_CHANNEL` | `core/gateway` |
| `SMS_TWILIO_FROM` | `core/gateway` |
| `SMS_TWILIO_SID` | `core/gateway` |
| `SMS_TWILIO_TOKEN` | `core/gateway` |
| `WEBHOOK_ALLOW_LOOPBACK` | `core/gateway` |

## 4. Event Bus, Cron Scheduler, MCP & Workflow Orchestrator (`core/nexus` / `core/orchestrator` / `core/mcp`)

| Variable | Read By |
| :--- | :--- |
| `NEXUS_CONSUMER` | `core/nexus` |
| `NEXUS_CONSUMER_BLOCK_MS` | `core/nexus` |
| `NEXUS_CONSUMER_NAME` | `core/nexus` |
| `NEXUS_DLQ_MAXLEN` | `core/nexus` |
| `NEXUS_EMIT_GUARD_TTL_SEC` | `core/nexus` |
| `NEXUS_FETCHER_TIMEOUT_MS` | `core/nexus` |
| `NEXUS_MAX_DELIVERIES` | `core/nexus` |
| `NEXUS_RETRY_BASE_MS` | `core/nexus` |
| `NEXUS_RETRY_MAX_MS` | `core/nexus` |
| `NEXUS_SCHEDULER` | `core/nexus` |
| `NEXUS_SCHEDULER_TICK_MS` | `core/nexus` |
| `ORCH_BOT_UID` | `core/orchestrator` |
| `ORCH_CONSUMER_NAME` | `core/orchestrator` |
| `ORCH_CONSUMER_STREAMS` | `core/orchestrator` |
| `ORCH_EVENT_PARK_BATCH` | `core/orchestrator` |
| `ORCH_EVENT_PARK_MAXLEN` | `core/orchestrator` |
| `ORCH_EVENT_PARK_TTL_MS` | `core/orchestrator` |
| `ORCH_MATCHER` | `core/orchestrator` |
| `ORCH_WORKER` | `core/orchestrator` |
| `ORCHESTRATOR_DLQ_MAXLEN` | `core/orchestrator` |
| `RUN_COMPENSATION_MAX_ATTEMPTS` | `core/orchestrator` |
| `RUN_MAX_COOLING_DEFERS` | `core/orchestrator` |
| `RUN_MAX_REVIVES` | `core/orchestrator` |
| `RUN_STALL_MS` | `core/orchestrator` |
| `RUN_STALL_SCAN_MS` | `core/orchestrator` |
| `WORKFLOW_PENDING_CAP` | `core/orchestrator` |
| `WORKFLOW_SUBMIT_MAX_PER_HOUR` | `core/orchestrator` |
| `WORKFLOW_SUBMIT_WINDOW_SEC` | `core/orchestrator` |

## 5. Accounts, Admin & Governance (`core/user` / `core/administrator` / `apps/approval`)

| Variable | Read By |
| :--- | :--- |
| `APPROVAL_COOLING_MS_HIGH` | `core/orchestrator` |
| `APPROVAL_GATE_EXPIRY_SEC` | `apps/approval, core/orchestrator` |
| `APPROVAL_GATE_REQUIRED_SIGNERS` | `apps/approval` |
| `APPROVAL_REQUIRED_SIGNERS_HIGH` | `core/orchestrator` |
| `DEFAULT_ITERATIONS` | `core/user` |
| `DEFAULT_LANG` | `core/user` |
| `PAGE_SIZE` | `core/user` |
| `PASSPORT_DEFAULT_BOT` | `core/user` |
| `PASSPORT_DEFAULT_BOT_BYAPP` | `core/user` |
| `PASSPORT_DEFAULT_ROLE` | `core/user` |
| `PASSPORT_DEFAULT_ROLE_BYAPP` | `core/user` |
| `PASSPORT_ISSUANCE` | `core/user` |
| `PASSPORT_ISSUANCE_BYAPP` | `core/user` |
| `PASSPORT_OTP_ECHO` | `core/user` |
| `PASSPORT_OTP_REQUEST_MAX` | `core/user` |
| `PASSPORT_OTP_REQUEST_WINDOW_SEC` | `core/user` |
| `PASSPORT_OTP_SMS_TEMPLATE_ID` | `core/user` |
| `PASSPORT_OWNER_FIELD` | `core/user` |
| `SIGN_RATE_LIMIT` | `core/user` |
| `SIGN_RATE_WINDOW_SEC` | `core/user` |

## 6. Fulfillment Engine & CAS Storage / Local-OSS (`apps/fulfillment` / `apps/storage` / `apps/planner`)

| Variable | Read By |
| :--- | :--- |
| `ASSET_ID_LENGTH` | `apps/storage, library` |
| `ASSETS_PUBLIC_PATH` | `apps/storage` |
| `FULFILLMENT_DELAY_TICK_MS` | `apps/fulfillment` |
| `FULFILLMENT_ID_PREFIX` | `apps/fulfillment` |
| `FULFILLMENT_REAP_INTERVAL_MS` | `apps/fulfillment` |
| `LOCAL_OSS_BUCKET` | `apps/storage` |
| `LOCAL_OSS_IN_PROCESS` | `apps/storage` |
| `LOCAL_OSS_MAX_IMAGE_DIM` | `apps/storage` |
| `LOCAL_OSS_MOUNT_PATH` | `apps/storage` |
| `LOCAL_OSS_PUBLIC_BASE` | `apps/storage` |
| `LOCAL_OSS_PUBLIC_CACHE_CONTROL` | `apps/storage` |
| `LOCAL_OSS_PUBLIC_READ` | `apps/storage` |
| `LOCAL_OSS_ROOT` | `apps/storage` |
| `LOCAL_OSS_SECRET` | `apps/storage` |
| `LOCAL_OSS_THUMB_CACHE` | `apps/storage` |
| `LOCAL_OSS_THUMB_CACHE_MAX_ENTRIES` | `apps/storage` |
| `LOCAL_OSS_THUMB_CACHE_MAX_MB` | `apps/storage` |
| `OSS_BUCKET` | `apps/storage` |
| `OSS_CDN_BASE` | `apps/storage` |
| `OSS_ENDPOINT` | `apps/storage` |
| `OSS_KEY_ID` | `apps/storage` |
| `OSS_KEY_SECRET` | `apps/storage` |
| `OSS_REGION` | `apps/storage` |
| `OSS_SECURE` | `apps/storage` |
| `STORAGE_ACCESS` | `apps/storage` |
| `STORAGE_ALLOW_INTERNAL_EXTERNAL_URL` | `apps/storage` |
| `STORAGE_DEFAULT_VISIBILITY` | `apps/storage` |
| `STORAGE_MAX_DIRECT_BYTES` | `apps/storage` |
| `STORAGE_PROVIDER` | `apps/storage` |
| `STORAGE_REAP_INTERVAL_MS` | `apps/storage` |
| `STORAGE_ROUTE_SECRET` | `apps/storage` |
| `STORAGE_SIGNED_URL_TTL` | `apps/storage` |
| `STORAGE_THUMBNAIL_MODE` | `apps/storage` |
| `THUMBNAILS_AUTO` | `apps/storage` |
| `THUMBNAILS_ENABLED` | `apps/storage` |
