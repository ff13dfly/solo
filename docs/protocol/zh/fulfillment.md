# 履约生命周期协议 (Fulfillment Lifecycle Protocol)

> [!NOTE]
> **实现状态：🟢 v1.8 核心、跨栈 RPA 协同与声明式收敛原语已全部落地。**
> - **🟢 已生产可用（v1.0–v1.7）**：声明式状态机、Profile 投稿审批与完整性锁（`approvedDigest`）、JsonLogic 条件与 `meta_fields[].source` 自动补拉、反静默假成功证据门禁（`evidence`）、`_tasks` 与 Action 级声明式延迟（`delayMs` / `notBefore`）、声明式跨栈异步委托（`peer_rpc_with_callback` 含 `resultMetaKey` / `onError`）、批量工单扇入屏障（`fulfillment.barrier.*`）、乐观并发锁（`expectedTransitionId`）、状态停留超时自愈（`stateTtls` + `reap`）、任意态人工协办断点栈（`suspend` + `resume`）、一次性安全回调令牌（`token.issue` + `callback`）及来源幂等创建（`idempotent`）。
> - **🟢 v1.8 新增声明式收敛原语（已实现，全部 opt-in）**：① 动作级不可逆副作用锁 `once` / `onceKey`（含 `override.replayOnce`）与 `kind: "barrier_checkin"`；② `profile.stateGuards`（业务终态 `terminal` 与不可重入 `nonRepeatable`，条件纳入审批摘要；`state_meta.group` 仅作 UI 聚合）；③ `transition.prepare`（规则选定后的幂等前置准备与零落盘瞬态键 `transientKeys`）；④ `profile.concurrency`（`activeKey` 活跃单防重 + 跨 Profile 物理共享资源车道 `lane`）；⑤ `profile.assistPolicy`（确定性挂起分诊 + 引擎自管防篡改计数器 + `resumeEvent` 有界续跑；AI 诊断仍走 nexus 哨兵）。
> - **🟡 远期草案**：§6.2 通用 `ai_hooks` 与 `type: "workflow"` 编排器直调。示例中的 erp/sale/commodity/company 等为业务举例，SOLO 本身不含这些业务服务。

---

> **协议版本**: 1.8.0
> **状态**: 🟢 v1.0–v1.8 已实现（v1.8 原语全部 opt-in，向后兼容）
> **作者**: Antigravity & Fuu & Claude

---

## 1. 简介

### 1.1 设计目标
本协议定义了 SOLO·AI 系统中通用的"生命周期引擎"规范。它将具体的业务流程从硬编码中解耦，通过声明式的状态机和逻辑规则（JsonLogic）驱动业务流转。

| 目标 | 说明 |
|------|------|
| **领域无关** | 兼容贸易订单、售后服务、任务管理等任何具备状态的实体 |
| **逻辑驱动** | 使用 JsonLogic 定义状态切换条件和参数映射 |
| **异步任务集成** | 通过 `_tasks` 或 `orchestrator` 触发跨服务协同 |
| **长周期协同** | 跨天/跨周的等待由状态机持久化承担，编排器只处理状态切换瞬间的短促执行 |
| **审计追溯** | 强制记录完整的状态变更历史（History） |

---

## 2. 核心数据结构

### 2.1 履约实例 (Fulfillment Instance)
存储在微服务中的状态快照（由 `library/entity.js` 持久化于 `FULFILLMENT:INSTANCE:{id}`，支持 `$owner` 行级租户隔离）。

```json
{
  "id": "FL-20260311-001",
  "sourceId": "ORD-123",
  "profileId": "standard_trade",
  "state": "DEPOSIT_PENDING",
  "prevState": "DRAFT",
  "stateChangedAt": 1741660462000,
  "createdAt": 1741660412000,
  "createdBy": "uid-admin",
  "meta": {
    "payment_status": "PENDING"
  },
  "suspension": null,
  "pending_callbacks": [
    {
      "tokenId": "cbt_9f8a7b6c5d4e",
      "allowedEvents": ["payment_received", "payment_failed"],
      "expectedTransitionId": "FL-20260311-001-T1",
      "createdAt": 1741660462000,
      "expiresAt": 1741664062000
    }
  ],
  "history": [
    {
      "transition_id": "FL-20260311-001-T0",
      "state": "DRAFT",
      "event": null,
      "reason": "CREATED",
      "user": "uid-admin",
      "stamp": 1741660412000
    },
    {
      "transition_id": "FL-20260311-001-T1",
      "state": "DEPOSIT_PENDING",
      "event": "order_submitted",
      "meta_update": { "payment_status": "PENDING" },
      "user": "uid-admin",
      "stamp": 1741660462000
    }
  ]
}
```

**`pending_callbacks` 字段说明（由 `fulfillment.instance.token.issue` 签发维护，单实例上限 16 条）：**

| 字段 | 类型 | 说明 |
|------|------|------|
| `tokenId` | string | 回调令牌公开标识（`cbt_<12-hex>`），明文 `flcb_...` 仅在签发时返回一次，Redis `FULFILLMENT:CBTOKEN:<sha256>` 仅存哈希与 `issuedBy` |
| `allowedEvents` | string[] | 允许该令牌触发的 `transition.event` 白名单 |
| `expectedTransitionId` | string\|null | 绑定的乐观锁轮次 ID（实例若已离开该轮次则回调自动失效；`suspend → resume` 自动重绑新轮次） |
| `createdAt` | number | 签发时间戳（epoch ms） |
| `expiresAt` | number | 过期时间戳（epoch ms） |
| `dispatchAmbiguous` | boolean? | `peer_rpc_with_callback` 遇不确定网络/网关超时而保留在途令牌时标为 `true` |

**`suspension` 字段说明（仅在 `fulfillment.instance.suspend` 挂起于 `ASSIST_REQUIRED` 期间非空，`resume` 后清空为 `null`）：**

| 字段 | 类型 | 说明 |
|------|------|------|
| `blockedState` | string | 挂起前所处的业务状态（`resume` 时原路恢复至此状态） |
| `prevStateBeforeSuspend` | string\|null | 挂起前的 `prevState` |
| `suspendedTransitionId` | string | 挂起时刻的 `transition_id` |
| `reason` | string | 人工可读挂起原因（如验证码、扫码登录、DOM 漂移） |
| `reasonCode` | string | 结构化原因码（如 `CAPTCHA`、`OTP_REQUIRED`、`DOM_DRIFT`、`MANUAL_INTERVENTION`） |
| `checkpoint` | object\|null | RPA 断点上下文（如 `{ step, cursor, pageUrl }`） |
| `aiSuggestion` | string\|null | 给人工协办员的排障建议 |
| `suspendedAt` | number | 挂起时间戳（epoch ms） |
| `suspendedBy` | string\|null | 触发挂起的主体 uid |

**`history` 字段说明：**

| 字段 | 类型 | 说明 |
|------|------|------|
| `transition_id` | string | 实例内单调递增的跃迁序号（如 `FL-xxx-T0`、`FL-xxx-T1`），用于 `_tasks` 幂等键派生与 `expectedTransitionId` 乐观并发锁 |
| `state` | string | 进入该记录时的目标状态 |
| `event` | string\|null | 触发本次状态变更的事件名（初始创建为 `null`，协办挂起为 `assist_requested`，恢复为 `resume`） |
| `reason` | string? | 初始创建（`CREATED`）、超时收割（`TIMEOUT` 或自定义）、强推（`override`）、挂起（`suspend`）的原因说明 |
| `resolution` | string? | `resume` 恢复时记录的人工排障结论 |
| `forced` | boolean? | `fulfillment.instance.override` 管理员强制跳过条件推进时标记为 `true` |
| `reaped` | boolean? | `fulfillment.instance.reap` 超时自动收割推进时标记为 `true` |
| `meta_update` | object? | 本次跃迁随 `metaUpdate` 传入的增量快照（已递归剔除 `callbackToken` 等敏感键），供事后审计回放当跳守卫输入 |
| `user` | string | 操作者 uid（经 `fulfillment.instance.callback` 推进时记为 `"callback:cbt_..."`） |
| `stamp` | number | Unix 时间戳（毫秒） |

### 2.2 履约配置模板 (Fulfillment Profile)
定义合法的状态切换、触发事件、证据完整性门禁、状态停留超时与关联动作。Profile 是声明式配置，不含任何业务逻辑代码。

```json
{
  "id": "standard_trade",
  "name": "标准业务履约",
  "status": "ACTIVE",
  "meta_fields": [
    { "key": "payment_status", "label": "支付状态", "type": "string" },
    { "key": "amount_received", "label": "已收金额", "type": "number" },
    { "key": "deposit_required", "label": "应付订金", "type": "number" },
    { "key": "receipt_url", "label": "水单凭证链接", "type": "string" }
  ],
  "stateTtls": {
    "DEPOSIT_PENDING": {
      "ttlMs": 86400000,
      "event": "deposit_timeout",
      "reason": "TIMEOUT"
    }
  },
  "transitions": [
    {
      "event": "payment_received",
      "from": "DEPOSIT_PENDING",
      "to": "DEPOSIT_CONFIRMED",
      "condition": {
        "and": [
          { "==": [{ "var": "instance.meta.payment_status" }, "SUCCESS"] },
          { ">=": [{ "var": "instance.meta.amount_received" }, { "var": "instance.meta.deposit_required" }] }
        ]
      },
      "evidence": {
        "requiredFields": ["receipt_url", "amount_received"],
        "rejectMasked": true,
        "rejectLoopbackUrls": true,
        "minBytes": { "receipt_url": 12 }
      },
      "actions": [
        {
          "type": "task",
          "service": "notification",
          "method": "notification.send",
          "params": {
            "targetId": "ops",
            "type": "fulfillment.deposit_confirmed",
            "title": "订金已确认",
            "instanceId": { "var": "instance.id" },
            "sourceId": { "var": "instance.sourceId" }
          }
        }
      ]
    },
    {
      "event": "deposit_timeout",
      "from": "DEPOSIT_PENDING",
      "to": "CANCELLED"
    }
  ]
}
```

**`transition` 字段说明：**

| 字段 | 必填 | 说明 |
|------|------|------|
| `event` | 是 | 触发本次切换的事件名，同一 `(from, to)` 可有多个 event；同一 `(event, from)` 可有多条带不同 `condition` 的分支（按顺序取第一条满足条件的规则） |
| `from` | 是 | 来源状态（支持 `'*'` 通配非终态来源，默认不可从内置终态 `COMPLETED`/`CANCELLED` 复活，除非管理员 `override`） |
| `to` | 是 | 目标状态（由引擎根据命中规则派生，调用方从不传目标状态；受 `stateGuards[to].nonRepeatable` 约束，见 §2.2.1） |
| `prepare` | 否 | **前置准备算子**（`v1.8`）：规则选定后、证据门禁前，在实例锁内调用本栈幂等准备方法；输出只供 `evidence` 与 `actions` 消费，瞬态键不落盘（见 §2.2.2） |
| `condition` | 否 | JsonLogic 条件，缺省则无条件允许；数值比较（`<`/`<=`/`>`/`>=`）遇缺失字段（`undefined`/`null`/`""`）一律 fail-closed 判假 |
| `evidence` | 否 | **反静默假成功证据门禁**（`v1.3.3`）：在状态落定前校验 `instance.meta` 证据完整性（见下方 `evidence` 字段表） |
| `actions` | 否 | 切换成功后发射的动作列表（见下方 Action 类型） |

**`transition.evidence` 证据门禁字段说明（`v1.3.3` 已实现，静态由 Lint 规则 9a 校验）：**

| 字段 | 类型 | 说明 |
|------|------|------|
| `requiredFields` | `string[]` | 必填的 `instance.meta` 点分路径列表；值不得为 `undefined`/`null`/空白串/空数组 `[]`/空对象 `{}`/`NaN`/函数，且严禁命中 `__proto__`/`constructor`/`prototype` |
| `rejectMasked` | `boolean` | 为 `true` 时递归扫描证据字符串，拦截 `****`、`••••`、`[REDACTED]`、`138****1234` 等脱敏掩码乱码 |
| `rejectLoopbackUrls` | `boolean` | 为 `true` 时拦截指向 `localhost`、`127.0.0.0/8`、`0.0.0.0/8`、`::1`、`::`、`[::ffff:127.x.x.x]`（含十六进制 `[::ffff:7f00:1]`）及 `.local`/`.localhost` 的死链 URL |
| `minRows` | `Record<path, number>` | 指定数组字段的最小行数（如 `{ "items": 1 }` 防空表回执伪装成功） |
| `minBytes` | `Record<path, number>` | 指定字符串/对象字段的最小 UTF-8 字节数 |

**`profile.stateTtls` 状态停留超时配置说明（`v1.3.3` 已实现，静态由 Lint 规则 8 校验）：**

| 字段 | 类型 | 说明 |
|------|------|------|
| `stateTtls[STATE].ttlMs` | `number` | 允许在该状态停留的最大毫秒数（正数） |
| `stateTtls[STATE].event` | `string` | 超时后自动触发的 `transition.event`（必须在该状态出发的 `transitions` 中真实存在） |
| `stateTtls[STATE].reason` | `string?` | 写入 `history[].reason` 与 `meta.timeout_reason` 的原因码（默认 `'TIMEOUT'`） |

**Action 类型说明：**

| `type` / `kind` | 说明 | 实现状态 |
|--------|------|----------|
| `task`（默认） | 通过 `_tasks` 交 Router 异步派发单个本栈 RPC（自动注入 `idempotency_key: "{transition_id}:A{idx}"`） | 🟢 已实现 |
| `peer_rpc_with_callback` | 声明式跨栈异步委托：引擎在状态落盘时自动签发绑定当前 `transition_id` 的单次 `flcb_...` 回调令牌，经 `library/peer-relay` 向对端 SOLO 栈（如 `steward.bridge.dispatch`）投递并注入 `upstream.callbackToken` | 🟢 已实现 |
| `barrier_checkin` | 声明式批次屏障打卡：状态提交后由引擎进程内按实例冻结的 `$owner` 作用域幂等调用 `barrier.checkin`，齐套时唯一一次触发 `onSettled` | 🟢 已实现（`v1.8`） |
| `workflow` | 调用编排器执行多步 workflow，支持 `on_complete` 回调 | 🟡 草案·未实现（当前统一通过 `type: "task"` 或 `EVENT:FULFILLMENT:TRANSITIONED` 事件触发编排器） |

**`type: "task"` 专属字段：**

| 字段 | 说明 |
|------|------|
| `service` | 目标服务名（须在 Router `setting.task` 白名单中授权 `allowFrom: ['fulfillment']`） |
| `method` | 完整 RPC 方法名（如 `notification.send`；`_tasks` 与静态 Lint 规则 4 均要求写带服务前缀的完整名） |
| `params` | 调用参数，支持 JsonLogic 变量注入（`var`、`cat`、`+`） |
| `timeoutMs` | 可选（`1000..120000` 毫秒整数，默认 `5000`，亦可由目标方法自省表 `taskTimeoutMs` 或 Router `TASK_TIMEOUT_MS` 配置）。Router 派发 `_tasks` 时签入 `req.context === 'task'`，并检查响应体 `resp.data?.error`：确定性协议/鉴权/参数拒单不重试，直接写入 `ERROR:QUEUE:router`（`code: 'TASK_RPC_REJECTED'`）；瞬态故障退避重试后写入 `TASK_ERROR` |
| `delayMs` / `notBefore` | 可选（同时适用于 `type: "task"` 与 `kind: "peer_rpc_with_callback"`）。`delayMs` 支持 `0..7d` 毫秒常量或 JsonLogic 表达式（如 `{ "var": "instance.meta.cooldownMs" }`），`notBefore` 支持绝对时间戳或 JsonLogic 表达式（如推迟至次日 `08:05 CST` 开窗执行）。当有效延迟 `> 0` 时，动作进入持久化 `FULFILLMENT:DELAYED` 有序集并绑定当前 `transition_id`，由服务内置 `FULFILLMENT_DELAY_TICK_MS` 定时器（须先供给 `system.fulfillment` relay token）或管理员/服务 Bot 显式调用 `fulfillment.instance.flush({ limit?, dryRun? })` 排空派发：冷却期间若实例被 `cancel`、`suspend` 或推进至下一跳，到期时自动静默丢弃（零孤儿回调）；延迟 `peer_rpc_with_callback` 在实际到期派发刻才签发新鲜 `flcb_` 令牌；`stateTtls` 超时扫描（`reap`）自动豁免合法延迟等待期并以实际发射时刻起算 `ttlMs` |

**`kind: "peer_rpc_with_callback"` 专属字段：**

| 字段 | 说明 |
|------|------|
| `peer` / `endpoint` | 对端 SOLO 栈标识（映射环境变量 `SOLO_PEER_<PEER>_URL` 或 `config.peers[peer]`）或显式 JSON-RPC 端点 URL |
| `method` | 对端 RPC 方法名（如 `steward.bridge.dispatch`） |
| `callback.allowedEvents` | 必填非空数组，允许对端回调触发的 `transition.event` 白名单（Lint 强制核验这些事件在目标态 `to` 下有定义） |
| `callback.ttlMs` | 可选，回调令牌有效期（毫秒，默认 60 分钟，上限 7 天） |
| `paramsFromMeta` | 可选，从 `instance.meta[paramsFromMeta]` 读取业务派单参数并与 `params` 合并，在顶层自动注入 `idempotencyKey`（注：SOLO Router `validateParams` 仅校验已声明参数而不拒绝额外字段；对端方法若需幂等应在 `introspection.js` 中显式声明 `idempotencyKey`，未声明则会被安全忽略）与 `upstream: { instanceId, profileId, sourceId, transitionId, expectedTransitionId, callbackToken, tokenId, allowedEvents, expiresAt, callbackUrl }` |
| `resultMetaKey` | 可选，合法非敏感字段名。投递成功时将对端返回值（经 `stripSensitiveMeta` 脱敏）原子写回 `instance.meta[resultMetaKey]`（如保存 Steward `bridgeId`/`jobId`）；投递失败时写入 `{ ok: false, error }` |
| `onError` | 可选，`{ event?: string, metaKey?: string, reasonCode?: string }`。当对端 `endpoint` 未配置、命中**确定性拒绝**（如 `-32600..-32604`、`-32000..-32029`、`ECONNREFUSED`/TLS/鉴权失败）或显式配置了 `onError.event` 跳变时，引擎立即作废并清理刚签发的 `flcb_` 令牌，将脱敏 `{ method, endpoint, code, message, at }` 写入 `meta[metaKey]`，并在当前跃迁锁内携带 `expectedTransitionId` 自动触发 `onError.event`（支持填 Profile 中从目标态出发的事件名，或填内置 `'suspend'` 直接断点挂起至 `ASSIST_REQUIRED`）。**不确定超时保留（`v1.4.2+`）**：当未配置 `onError.event` 且对端返回不确定网络/网关超时（如 `-32099`、HTTP `408`/`502`/`503`/`504`、`ETIMEDOUT`/`ECONNRESET`）时，引擎**保留**在途 `flcb_` 令牌并标记 `pending_callbacks[].dispatchAmbiguous = true`，防止对端实际已受理而稍后回调被误判失效。此外，含该类动作的 `transition` 响应会附带 `_peerDispatch: [{ actionIndex, method, ok, result?, error? }]` 供调用方即时观测 |

**`kind: "barrier_checkin"` 专属字段（`v1.8` 已实现）：**

| 字段 | 说明 |
|------|------|
| `barrierKey` | 必填。汇聚屏障键（字符串常量或 JsonLogic，如 `{ "var": "instance.meta.batchBarrierKey" }`）。求值为空且 `skipIfEmpty !== false` 时静默跳过，使同一份 Profile 同时兼容单笔直跑与批量扇出 |
| `itemId` | 可选，打卡子项标识（默认 `instance.id`） |
| `outcome` | `'DONE'`（默认）\| `'FAILED'` \| `'SKIPPED'` |
| `result` | 可选，写入 `barrier.items[itemId].result` 的摘要（按 §3.2 `actions.params` 规则求值，经 `stripSensitiveMeta` 脱敏） |
| `skipIfEmpty` | 可选布尔值（默认 `true`） |

执行语义：
- **作用域取实例而非调用方**：屏障键按**实例创建时冻结的 `$owner` 作用域**派生，而不是按本次推进的调用方派生。`flcb_` 回调、`reap` 超时收割、延迟动作到期等无调用方 owner 的路径，也能命中正确的屏障；跨作用域的屏障一律视为不存在。
- **进程内直调，不走 `_tasks`**：状态提交成功后，由引擎在进程内直接调用 `barrier.checkin`，不经过 Router `_tasks` 白名单。按 `(barrierKey, itemId)` 幂等，重复打卡无副作用。
- **失败语义**：打卡异常不回滚已提交的状态，错误写入引擎自管字段 `instance.barrierCheckins[]`（调用方不可写），由 `fulfillment.barrier.reap` 的超时分支兜底。

**通用动作字段 `once` / `onceKey`（`v1.8` 已实现，适用于 `task` 与 `peer_rpc_with_callback`）：**

用于把不可逆副作用（如向税局提交蓝票、正式打款、正式发布）锁成**每个实例至多发射一次**。锁加在动作上，而不是加在状态上：同状态自环（如 `EXECUTING_TASK → EXECUTING_TASK` 的重派事件）照样会被拦住。

| 字段 | 类型 | 说明 |
|------|------|------|
| `once` | `boolean?` | 为 `true` 时，引擎在提交跃迁的同一 CAS 事务内，把该动作的 `onceKey` 登记到引擎自管字段 `instance.firedOnce`（调用方不可写）。此后任何跃迁只要命中带同一 `onceKey` 的动作，**整条跃迁被拒绝**（错误码 `-32602`，`data.reason = 'ONCE_ACTION_ALREADY_FIRED'`），状态不变 |
| `onceKey` | `string?` | 可选，显式指定幂等锁键（`/^[a-z][a-z0-9_]{0,63}$/`）。默认 `"{event}:{from}:A{idx}"`。多条跃迁共享同一不可逆副作用时（如 `pack_ready` 与 `retry_submit` 都会提交税局），应声明相同的 `onceKey`（如 `tax_submit`） |

- 登记发生在**状态提交时**，而不是投递成功时：宁可投递失败后由人工核实，也绝不自动重放不可逆写操作。
- 管理员 `override` 默认同样受 `once` 约束；只有显式传入 `replayOnce: true` 且附 `reason`，才可重放。该次跃迁写入 `history[].forced` 与 `history[].replayOnce`，永久可审计。

#### 2.2.1 状态守卫与业务终态 (`profile.stateGuards`，`v1.8` 已实现)

`stateGuards` 是**可执行块**，纳入审批摘要（`approvedDigest`），改动即触发回审。`state_meta` 仍然只是 UI 展示块（`label` / `group` / 展示用 `terminal`），**不纳入摘要、不影响引擎行为**。

```json
"stateGuards": {
  "FAILED":        { "terminal": true },
  "C1_TAX_SUBMIT": { "nonRepeatable": true }
},
"state_meta": {
  "C1_TAX_SUBMIT": {
    "label": { "zh": "税局蓝票开具提交", "en": "Tax Submit" },
    "group": { "key": "EXECUTING", "label": { "zh": "执行开票中", "en": "Executing" } }
  }
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `stateGuards[S].terminal` | `boolean?` | 声明业务终态（引擎内置终态只有 `COMPLETED` / `CANCELLED`）。**仅被 v1.8 新原语消费**：释放 `concurrency.activeKey` 与车道租约、终止 `assistPolicy` 调度。存量行为（`'*'` 通配禁止复活、终态吊销回调令牌）保持只认内置终态，确保未声明新原语的 Profile 行为零变化 |
| `stateGuards[S].nonRepeatable` | `boolean?` | 实例 `history` 中一旦进入过 `S`，此后任何**从其他状态**进入 `S` 的跃迁（含 `callback`、`reap`）都会被拒绝（错误码 `-32602`，`data.reason = 'NON_REPEATABLE_STATE'`）。**豁免**：① `resume` / 解除 `hold` 原路恢复到 `S`；② `S → S` 自环（自环上的不可逆副作用由动作级 `once` 约束）。管理员 `override` 必须附 `reason`，并记入 `history[].forced` |
| `state_meta[S].group` | `string \| { key, label }` | 仅用于 UI 宏观阶段聚合。底层状态可以拆细，各自绑定 `evidence`、`stateTtls` 与 `stateGuards`，前端进度条按 `group` 聚合展示，避免在单一状态内嵌套二级 `meta.phase` 状态机 |

#### 2.2.2 跃迁前置准备算子 (`transition.prepare`，`v1.8` 已实现)

用于在派单前同步计算参数，或封装一次性加密凭据（如节点公钥 `sealedInputs`），替代业务仓自建的串行锁与二级 phase 分发器。

```json
{
  "event": "pack_ready",
  "from": "B_PACKING",
  "to": "C1_TAX_SUBMIT",
  "prepare": {
    "service": "company",
    "method": "company.invoice.prepare",
    "params": { "instanceId": { "var": "instance.id" } },
    "timeoutMs": 5000,
    "transientKeys": ["pendingDispatch"],
    "onError": { "event": "suspend", "reasonCode": "PREPARE_FAILED", "metaKey": "prepareError" }
  },
  "actions": [
    {
      "kind": "peer_rpc_with_callback",
      "peer": "steward",
      "method": "steward.bridge.dispatch",
      "paramsFromMeta": "pendingDispatch",
      "once": true,
      "onceKey": "tax_submit",
      "resultMetaKey": "activeBridge",
      "onError": { "event": "suspend", "reasonCode": "BRIDGE_DISPATCH_FAILED" },
      "callback": { "allowedEvents": ["tax_submitted_ok", "assist_requested", "execution_failed"] }
    }
  ]
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `service` / `method` / `params` | — | 本栈准备方法（`params` 按 §3.2 规则求值） |
| `timeoutMs` | `number?` | 默认 `5000`，上限 `8000`（必须留在 Router 上游 10s 转发预算之内）。超时按 `onError` 处理 |
| `transientKeys` | `string[]?` | 瞬态键：只在**本次跃迁的内存上下文**中供同一跃迁的即时动作读取，落盘 `FULFILLMENT:INSTANCE:*`、写入 `history[].meta_update`、广播事件、返回 `_peerDispatch` 与打日志之前一律剥离 |
| `onError` | `object?` | `{ event?: string \| 'suspend', reasonCode?: string, metaKey?: string }`。准备失败时状态**不推进**到 `to`：要么从 `from` 触发 `onError.event`，要么从 `from` 挂起；脱敏后的错误写入 `meta[metaKey]` |

执行约束：
1. **执行时机**：先用 `condition` 选定规则（只读取已存储的 meta、`metaUpdate` 与 `meta_fields[].source` 自动补拉的值，**不读取 `prepare` 输出**），再执行状态守卫与 `once` 校验，然后才调用 `prepare`。`prepare` 的输出只供 `evidence` 与 `actions` 消费，避免规则选择与准备结果循环依赖。
2. **必须幂等、无不可逆副作用**：`prepare` 在实例锁内、CAS 提交之前执行。若随后 `evidence` 拒收，或 CAS 冲突（返回 `-32009`，由调用方重试整个推进），`prepare` 的结果会被丢弃，下次推进时会再执行一次。
3. **身份与租户**：引擎经 relay 以 `system.fulfillment` 身份调用，**不会**自动携带调用方的 `$owner`。引擎会显式注入 `_fulfillment: { instanceId, profileId, fromState, toState, owner }`（`owner` 取实例冻结的作用域），目标方法必须自行校验。`system.fulfillment` 的 bot 权限必须逐个方法授予，禁止通配。
4. **输出合并**：返回值必须是对象，键名须通过 `isSafeMetaKey`。非瞬态键随本次跃迁写入 `meta` 与 `history[].meta_update`，瞬态键按上表剥离。
5. **瞬态键的消费限制**：消费瞬态键的动作（经 `paramsFromMeta` 或 `params` 中的 `instance.meta.<key>` 引用）**禁止**声明 `delayMs` / `notBefore`，否则到期时读到的是已剥离的空值。若提交之后、投递之前进程崩溃，瞬态值即丢失，因此目标状态必须声明 `stateTtls` 作为兜底（Lint 强制）。

#### 2.2.3 活跃单防重与共享资源车道 (`profile.concurrency`，`v1.8` 已实现)

用于替代业务仓的全表扫描防重、同浏览器节点多跳会话互斥租约（如多家店铺共用一个 Chrome 节点执行 `login → trigger → grab` 期间防切号串店）、接口冷却时间槽，以及节点异常时排队单的断路器连带挂起。

```json
"concurrency": {
  "activeKey": {
    "cat": [{ "var": "instance.meta.bookId" }, ":", { "var": "instance.meta.storeId" }, ":", { "var": "instance.meta.actionId" }]
  },
  "activeRejectMessage": "当前主体/店铺已有正在执行中的同类履约单",
  "lane": {
    "namespace": "browser_node_site",
    "scope": { "cat": [{ "var": "instance.meta.nodeId" }, ":", { "var": "instance.meta.platform" }] },
    "acquireOnStates": ["AUTH_LOGIN", "EXECUTING_TASK"],
    "maxConcurrent": 1,
    "minIntervalMs": 26000,
    "maxHoldMs": 7200000,
    "queueTimeoutMs": 2700000,
    "onQueueTimeout": { "event": "suspend", "reasonCode": "LANE_QUEUE_TIMEOUT" },
    "releaseOnSuspendCodes": ["NODE_OFFLINE", "WINDOW_MISSING"],
    "cascadeSuspendCodes": ["LOGIN_REQUIRED", "NODE_OFFLINE", "WINDOW_MISSING"]
  }
}
```

**`activeKey`（活跃单防重）：**
- **作用域**：按 `($owner, profileId)` 命名空间隔离（这是**业务唯一性**，天然按租户划分）。
- **创建时冻结**：在 `instance.create` 时求值并冻结到引擎自管字段 `instance.activeKey`。之后 `instance.update` 修改 `meta.storeId` 等字段不会让键漂移。命中 `idempotent` 去重（`deduplicated: true`）时不做冲突检查。
- **冲突判定**：若已有持有该键的实例，则拒绝新建（错误码 `-32009`，`data.reason = 'ACTIVE_KEY_CONFLICT'`，`message` 取 `activeRejectMessage`）。挂起在 `ASSIST_REQUIRED` 的实例仍算在途，继续占有该键。
- **读取时核验**：查到持有者后，实时核验其是否仍然有效——实例不存在，或已处于内置终态 / `stateGuards[*].terminal`，即视为陈旧，原子接管。实例进入终态时（`transition` / `cancel` / `reap` / `override` / `callback` 任一路径）会尽力主动释放，但**正确性不依赖主动释放**，不会留下孤儿锁。

**`lane`（共享资源车道）：**

| 字段 | 类型 | 说明 |
|------|------|------|
| `namespace` | `string` | 车道命名空间（`/^[a-z][a-z0-9_]{0,63}$/`）。声明同一 `namespace` 的多个 Profile **共享同一组车道**（例如店铺采集与开票都要占用同一浏览器节点）。**不按 `$owner` 隔离**：浏览器节点是物理共享资源，按租户隔离会让两个租户各拿一把锁，照样互相踢掉会话 |
| `scope` | `JsonLogic \| string` | 车道作用域表达式，在进入 `acquireOnStates` 时求值。求值为空串表示本实例不受车道约束 |
| `acquireOnStates` | `string[]` | 需要持有租约的状态集合。持有者在这些状态之间跃迁时**无感续持**，不会重新排队 |
| `maxConcurrent` | `number?` | 同一车道最大并发持有数（`1..32`，默认 `1`） |
| `minIntervalMs` | `number?` | 同一车道两次**放行**之间的最小间隔（`0..3600000`，默认 `0`）。下一单的放行时刻 = `max(现在, 上次放行时刻 + minIntervalMs)` |
| `maxHoldMs` | `number?` | 单次持有租约的安全上限（默认 `7200000`，即 2 小时）。超出后，持有者以 `reasonCode: 'LANE_HOLD_TIMEOUT'` 挂起并释放租约。这是防死锁兜底，不是正确性边界 |
| `queueTimeoutMs` | `number?` | 排队超时（默认 `2700000`，即 45 分钟） |
| `onQueueTimeout` | `object?` | `{ event?: string \| 'suspend', reasonCode?: string }`，默认以 `LANE_QUEUE_TIMEOUT` 挂起 |
| `releaseOnSuspendCodes` | `string[]?` | 持有者挂起时，**只有** `reasonCode` 命中此列表才释放租约并唤醒队首。**默认挂起时保留租约**：人工扫码、处理验证码期间若释放租约，下一家店会登录同一浏览器，把人工正在处理的会话顶掉 |
| `cascadeSuspendCodes` | `string[]?` | 持有者以命中此列表的 `reasonCode` 挂起时，同车道**排队中**的实例原地预防性挂起（`reasonCode: 'LANE_CASCADE'`，`suspension.cascadedFrom = 持有者 ID`），不再向已失效的节点盲派死单。持有者恢复后，引擎自动恢复这些连带挂起的实例，让它们重新排队（不计入 `assistPolicy` 的自动续跑次数） |

执行语义：
1. **排队不拒绝跃迁**：目标状态在 `acquireOnStates` 内、且实例未持有租约时，**状态照常提交**；但本次跃迁的即时动作（含 `peer_rpc_with_callback`）会挂起为绑定当前 `transition_id` 的 `pending_lane_actions`（引擎自管字段），响应附带 `_lane: { status: 'QUEUED', position }`。获批放行后，这些动作经 `FULFILLMENT:DELAYED` 立即发射；若此时实例已经离开该 `transition_id`（被取消、挂起或推进到别处），动作静默作废。
2. **释放与唤醒**：持有者离开全部 `acquireOnStates`（进入其他状态、业务终态或被取消）时释放租约，并按 FIFO 与 `minIntervalMs` 唤醒队首。
3. **租约有效性读取时核验**：持有者仍有效的条件是——实例存在、不在终态，且当前状态在 `acquireOnStates` 内，或处于挂起中、其 `blockedState` 在 `acquireOnStates` 内且未触发释放。正确性不依赖 TTL。
4. **`stateTtls` 起算时刻**：对 `acquireOnStates` 内的状态，`stateTtls` 从**获批放行时刻**起算，排队期间由 `queueTimeoutMs` 单独约束。
5. **信息最小暴露**：响应中只返回 `status` 与 `position`，绝不返回持有者实例 ID、店铺或租户信息（车道跨租户共享）。
6. **跨进程原子性**：车道放行必须使用 Redis 原子操作（`WATCH/MULTI/EXEC`），不能依赖进程内实例锁。

#### 2.2.4 挂起分诊与有界自愈 (`profile.assistPolicy`，`v1.8` 已实现)

用于替代业务仓各自手写的 Redis Stream 哨兵消费者、去重键与自动续跑计数器。**只承载确定性规则**；AI 诊断继续走 `EVENT:FULFILLMENT:TRANSITIONED` + `nexus.sentinel`（[context.md](./context.md)），避免出现两套 AI 分诊入口，也不在挂起热路径上增加 LLM 延迟。

```json
"assistPolicy": {
  "maxAutoResumes": 2,
  "resetOnManualResume": true,
  "neverAutoResumeFromStates": ["C2_TAX_VERIFY"],
  "rules": [
    {
      "whenReasonCodeIn": ["JST_EXPORT_COOLDOWN", "JKY_ASYNC_EXPORT_PENDING", "REPORT_QUEUING"],
      "disposition": "auto_resume",
      "delayMs": 30000,
      "resumeEvent": "retry_dispatch",
      "resolution": "命中平台频率冷却或异步排队，退避 30s 自动重派"
    },
    {
      "whenReasonCodeIn": ["TAB_TRANSIENT_CLOSED"],
      "disposition": "auto_resume",
      "maxAttempts": 1,
      "delayMs": 15000,
      "resumeEvent": "retry_dispatch",
      "resolution": "采集标签页瞬态关闭，退避 15s 自动重派"
    },
    {
      "whenReasonCodeIn": ["CAPTCHA_2FA", "LOGIN_REQUIRED", "NODE_OFFLINE", "WINDOW_MISSING"],
      "disposition": "hold"
    }
  ]
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `maxAutoResumes` | `number` | 单个实例自动续跑的总上限（`1..5`，默认 `2`），耗尽后一律降级为 `hold` |
| `resetOnManualResume` | `boolean?` | 默认 `true`。非 `system.*` 身份的人工 `resume` 会把计数器归零 |
| `neverAutoResumeFromStates` | `string[]?` | 禁止自动续跑的状态。此外，所有 `stateGuards[*].nonRepeatable` 状态**自动**纳入此列表 |
| `rules[]` | `array` | 按顺序匹配，取第一条命中：`whenReasonCodeIn`（匹配 `suspension.reasonCode`）或 `condition`（JsonLogic，作用域为 `{ instance, suspension }`）→ `disposition: 'auto_resume' \| 'hold'`。**没有任何规则命中时默认 `hold`** |
| `rules[].delayMs` | `number` | `auto_resume` 必填，退避延迟（`1000..86400000`） |
| `rules[].resumeEvent` | `string` | `auto_resume` 必填。续跑时先 `resume` 回到 `blockedState`，再从 `blockedState` 触发该事件（通常是携带重派动作的自环，如 `retry_dispatch`）。**之所以必需**：`resume` 本身只恢复状态、不重新发射动作，没有 `resumeEvent` 的自动续跑什么都不会做 |
| `rules[].maxAttempts` | `number?` | 本条规则的单独上限（不超过 `maxAutoResumes`） |
| `rules[].resolution` | `string?` | 写入 `history[].resolution` 的说明 |

执行语义：
1. **计数器由引擎自管**：次数记在 `instance.assist = { autoResumes, byRule, lastDecision }`，**不放进 `meta`**。`instance.update` 与 `flcb_` 回调的 `metaUpdate` 都写不到它，外部无法通过清零计数器绕过上限。
2. **延迟调度**：`suspend` 提交后，若未命中禁止列表、且计数未超限，引擎向 `FULFILLMENT:DELAYED` 写入一条 `kind: 'assist_resume'` 记录，绑定 `suspension.transitionId`。到期时，若实例已被人工恢复、取消或再次挂起（`transition_id` 已变化），该记录静默作废。
3. **身份与审计**：自动续跑以 `system.fulfillment` 身份执行，`history[]` 记录 `event: 'resume'`、`auto: true`、命中的规则序号，以及随后由 `resumeEvent` 触发的那一跳。
4. **连带挂起不参与分诊**：`LANE_CASCADE` 挂起由车道机制自动恢复，不经过 `assistPolicy`。
5. **安全兜底**：`resumeEvent` 跃迁若命中已发射过的 `once` 动作，会被引擎拒绝；此时该实例转为 `hold` 并记录原因，绝不重放不可逆操作。

### 2.3 Profile 存储与双轴治理规范
Profile 由 `library/entity.js` 存储在 Redis 中（支持软删除与投稿审批双轴）：

```
KEY:   FULFILLMENT:PROFILE:{profileId}
TYPE:  String (JSON)
TTL:   无（持久化）
```

**两条独立生命周期轴：**
- **实体软删轴（`status`）**：`ACTIVE` / `DELETED`。`fulfillment.profile.delete` 执行软删（`loadProfile` 自动拦截 `status === 'DELETED'` 的模板），`restore` 恢复为 `ACTIVE`，`destroy` 物理删除。
- **内容投稿审批轴（`reviewState`）**：
  - 管理员直建（`profile.create`）：无 `reviewState` 字段，创建后立即可用。
  - 投稿或追溯纳入审核（`profile.submit` / `enroll: true`）：通过静态 Lint 后置为 `PENDING_REVIEW`，此时任何 `instance.create` 与 `instance.transition` 均被激活闸拦截（`FORBIDDEN`）。
  - 审批激活（`profile.approve`）：校验职责分离（审批人不得在累积 `contributors` 贡献者列表中），置为 `APPROVED` 并记录可执行定义的 SHA-256 摘要 `approvedDigest`。
  - 编辑回审锁（`profile.update`）：一旦修改已审批模板的可执行字段（`transitions` / `meta_fields` / `stateTtls`，以及 `v1.8` 起的 `stateGuards` / `concurrency` / `assistPolicy`；`prepare`、`once`、`barrier_checkin` 位于 `transitions` 内天然覆盖），引擎强制重跑 Lint 并将 `reviewState` 重置为 `PENDING_REVIEW`、清空 `approvedDigest`，冻结在途实例直至重新审批。`state_meta` 是纯 UI 块，修改不触发回审。
  - **升级摘要兼容不变量（`execDigest`）**：`stateGuards`、`concurrency`、`assistPolicy` 与 `stateTtls` 一样，**仅在声明时**条件纳入规范化哈希；`state_meta` 永不纳入。未启用新字段的存量 `APPROVED` Profile 升级后 `approvedDigest` 字节级不变，在途实例不会被误冻结。

---

## 3. 运行机制

### 3.1 状态切换与并发安全逻辑 (`fulfillment.instance.transition`)
当调用 `fulfillment.instance.transition`（或语义包装方法 `cancel` / `hold` / `override` / `callback` / `reap`）时，引擎在进程内实例锁 `withInstanceLock(id)` 与 Redis `WATCH/MULTI/EXEC` 乐观事务保护下按以下步骤操作：

1. **挂起锁与乐观锁核验**：
   - 若实例当前处于 `suspension` 协办挂起态（如 `ASSIST_REQUIRED`），拒绝常规 `transition`（仅允许 `resume`、`cancel_requested`、`override` 或 `reap` 超时迁出）。
   - 若调用方传入了 `expectedTransitionId`，强制核验其与 `instance.history.at(-1).transition_id` 完全一致，否则立即拒绝（`-32602`），阻断自愈环路中的 ABA 迟到回调覆盖。
2. **加载并核验 Profile**：从 Redis 读取 `instance.profileId`；若不存在或 `status === 'DELETED'` 报 `NOT_FOUND`（`-32002`）；若存在 `reviewState` 且不为 `'APPROVED'` 报 `FORBIDDEN`（`-32005`）。
3. **合并 `metaUpdate`**：若传入 `metaUpdate`（或别名 `meta`），先递归剔除 `callbackToken` / `callback_token` 及原型污染键，再浅合并入 `instance.meta`（使其对第 4、5 步的守卫立即可见）。
4. **匹配规则与 JsonLogic 条件校验**：在 `transitions` 中寻找 `event` 和 `from === instance.state` 匹配的候选规则，注入上下文运行 JsonLogic（见 3.2），取第一条条件成立的规则（`override` 管理员强推跳过条件）。
5. **证据完整性门禁（`rule.evidence`）**：若命中的规则声明了 `evidence`，调用 `evaluateEvidenceGate(rule.evidence, mergedMeta)` 校验必填字段、最小行数/字节数、反掩码与反回环 URL（`override` 跳过）。
6. **状态原子持久化与事件广播**：更新 `state`、`prevState`、`stateChangedAt`，生成单调递增 `transition_id`（`{id}-T{n}`）追加至 `history`，清理已过期的 `pending_callbacks`，经 `entity.optimisticUpdate` 原子落盘，并向事件总线广播 `EVENT:FULFILLMENT:TRANSITIONED`。
7. **动作发射 (`_tasks`)**：将命中规则的 `actions` 解析为带 `idempotency_key: "{transition_id}:A{idx}"` 的 `_tasks` 数组随响应返回，由 Router 异步投递（后台 `reaperTimer` 则经 `relay.call` 直接投递）。

### 3.2 变量解析作用域
在 `condition` 与 `actions.params` 中，JsonLogic 的数据上下文为：

```json
{
  "instance": { },
  "now": 1788488514012,
  "user": "uid-xxx",
  "permit": "admin",
  "constraints": { }
}
```

`now` = 求值时刻的 epoch ms（与 Factory 时间字段同形态，经 `library/clock.js`，测试可冻结）。

引用方式均使用 JsonLogic 标准 `{ "var": "path.to.field" }` 语法：

```json
{ "var": "instance.meta.payment_status" }
{ "var": "permit" }
{ "var": "constraints.maxAmount" }
```

**`actions.params` 的求值面比 `condition` 窄**：只有整字段写成 `{"var": …}`、`$` 前缀键、或**唯一键是 `cat` / `+`** 的对象才求值（`library/jsonlogic.js` 的 `RESOLVE_OPS`，与 `orchestrator` 共享单一真源）。**字符串不做插值**——要拼字符串用 `cat`，要算相对死期用 `+`：

```json
{
  "requestId": { "cat": ["fx-", { "var": "instance.id" }, "-publish"] },
  "expireAt": { "+": [{ "var": "now" }, 7200000] }
}
```

### 3.3 长周期协同与五项 RPA 原语 (`v1.3.3`)

**核心原则：跨小时/跨天的等待发生在持久化状态节点上，不发生在单次 HTTP 请求内部。**

围绕长周期业务与外部 RPA 执行手（如 `steward` 千手插件/桌面手）的闭环协同，协议提供五项原生原语：

1. **来源幂等创建与业务级单号前缀（`fulfillment.instance.create { sourceId, profileId, idPrefix?, meta?, idempotent: true }`）**：
   - 按 `($owner, profileId, sourceId)` 生成无碰撞 SHA-256 索引键并以 Redis `SET NX` 抢占；定时巡检或上游重试重复建单时，直接返回已绑定的存量实例并标记 `deduplicated: true`。
   - **三级业务单号前缀（`FL-<BIZ>-YYYYMMDD-NNNN`，100% 向后兼容）**：按 **建单入参 `idPrefix` > `profile.idPrefix` > 环境变量 `FULFILLMENT_ID_PREFIX` > 默认 `'FL'`** 解析；传入短码（如 `'INV'`、`'FIN'`、`'ERP'`）自动归一化为 `'FL-INV'`，严格校验 `/^FL(-[A-Z0-9]{2,6})?$/`（非法值报 `-32602`）。默认 `'FL'` 保持历史 `FULFILLMENT:SEQ:${date}` 与 `FL-YYYYMMDD-NNNN` 不变；带业务短码时按 `FULFILLMENT:SEQ:${prefix}:${date}` 独立分桶计数，存量历史单无需迁移即可无缝混读与推进。
2. **最小权限一次性回调凭证（`fulfillment.instance.token.issue` + `fulfillment.instance.callback`）**：
   - 派单方调用 `token.issue({ id, allowedEvents, ttlMs?, bindCurrentTransition? })` 签发高熵一次性令牌 `flcb_...`（Redis 仅存 SHA-256，上限 16 个待决令牌，终态实例禁止签发）。
   - 外部 RPA 执行手无需持有全局推进权限，直接向公开端点 `fulfillment.instance.callback` 提交 `Authorization: Bearer flcb_...`（或 `X-Callback-Token` 头）与 `{ event, metaUpdate }`。
   - 引擎以 `GETDEL` 原子消费令牌；若因 `evidence` 或 `condition` 门禁未通过而拒收且实例仍停在原轮次，引擎自动按剩余 TTL 恢复该令牌，允许执行手补齐证据后重试。
3. **任意态人工协办断点栈（`fulfillment.instance.suspend` + `fulfillment.instance.resume`）**：
   - 当 RPA 遇到验证码、扫码或 DOM 漂移时，无需在 Profile 中为每个业务状态穷举 `N × M` 条暂停边，直接调 `suspend({ id, reason, reasonCode?, checkpoint?, aiSuggestion?, metaUpdate?, expectedTransitionId? })`。
   - 引擎验证当前状态非终态、非 `ON_HOLD`，且目标挂起态（默认 `ASSIST_REQUIRED`）不与 `profile.transitions` 中的任何业务状态重名后，保存 `suspension` 断点栈并切入挂起态。
   - 人工排障后调用 `resume({ id, resolution?, metaUpdate?, expectedTransitionId? })`，原路恢复至 `suspension.blockedState` 并广播 `EVENT:FULFILLMENT:TRANSITIONED`。
4. **状态停留超时自愈（`profile.stateTtls` + `fulfillment.instance.reap`）**：
   - Profile 在 `stateTtls` 中声明某状态的最大停留毫秒数 `ttlMs` 与超时迁出事件 `event`。
   - 由外部定时任务调用 `fulfillment.instance.reap({ profileId?, dryRun?, limit? })` 或配置环境变量 `FULFILLMENT_REAP_INTERVAL_MS` 启动服务内置周期扫描器，自动将超时实例推进至超时分支并派发下游补偿 `_tasks`。
5. **反静默假成功证据门禁（`transition.evidence`）**：
   - 在状态迁移落盘前拦截空表（`minRows`）、过短内容（`minBytes`）、`****` 脱敏乱码（`rejectMasked`）与 `127.0.0.1`/`localhost` 本地死链（`rejectLoopbackUrls`），防止外部脚本把报错页或残缺采集团体伪装成履约成功。
6. **声明式跨栈异步委托（`transition.actions[].kind = "peer_rpc_with_callback"`）**：
   - 消灭各业务仓重复手写的跨栈登录续期与 `token.issue` 胶水：状态跃迁落盘时自动签发绑定当前 `transition_id` 的 `flcb_...` 令牌，合并 `instance.meta[paramsFromMeta]` 与 `upstream.callbackToken`，经 `library/peer-relay`（支持 `X-API-Key`、Bearer JWT 或 `user.login` 自动续期）投递至对端 SOLO 栈。
7. **批量工单扇入汇聚屏障（`fulfillment.barrier.{create,checkin,get,reap}`）**：
   - 针对「定时任务组扇出 N 张采集子单 → 全员终局汇聚 → 触发下游履约」场景：
     - `fulfillment.barrier.create({ barrierKey, expectedCount, ttlMs?, onSettled?, meta? })`：按 `barrierKey` 幂等登记汇聚屏障；
     - `fulfillment.barrier.checkin({ barrierKey, itemId, outcome: 'DONE'|'FAILED'|'SKIPPED', result? })`：子任务终态幂等打卡，当 `completedCount === expectedCount` 时原子结算为 `SETTLED` 并**唯一一次**触发 `onSettled`（支持推进本栈 `fulfillment` 实例、派发本栈 `_tasks` 或通过 `peer-relay` 回调对端 SOLO 栈）；
     - `fulfillment.barrier.reap({ dryRun?, limit? })`：扫描超过 `expiresAt` 仍未齐套的 `PENDING` 屏障，原子结算为 `EXPIRED`（`timedOut: true`）并触发超时分支。

### 3.4 v1.8 声明式收敛原语的运行机制与职责边界（🟢 已实现）

#### 3.4.1 推进流水线（`advance`）中的插入点

在 §3.1 的基础上，v1.8 原语按以下固定顺序插入，所有步骤都在单实例锁内完成：

1. 挂起锁与 `expectedTransitionId` 乐观锁核验（同 §3.1）；
2. 加载 Profile 并执行激活闸（同 §3.1）；
3. 合并 `metaUpdate` 与 `meta_fields[].source` 自动补拉的值；
4. 用 `condition` 选定规则（**不读取** `prepare` 输出）；
5. **守卫**：`stateGuards[to].nonRepeatable`，以及规则动作的 `once` / `onceKey` 登记检查；
6. **准备**：若规则声明了 `prepare`，在 `timeoutMs` 内调用；失败按 `prepare.onError` 处理，状态不推进到 `to`；
7. **证据门禁**：在「已有 meta + `metaUpdate` + `prepare` 输出」上执行 `evidence`；
8. **车道判定**：目标状态在 `acquireOnStates` 内时，决定续持、获批放行或排队；
9. **CAS 提交**：一次性写入状态、`history`、引擎自管字段（`firedOnce`、`activeKey`、`lane`、`pending_lane_actions`、`assist`），瞬态键已剥离；
10. **提交后**：释放 `activeKey` / 车道租约（离开时），进程内执行 `barrier_checkin`，发射即时动作或挂起为车道待发动作，投递 `peer_rpc_with_callback`（只有这里可以读到瞬态值），广播 `EVENT:FULFILLMENT:TRANSITIONED`。

`suspend` 提交后依次执行：车道的 `releaseOnSuspendCodes` / `cascadeSuspendCodes` 处理 → `assistPolicy` 分诊与延迟调度。

#### 3.4.2 已知边界（v1.8 不解决）

- **`resume` 只能原路恢复到 `blockedState`**。需要恢复后改走别的分支时（例如税局刷脸后只走只读进度查询，不再上传），应在 `blockedState` 上声明对应事件，由人工 `resume` 后再触发该事件；或者交由 `assistPolicy.rules[].resumeEvent` 指向该分支事件。
- **`_tasks` 仍是至多一次（at-most-once）投递**（见 [VERSION.md](../../planning/VERSION.md) §4）。`once` 保证的是「引擎不会二次发射」，不保证「下游一定收到」。不可逆写操作推荐走 `peer_rpc_with_callback`，配合 `onError` 与回调证据闭环。

#### 3.4.3 框架声明式 JSON 与业务无状态算子的职责边界

为避免把 Profile 写成不可调试的「JSON 编程语言」，双层职责划分如下：

- **由 SOLO `fulfillment.profile` 纯 JSON 声明承载**：状态图、条件与证据门禁、活跃单防重、共享资源车道（互斥租约、冷却限流、连带挂起）、跨栈令牌签发与 `peer_rpc_with_callback` 投递、不可逆副作用锁（`once`、`nonRepeatable`）、超时收割、挂起的确定性分诊与有界续跑、批次扇入汇聚。
- **留给业务微服务的无状态领域原子 RPC**：这些方法**不得**再自建平行状态字段、裸 Redis 互斥锁 / 等待队列 / 冷却时间戳，或自定义哨兵 Stream 消费者。

### 3.5 声明式 ZSET 二级索引、轻量投影与锁续租重建（`v1.4.9` / `v1.4.10` 已实现）

为避免按主体/店铺/活跃态查询履约列表时退化为全量 `mGet` 扫描与反序列化大体积 `history`（生产实测 `history` 占单据字节 ~72%）：

1. **Profile 声明式元数据索引（`profile.indexMetaFields`）**：
   - 可选字符串数组（最多 8 个顶层安全标量 `meta` 键，如 `["bookId", "companyId", "storeId"]`，支持 `string <= 256`、有限 `number`、`boolean`）。
   - **排除在 `execDigest` 之外**（与 `state_meta`、`idPrefix`、`name` 相同）：在已 `APPROVED` 的 Profile 上增删 `indexMetaFields` **不会**使 `approvedDigest` 失效或冻结在途单据。
   - 引擎在所有实例写路径（`create` / `transition` / `suspend` / `resume` / `update` / `peer` 回写 / `prepare.onError`）的同一 `optimisticUpdate` `MULTI`（`onMulti`）内原子维护按 `createdAt` 排序的 `FULFILLMENT:IDX:{ALL,ACTIVE,PROFILE:<pid>,ACTIVE:<pid>,STATE:<pid>:<state>,META:<pid>:<field>:<sha256-32>}` ZSET；当 `stateGuards[*].terminal` 变更时自动标记 `ACTIVE_STALE:<pid>` 回退安全读路径。
2. **`fulfillment.instance.list` 快查与投影参数**：
   - `activeOnly: true`：直读 `ACTIVE` ZSET（自动剔除内置终态与 `stateGuards[*].terminal` 业务终态），使工作台活跃轮询与 `reap` 复杂度降为 `O(活跃单数)`；
   - `metaFilter: { <field>: <scalar> }`：须同时传 `profileId` 且每个键均已在 `profile.indexMetaFields` 声明（否则返 `-32602`），单条件直走 `ZREVRANGE` `O(log N + limit)`，多条件走流水线 `zScore` 交集；
   - `includeHistory: false`：响应中剥离 `history` 数组并补齐 `historyCount` 与 `lastTransitionId`；
   - `metaFields: string[]`（最多 32 个键）：仅投影指定 `meta` 子集；
   - 支持客户端断连 `req.signal`（`library/abort.js`），中途断开连接时在分片边界提前中止并返回 `-32007`。
3. **幂等索引回填与重建（`fulfillment.instance.reindex { profileId?, chunkSize? }`）**：
   - 仅限 `admin` 或 `system.fulfillment` 调用；通过 `withLock(..., { retries: 0, autoExtend: true })` 保证全局单飞（并发调用返 `-32009 CONFLICT`），重建期间自动续期 `FULFILLMENT:IDX:REBUILDING` 标记使在线读请求无缝回退全扫（零半成品脏读），并在收尾执行二阶段并发写对账后置 `GLOBAL_READY`。

---

## 4. 安全与约束

### 4.1 租户隔离与权限过滤
- **行级租户隔离（`$owner`）**：当调用方携带受限 Passport 约束（`constraints.$owner`，支持单值 `{ field, value }` 与数组多值 `{ field, values: [...] }`）时，`instance` 的创建、读取、列表（含二级索引快路径）、推进、挂起、恢复与幂等索引均严格限制在该 `$owner` 作用域内；畸形或空 `$owner` 一律 fail-closed 拦截。
- **管理面权限门禁**：`fulfillment.profile.{create,update,delete,restore,destroy,approve,reject}`、`fulfillment.instance.override`、`fulfillment.barrier.reap` 与 `fulfillment.token.*` 强制校验 `isAdmin`；`fulfillment.instance.{reap,flush,reindex}` 允许 `isAdmin || isSystemFulfillment`。

### 4.2 软删除一致性（🟡 草案·未实现）
当 `sourceId` 对应的外部业务实体被删除时，未来规划支持根据配置自动将关联履约实例置为 `CANCELLED` 并记录 `reason: SOURCE_DELETED`（当前版本需由上游业务主动调用 `fulfillment.instance.cancel`）。

---

## 5. 错误处理

履约服务统一采用 [`library/jsonrpc.js`](../../../api/library/jsonrpc.js) 标准错误码：

| 错误场景 | 错误助手 / 错误码 | 说明 |
|----------|-------------------|------|
| 条件不满足 / 证据门禁拒收 / 未找到匹配 transition / 乐观锁 `expectedTransitionId` 失配 | `invalidParams` (`-32602`) | 参数或状态机前置守卫拒绝，状态不发生跃迁 |
| 实例或 Profile 不存在（含 Profile 已软删 `status === 'DELETED'`） | `NOT_FOUND` (`-32002`) | Redis 中无对应记录或跨 `$owner` 不可见 |
| 未携带或回调令牌无效/过期 / 非管理员调用管理方法 | `UNAUTHORIZED` (`-32003`) / `FORBIDDEN` (`-32005`) | 认证缺失或 RBAC / Profile `reviewState !== 'APPROVED'` / 审批人自审等治理门禁拦截 |
| Profile ID 已存在 / 活跃键冲突或并发 CAS 重试耗尽 | `ALREADY_EXISTS` (`-32004`) / `CONFLICT` (`-32009`) | 实体唯一键已存在，或 `activeKey` 冲突（`ACTIVE_KEY_CONFLICT`）/ 乐观锁 CAS 冲突 |
| `_tasks` 下游异步 Action 失败 | 仅记录，不回滚状态 | 由 Router 记录至 `ERROR:QUEUE`，不影响已落盘的状态跃迁 |

---

## 6. AI 治理与安全边界 (AI Governance & Safety)

### 6.1 决策与执行分层（`ai: true` vs `ai: false`）
在 SOLO·AI 架构中，履约引擎严格区分只读感知与状态推进：
- **只读与候选生成方法（`ai: true`）**：`instance.{create,get,list}`、`profile.{get,list}`、`barrier.get`（以及 `ping`）允许 AI Agent 自主调用以感知状态与上下文。
- **状态写操作与治理方法（`ai: false`）**：`instance.{transition,cancel,hold,suspend,resume,reap,flush,reindex,override,update,token.issue,callback}`、`profile.{create,update,delete,restore,destroy,generate,submit,approve,reject}`、`barrier.{create,checkin,reap}` 及 `fulfillment.token.{set,status,clear}` 均设为 `ai: false`，禁止 LLM 在自由对话中擅自推进状态机；外部自动化哨兵须通过明确授权的 RBAC 方法白名单或单次 `callbackToken` 触发。

### 6.2 AI 介入合约 (AI Hook Contract)（🟡 草案·未实现）
> **状态说明**：以下 `ai_hooks` 结构为协议预留设计，当前版本（`v1.4.10`）尚未在 `instance.js` 内置执行器，AI 协同目前通过 `EVENT:FULFILLMENT:TRANSITIONED` 事件总线触发 `nexus`（Agent 上下文组装协议）或外部哨兵实现。
`ai_hooks` 定义了 AI 介入的触发时机、调用方式和结果处置方式。

**触发（trigger）：**
- `event`：在哪个事件发生后触发
- `condition`：JsonLogic 条件，满足时才调用 AI

**调用（invoke）：**
- 指向具体的 AI 能力方法（如 `risk.creditAssessment`）

**输入（input）：**
- 声明传入 AI 的上下文字段列表，限制数据暴露范围

**输出 schema：**
AI 必须按以下结构返回：

```json
{
  "recommendation": "approve | hold | reject",
  "confidence": 0.85,
  "reasons": ["客户首单", "金额超过阈值"]
}
```

**`outcome_map`（建议 → 执行的桥接）：**

`recommendation` 是语义字符串，`outcome_map` 将其映射为具体的状态机事件，由引擎负责转换。AI 不需要知道事件名，事件名不写进模型。

```json
"outcome_map": {
  "approve": { "event": "credit_approved" },
  "hold":    { "event": "hold_requested",   "reason": "AI_RECOMMENDED" },
  "reject":  { "event": "cancel_requested", "reason": "AI_RECOMMENDED" }
}
```

**处置（disposition）：**

| 值 | 说明 |
|----|------|
| `human_confirm` | 生成待确认记录推送责任人，人工采纳后引擎执行 `outcome_map` 对应事件 |
| `auto_execute` | 置信度 >= `confidence_threshold` 时直接执行，否则降级为 `human_confirm` |
| `log_only` | 仅记录 AI 判断，不干预流程 |

**`human_confirm` 待确认记录结构：**

```json
{
  "type": "ai_suggestion",
  "instanceId": "FL-20260311-001",
  "resolved_event": "hold_requested",
  "resolved_reason": "AI_RECOMMENDED",
  "ai_output": { "recommendation": "hold", "confidence": 0.91, "reasons": ["首单大额", "汇率波动"] },
  "disposition": "human_confirm",
  "expires_at": 1741746862000,
  "status": "pending"
}
```

责任人确认时，系统直接执行 `fulfillment.transition(event: resolved_event)`，无需人工判断对应哪个操作。

**完整执行链：**

```
ai_hook 触发
  → AI 返回 { recommendation, confidence, reasons }
  → 引擎查 outcome_map[recommendation] → { event, reason }

  auto_execute（confidence >= threshold）
    → 直接 fulfillment.transition(event)
    → 记录 adopted: true

  human_confirm
    → 生成待确认记录（携带 resolved_event）→ 推送责任人
    → 人工确认 → fulfillment.transition(event) → 记录 adopted: true
    → 人工拒绝 → 记录 adopted: false，不触发任何 transition

  log_only
    → 仅写入观察记录，adopted: null
```

**AI 观察记录：**
无论 disposition 为何，每次 AI 介入都应记录：

```json
{
  "instanceId": "FL-20260311-001",
  "event": "payment_received",
  "invoke": "risk.creditAssessment",
  "output": { "recommendation": "hold", "confidence": 0.91, "reasons": [...] },
  "resolved_event": "hold_requested",
  "disposition": "human_confirm",
  "adopted": true,
  "stamp": 1741660462000
}
```

`adopted` 从此有完整意义：不只是事后记录，而是执行链的最后一步。积累的 `adopted` 数据是模型持续改进的基础。

**ai_hook 字段说明：**

| 字段 | 必填 | 说明 |
|------|------|------|
| `trigger.event` | 是 | 在哪个事件发生后触发 |
| `trigger.condition` | 否 | JsonLogic 条件，满足时才调用 AI |
| `invoke` | 是 | AI 能力方法名 |
| `input` | 否 | 传入 AI 的上下文字段列表，限制数据暴露范围 |
| `disposition` | 是 | `human_confirm` / `auto_execute` / `log_only` |
| `confidence_threshold` | 否 | `auto_execute` 时的置信度阈值，默认 0.8 |
| `outcome_map` | 否 | `recommendation` → `{ event, reason }` 的映射，`log_only` 时可省略 |

### 6.3 三层安全防线
即使 AI 具备探索工作流的自主性，系统通过以下机制确保安全：
1. **协议层（Profile）**：只有明确定义在 `actions` 中的 Service/Method 才能被触发。
2. **路由层（Router Whitelist）**：`_tasks` 机制强制校验调用源与目标服务的白名单关系。
3. **方法层（RPC Permit）**：最终执行方法的服务会验证 `context: task` 的权限令牌，确保 AI 无法执行越权操作。

### 6.4 任务发现机制
AI 可以通过调用 `orchestrator.methods()` 探索可用的工作流，但其在 `fulfillment` 实例中注册的 `action` 必须符合业务配置的 Schema 约束。

---

## 7. Profile 授权与生成契约（NL → Profile）

Profile（§2.2）既可人工编写，也可由 AI 从自然语言生成。为让「**AI 投稿 → 人审 → 框架执行 → 可退回人工**」成为可信闭环，本节把 Profile 的 **schema 当版本化契约**、定义 **校验契约**（机器能检测什么、不能检测什么），以及 **生成 / 投稿生命周期**。schema 本身见 §2.2；存储/版本化见 §2.3。

### 7.1 校验契约（lint contract）

权威实现 = `apps/fulfillment/logic/lint.js`：**纯函数**，对照跨服务 introspection 索引**静态**校验一个 Profile（不跑、不连服务）。它把"会在运行时静默走错分支/失败"的结构错变成激活前的明确报错。

**机器保证（命中 = error = 拒绝激活）：**
1. **source 方法存在**：`meta_fields[].source` 的 `{service}.{method}` 是已注册 API 方法。
2. **pick 路径真实**：`source.pick` 是该方法 `returns_schema` 声明的返回键（方法无返回契约时降级为 warning）。
3. **条件键耦合**：`transition.condition` 里每个 `instance.meta.<X>` 都有同名 `meta_field` 背书（否则 JsonLogic 静默读 `undefined`、不报错地走错分支）。
4. **action 方法存在**：每个 `task` action 的 `method` 是已注册方法（幻觉/改名方法会在运行时被 Router 拒）。
5. **状态图良构**：实例创建即处于初始态 `DRAFT`，故必须有转移**离开 DRAFT**；从「DRAFT 不可达态」出发的转移是**死分支**（warning）。
6. **动作策略（可选，`options.allowedActions`）**：给定允许集时，每个 `task` action ∈ 允许集——镜像 workflow 的 **H6 footprint 预审**，让投稿面在激活前拒掉越权 Profile。
7. **出口可达（可选，`options.taskWhitelist`）**：每个 `task` action 能通过 Router 的 `_tasks` 白名单（目标服务在表内、`fulfillment` 在其 `allowFrom`、方法在其 `allowMethods`，两处 `*` 通配与运行时同义）。**与规则 4 是两道互不相干的闸**：4 问"这个方法存不存在"，7 问"状态机够不够得着它"。7 之所以必须提前到激活前，是因为它在运行时**结构上不可能被观察到**——白名单是在响应发出**之后**才查的（Router 先 `res.json()`、再异步 `processTasks`），调用方拿到的是 200 + 干净 history，响应里连 `_tasks` 字段都被删了，被挡下只留一行服务器 `console.warn`。服务侧由 `profile.submit` / `profile.update` 自动读取当前白名单供给；读不到则该规则关闭（不阻断创作）。
8. **已落地的规则 8 / 9a / 9b**（编号与 `lint.js` 一致）：
   - **Rule 8（`stateTtls`）**：每个状态键须声明正数 `ttlMs`，且 `event` 必须是从该状态出发的真实转移事件。
   - **Rule 9a（`evidence`）**：字段白名单（`requiredFields` / `rejectMasked` / `rejectLoopbackUrls` / `minRows` / `minBytes`）与 `meta_fields` 耦合校验。
   - **Rule 9b（状态名大小写漂移）**：拦截 `completed` 与 `COMPLETED` 这类大小写不一致导致的状态分裂。
   - 🟡 §6.2 `ai_hooks` 与 `assist` 路由的结构校验随该草案一并**未实现**，不属于现行 Lint。
9. **v1.8 新增规则（Rule 10 ~ Rule 15，已实现）**：
   - **Rule 10（`stateGuards`）**：键必须是状态图中存在的状态，值只允许 `terminal` / `nonRepeatable` 布尔字段；与 `state_meta[S].terminal` 不一致时给出 warning。
   - **Rule 11（`once`）**：`once` 必须为布尔值，`onceKey` 符合 `/^[a-z][a-z0-9_]{0,63}$/`；`once` 用在 `type: "task"` 上时给出 warning（`_tasks` 为至多一次投递）。
   - **Rule 12（`prepare`）**：方法必须已注册且通过 `allowedActions`；`timeoutMs <= 8000`；`transientKeys` 键名合法且不与同一跃迁 `evidence.requiredFields` 冲突；消费瞬态键的动作不得声明 `delayMs` / `notBefore`；声明了 `transientKeys` 的跃迁，其目标状态必须配置 `stateTtls`；`onError.event`（非 `'suspend'`）必须从 `from` 出发可达。
   - **Rule 13（`concurrency`）**：`lane.namespace` 合法；`acquireOnStates` 均为可达的非终态（含 `stateGuards` 终态）；`maxConcurrent`、`minIntervalMs`、`maxHoldMs`、`queueTimeoutMs` 在取值范围内；`onQueueTimeout.event`（非 `'suspend'`）必须从每个 `acquireOnStates` 状态出发都有定义。
   - **Rule 14（`assistPolicy`）**：`maxAutoResumes` 为 `1..5`；`auto_resume` 规则必须声明 `delayMs`（`1000..86400000`）与 `resumeEvent`，且 `resumeEvent` 至少从一个非禁止续跑的状态出发有定义；`neverAutoResumeFromStates` 引用的状态必须存在。
   - **Rule 15（`barrier_checkin`）**：`barrierKey` 必填，`outcome` 属于 `'DONE' | 'FAILED' | 'SKIPPED'`。

**机器不保证（必须人审 / 真 LLM eval）：**
- **业务意图**：lint 证明"接线对、图能通"，**不证明"这条流程符合需求"**。阈值写反（`≤` 写成 `≥`）、状态语义错配、把"放行"接到"冻结"——lint 一律看不出来。
- **运行时副作用边界**：action 方法存在 ≠ 该 Profile 有权调它。运行时仍由 **§6.3 三层防线**（Profile actions 白名单 → Router `_tasks` 白名单 → RPC permit）兜底；`allowedActions` 与规则 7 都只是激活前的镜像预审，**不替代**运行时校验（白名单可被运维随时改窄）。
  > 🔴 **Router `_tasks` 白名单出厂只有 `notification` 与 `gateway` 两家**，即「状态机推进业务动作」**开箱即不可用**。要派给别的服务，先 `setting.task.get` 读出整张表、合并后 `setting.task.update` 写回（**整体替换语义**，直接写一项会把原有两家一起抹掉）。另注意 Router 只在该配置键**不存在**时播种一次——运维改过的白名单不会被升级覆盖，代价是**框架往默认值里加一家时，存量部署一个都拿不到，且没有提示**。
- 结论：**人审是本协议的一部分，不是可选项**——lint 把"机器能判的"判到位，"机器判不了的意图"留给人签名背书。

### 7.2 生成路径（NL → 候选）

`fulfillment.profile.generate({ requirement, profileId?, maxRepairs? })`：
1. 服务经 relay 调 `agent.chat`，以「能力上下文（可用方法及其返回字段）+ schema + 需求」为提示词，产出候选 JSON（提示词受 `agent.chat` 4000 字上限约束，目录过大时按预算截断 + 标注省略）。
2. 立即跑 §7.1 lint；有 error 就把 error 回喂 LLM 做**有界修复**（默认 ≤2 轮，硬上限 `maxRepairs <= 5`）。
3. 返回 `{ profile, lintReport:{errors,warnings}, attempts, ok }`，**`ok` = 0 errors = 可激活**。
4. **永不自动创建**——返回候选，由人审后另行 `fulfillment.profile.create` 或 `fulfillment.profile.submit`。

operator 门户「✨ 描述生成」即此路径的人审 UI：展示判定 + 错误/警告 + 候选，**「创建」按 lint 干净与否门控**。

### 7.3 投稿生命周期（外部 AI → ACTIVE）

受信外部 agent（B 档，见 [VERSION.md §3.4](../../planning/VERSION.md) / [governance.md](./governance.md)）以**窄 permit bot** 投稿 Profile，流程对齐 workflow 的 C1 审批：
1. 外部 AI 产出 Profile JSON（或经 §7.2 generate）→ 调用 `fulfillment.profile.submit`（或 `fulfillment.profile.create(..., { enroll: true })`）。
2. 服务跑 §7.1 lint（带 `allowedActions` = 投稿身份的允许方法集）→ 任一 error 即拒。
3. 通过则落 `PENDING_REVIEW`，进入审批队列，记录 `submittedBy` 与历史贡献者集合 `contributors`（含创建人及历次修改可执行字段的编辑人）。
4. 人工调用 `fulfillment.profile.approve` 激活（校验 `approver !== submittedBy` 且 `!contributors.includes(approver)`，杜绝串谋自审）；执行发生在审批背书后的身份下，**投稿身份永不执行**；失败随时退回人工。

> ✅ **实现状态**：§7.1（lint 规则 1~7 + 8 + 9a/9b + v1.8 规则 10~15）+ §7.2（generate，含 `maxRepairs <= 5` 上限）+ §7.3 投稿面**已全部落地**（`api/apps/fulfillment/logic/{lint,generate,profile,instance,lanes,barrier}.js`）：
> - `profile.submit`（lint 把关 → `PENDING_REVIEW`，broken 直接拒、不入队）/ `profile.create({ enroll: true })` / `profile.approve`（管理员，**审批人 ≠ 投稿人且不在 `contributors` 列表内**）/ `profile.reject`；
> - `reviewState` 审批轴（独立于 Factory 的 `status`）+ **激活闸**：`instance.create` **与** `instance.transition`(advance) 都对非 `APPROVED` 的 profile 拒 `FORBIDDEN`（新建 + in-flight 实例都拦）；直建 profile（未传 `enroll: true`）无 `reviewState` → 仍即用，向后兼容；
> - **激活后完整性闸**：`profile.update` 改可执行字段（`transitions`/`meta_fields`/`stateTtls`，v1.8 起含 `stateGuards`/`concurrency`/`assistPolicy`）→ **重新 lint + 回落 `PENDING_REVIEW` + 将编辑者追加进 `contributors` + 清审批**（其 in-flight 实例随之冻结，待重审）；元数据改（name/desc）不触发。`approve` 落 **`approvedDigest`**（可执行定义的 sha256 规范化摘要，绑定「批了哪一版」，改一字即变、可验不可抵赖）。

---

## 附录 A. 状态命名约定

Protocol 不强制规定状态枚举，各 Profile 自定义完整状态集。命名遵循以下约定：

- 全部大写，单词间用下划线连接：`DEPOSIT_CONFIRMED`
- 终态建议以 `CLOSED` 或 `CANCELLED` 结尾
- 旁路态建议用 `ON_HOLD`、`DISPUTE`、`ASSIST_REQUIRED` 等语义明确的名称

**贸易履约参考状态集（standard_trade）：**

| 状态 | 说明 | 类型 |
|------|------|------|
| `DRAFT` | 草稿，可自由编辑 | 常规 |
| `DEPOSIT_PENDING` | 待付订金 | 常规 |
| `DEPOSIT_CONFIRMED` | 订金已确认 | 常规 |
| `SOURCING` | 备货/排产中 | 常规 |
| `PACKING` | 包装处理中 | 常规 |
| `BALANCE_PENDING` | 待付尾款（可选） | 常规 |
| `READY_TO_SHIP` | 待发货 | 常规 |
| `DISPATCHED` | 已发货/运输中 | 常规 |
| `ASSIST_REQUIRED` | 等待外部节点回执（§4.3 混合过渡态） | 旁路 |
| `DELIVERED` | 已收货 | 常规 |
| `SETTLED` | 已结算 | 常规 |
| `CLOSED` | 已关闭 | 终态 |
| `ON_HOLD` | 暂停 | 旁路 |
| `DISPUTE` | 争议处理中 | 旁路 |
| `CANCELLED` | 已取消 | 终态 |

---

## 附录 B. 标准事件目录 (Event Catalog)

transition 中的 `event` 字段使用以下标准事件名。事件分三类：

**业务触发（H — 人工或系统操作）**

| 事件名 | 触发时机 | 典型来源 |
|--------|----------|----------|
| `order_submitted` | 订单提交确认 | 销售人工 |
| `payment_received` | 收款到账 | 财务确认 / 支付回调 |
| `credit_approved` | 信用额度审批通过 | 财务审批 |
| `sourcing_started` | 内勤接收备货任务 | 内勤人工 |
| `goods_arrived` | 货品到仓确认 | 仓管确认 |
| `packing_completed` | 包装处理完成 | 仓管确认 |
| `balance_received` | 尾款到账 / 账期豁免 | 财务确认 |
| `dispatched` | 货物离仓，物流单号已录 | 仓管操作 |
| `delivery_confirmed` | 客户签收确认 | 客户 / 物流回调 |
| `dispute_raised` | 客户发起争议 | 客户 / 售后 |
| `dispute_resolved` | 争议协商解决 | 售后人工 |
| `dispute_failed` | 争议协商破裂 | 售后人工 |
| `finance_closed` | 财务核销完成 | 财务人工 |
| `hold_requested` | 请求暂停履约 | 任意角色 |
| `hold_released` | 解除暂停 | 任意角色 |
| `cancel_requested` | 请求取消订单 | 任意角色（需审批） |

**系统回调（Workflow `on_complete` 触发）**

| 事件名 | 触发时机 |
|--------|----------|
| `erp_synced` | ERP 单据同步 workflow 完成 |
| `warehouse_notified` | 仓库通知 workflow 完成 |
| `no_dispute_timeout` | 无争议期满（定时任务触发） |

**命名约定：**
- 全小写，单词间用下划线连接：`payment_received`
- 过去式动词短语，表示"某件事已发生"
- 系统回调事件建议以 `_synced`、`_confirmed`、`_timeout` 结尾，便于区分来源

---

## 附录 C. 标准原因码 (Reason Codes)

history 记录中的 `reason` 字段使用以下标准码：

| 原因码 | 说明 |
|--------|------|
| `MANUAL` | 人工手动操作 |
| `PAYMENT_RECEIVED` | 收款到账触发 |
| `CREDIT_APPROVED` | 信用额度审批通过 |
| `SUPPLIER_CONFIRMED` | 供应商产能确认 |
| `GOODS_ARRIVED` | 货品到仓确认 |
| `DELIVERY_CONFIRMED` | 客户签收确认 |
| `DISPUTE_RESOLVED` | 争议协商解决 |
| `TIMEOUT` | 超时自动触发 |
| `AI_RECOMMENDED` | AI 建议被采纳后触发 |
| `SOURCE_DELETED` | 关联业务实体被删除 |
| `SYSTEM` | 系统自动处理 |
| `LANE_QUEUE_TIMEOUT` | v1.8：共享资源车道排队超时 |
| `LANE_HOLD_TIMEOUT` | v1.8：车道租约持有超过 `maxHoldMs` |
| `LANE_CASCADE` | v1.8：车道持有者异常挂起导致排队单连带挂起 |
| `PREPARE_FAILED` | v1.8：`transition.prepare` 准备算子失败（建议值，可自定义） |

---

## 附录 D. 生产编排配方：父子履约终局联动与异步启动范式

### D.1 父子履约终局联动（消灭业务层 `while (true)` 子单轮询）

当父履约（如套图/批量批处理）需扇出 1 个或 N 个子履约并在子单进入终态时自动推动父单，**严禁在业务算子里开 `while (true)` 定时轮询 `fulfillment.instance.get`**（占用请求线程、服务重启丢失状态）。标准编排直接组合已内置的 `fulfillment.barrier.*` 与 `v1.8` `kind: "barrier_checkin"`：

1. **建屏障（支持 1:1 与 1:N）**：父单扇出前调 `fulfillment.barrier.create`：
   ```json
   {
     "barrierKey": "suite:FL-20261222-0001",
     "expectedCount": 4,
     "ttlMs": 960000,
     "onSettled": {
       "target": "fulfillment",
       "instanceId": "FL-20261222-0001",
       "event": "children_settled",
       "failedEvent": "children_failed",
       "timeoutEvent": "children_timed_out"
     }
   }
   ```
   > 仅编排 1 个子单时传 `expectedCount: 1` 即可复用同一套终局回调，无需单独协议。
2. **建子单携带屏障键**：创建每个子单时写入 `meta.batchBarrierKey = "suite:FL-20261222-0001"`。
3. **子单终态自动打卡**：子单 Profile 在每条进入终态（`COMPLETED` / `FAILED` / `CANCELLED`）的跃迁上挂一条 `kind: "barrier_checkin"` 动作：
   ```json
   {
     "kind": "barrier_checkin",
     "barrierKey": { "var": "instance.meta.batchBarrierKey" },
     "itemId": { "var": "instance.id" },
     "outcome": "DONE",
     "skipIfEmpty": true
   }
   ```
4. **超时与孤儿兜底**：定时巡检调 `fulfillment.barrier.reap` 会在超过 `ttlMs` 时原子结算为 `EXPIRED` 并触发 `timeoutEvent` 推进父单，避免父单永久挂死。

### D.2 异步启动标准范式（严禁进程内 `setImmediate` 野任务）

`fulfillment.instance.create` 固定落库在 `DRAFT` 且不派 `_tasks`。需要「建单即异步开跑且重启可自动续跑」时，按以下三步收口：

1. **幂等建单**：调 `fulfillment.instance.create({ sourceId, profileId, idempotent: true, meta })` 落盘 `DRAFT`。
2. **立即首跳发 `_tasks`**：紧接着调 `fulfillment.instance.transition({ id, event: "start" })` 切到 `DISPATCHED`，由该跃迁声明的 `actions` 经 Router `_tasks` 异步驱动下游算子（自带 `idempotency_key` 与失败入 `ERROR:QUEUE:router` 留痕）。
3. **配置 `stateTtls` 重启自愈**：在 Profile 中声明 `stateTtls.DISPATCHED`（例如 `{ "ttlMs": 300000, "event": "dispatch_timeout" }`）配合 `reap` 定时收割。即使进程在 `_tasks` 尚未投递前崩溃重启，超时收割也会把卡在 `DISPATCHED` 的实例安全拉入重试或人工协办，彻底消除 `setImmediate` 进程内野任务丢单风险。
