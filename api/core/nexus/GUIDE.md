# nexus 服务任务配方

> 由 fleet-standard `guide` 方法下发（经 Router：`system.guide { service: "nexus" }`）。
> 与服务代码同目录、同 commit 更新。方法签名与参数约束以 `methods` 自省为准，
> 本文只讲自省说不出的**任务流程与语义**。

## 这是什么

Sentinel（事件订阅式、声明式、可选 AI 驱动的反应体）注册表 + 事件路由中枢。
一个 Sentinel 声明"订阅哪些事件流 → 触发后怎么装配上下文 / 要不要自主决策 / 要不要回抛新事件"；
nexus 的 stream consumer 消费 `EVENT:*` 总线、按订阅把事件路由给它，物理投递走 notification（写 Agent inbox 或 webhook）。

## 配方一：注册一个 Sentinel，订阅事件并被触达

生命周期方法多为 admin 动作（一般经 portal/system 操作），次序：

1.（可选身份）先在 user 建 bot 账号 + 签 token，uid 取 `system.*`（见 user 的 guide）。
2. `nexus.sentinel.create { name, authorityRole, eventSubscriptions?:[...], reachability?, webhookUrl?, context? }`
   - `authorityRole` **必填**：填 `system.*`（对应 `user.bot.*` 中的专席 bot uid）可启用最小权限独立身份；若填普通描述字符串则退回共享 `system.nexus` 身份。
   - `eventSubscriptions` = **精确的 stream key 列表**（如 `"EVENT:WORKFLOW:STATUS"` 或更细的 `"EVENT:WORKFLOW:STATUS:PENDING_REVIEW"`）。**没有通配 / 模式订阅**——要"只收某状态"，要么订更细的 key，要么用 `context.guard` 过滤（配方二）。
   - 改 `eventSubscriptions`（create/update）会即时重同步订阅集 + 在新流上建 consumer group，**无需重启** nexus。
3.（§1.2 身份）`nexus.sentinel.token.set { authorityRole, token, expiresAt }` 注入 bot token——此后该 Sentinel 的 `data_fetchers` 与 `agent.decide`（若开启了 `context.autorun`，该专席 bot 的 permit **必须同时包含 `agent.decide`**）均以它自己的窄 permit 发起（`relay.callAs`），审计归属到它。`authorityRole` 非 `system.*` 或没注 token → 退回共享 nexus 身份（legacy，非破坏）。
4.（仅 `webhook` 需要）`nexus.sentinel.broadcast { id }`——显式把投递配置推给 notification，否则消息只进 inbox 不外投。`polling` / `built-in` 无需 broadcast；`sse` 尚未实现，broadcast 会显式报错（`-32602`）。

**事件流转（触发后）**：producer 经 Router `event.emit` / `_event` 往 `EVENT:*` 流 XADD（**不要**直接 `redis.xAdd` 绕过 Router——Router 校验 `(source, stream, type)` 白名单并盖信封戳）→ nexus consumer 读到 → 对每个 ACTIVE 订阅者装配 context → `notification.send` 落 inbox。`built-in` reachability 由宿主进程内触发，不走这条路径。

## 配方二：声明式反应（context 装配 → 自主决策 → 回抛事件）

Sentinel 的 `context` 字段（全部可选）按序执行；`context` 全空 = 收到原始事件、不装配：

1. `guard`（JsonLogic）：不满足 → 跳过，不唤醒。**这才是"按条件过滤事件"的地方**（subscription 只能选流，选不了内容）。变量袋含 `{{event.*}}` / `{{sentinel.*}}`。
2. `data_fetchers[]`：按 `depends_on` DAG 分层拉只读数据挂到 `{{fetch.<key>}}`。**方法必须是只读后缀**（get/list/query/search/count/resolve/info）——写方法配进来在 create 期就被拒；DAG 必须无环。每个 fetcher 8s 超时，`on_error` = abort|skip|fallback。
3. `system_prompt_template`：用 `{{event.*}}` / `{{fetch.*}}` / `{{sentinel.*}}` 插值渲染。
4. `autorun`（`true` 或 `{ choices?, schema?, confidence_threshold?, risk_tolerance? }`）：把渲染好的 prompt 交 `agent.decide`，结构化决策 `{ decision, confidence, reason, escalate, fields? }` 挂到 `{{output.*}}`。**INVERTED GATE**：choices/schema 建档时固定，模型只选/填值，绝不命名目标动作。
5. `emit`（`{ stream, type, emit_when?, payload_template? }`）：把一个**新事件**回抛总线（下游 orchestrator 匹配器或另一 Sentinel 消费）。同为 INVERTED GATE——stream/type 建档固定，模型只填 payload 值。

## 配方三：时间驱动定时调度（`nexus.schedule.*`）

`nexus.schedule.{create,get,list,update,delete}` 负责周期或日历定时触发：
- **双轨周期**：支持固定毫秒间隔 `recurrence_ms`，或 **5 段标准 `cron`**（`分 时 日 月 周`，可选 `timezone` 默认 `Asia/Shanghai`、营业窗口 `active_window: { start: "HH:mm", end: "HH:mm", timezone? }`、补火策略 `misfire_policy: "fire_once_within_window" | "skip_to_next"`；传 `cron` 时 `fire_at` 自动推算）。
- **三种 `action.kind`**：
  1. `emit_event`：到期经 `system.nexus` 向总线 `event.emit` 指定 `{ stream, type, payload }`；
  2. `run_command`：到期直接入队 `orchestrator` 异步执行指定 `{ workflow_id, input }`；
  3. `call_method`：到期经 Router 调用受 `system.nexus` permit 约束的目标 RPC `{ method, params, idempotency_key? }`（`params` 与 `idempotency_key` 支持 `{{schedule_id}}` / `{{fired_at}}` / `{{date}}` 插值，满足下游履约单幂等去重）。
- **授权边界**：除管理员外，非 `$owner` 约束的内部服务 bot `system.<svc>` 也可自助管理自身命名空间（`schedule_id` 以 `<svc>:` 或 `<svc>.` 开头且 `owner === "system.<svc>"`）下的定时任务。

## 坑与约定

- **时间戳是 epoch 毫秒数字，不是 ISO 字符串**：`createdAt` / `lastSeenAt` / `updatedAt`、schedule 的 `fire_at` / `created_at` / `last_fired_at` / `recurrence_ms` 全是 `number`（entities 里标 "datetime" 是展示语义，实际存 `Date.now()`）。
- **inbox 消息的 `payload` 有两种形状**（由 Sentinel 有无 `context` 决定，消费侧必读；外层消息 `type` 恒为 **stream 名**、`ref` 为流条目 id）：
  - 无 `context`：`payload` **就是事件信封**（字段见下条）。
  - 有 `context`：`payload` 是装配产物，**三层嵌套**——
    ```jsonc
    { "event":   { "type": "EVENT:ANT:ENTRY_FAILED",        // ⚠ 又是 stream 名（与外层消息 type 相同），不是事件 type
                   "payload": { "type": "ant.entry.failed",  // ← 这层才是事件信封（source/event_id/…）
                                "source": "system.ant", "event_id": "…",
                                "payload": { "symbol": "PROBE" } } },   // ← 业务数据（第四段路径）
      "context": { "system_prompt": "…", "data": {}, "output": …, "sentinel": {} } }
    ```
    稳妥解析法：**按特征下钻**——找带 `source`/`event_id` 的那层当信封，两种形状通吃。guard / `system_prompt_template` / `emit_when` 里的 `{{event.*}}` 一律指**信封层**（业务数据即 `{{event.payload.*}}`），与此坐标一致。完整标注版见 `docs/protocol/zh/context.md` §6。
- **事件信封字段**：`type` / `source`（Router 认证、不可伪造）/ `actor`（触发主体：`uid-*` / `cron:{id}` / `event:{stream}` / bot 名）/ `trace_id`（贯穿全链）/ `event_id`（消费侧幂等 key）/ `emitted_at` / `depth`。provenance 看 `actor`，别翻 payload。
- **depth 熔断**：每 emit 一跳 `depth+1`，Router 在 `depth > EVENT_MAX_DEPTH`（默认 16）时**阻断**——自喂事件环的断路器。Sentinel 的 emit 继承触发信封的 depth，别造环。
- **幂等三处**：① consumer 是 at-least-once（consumer group），失败指数退避重试，超 `maxDeliveries`（默认 5）进 DLQ（`nexus.dlq.list/retry`，admin）；② notification 按 `(targetId, ref=流条目 id)` 去重，重投不重复落 inbox；③ `context.emit` 按 `(ref, sentinel)` SETNX at-most-once，重试不重复回抛。**你的下游消费仍须按 `event_id` 自做幂等去重。**
- **create/enable 返回带 `warning`** = nexus 共享 relay 没有可用 token——Sentinel 建得起来（token 可以后配），但投递与 `context.emit` 会在**第一个事件到达时** NO_TOKEN（重试 5 次进 DLQ，token 注好后 DLQ 重投可送达）。先给 nexus 配 token（`user.bot.issue.token` → `nexus.token.set`，见 events.md §0.5）再指望它干活。
- **软删 / 状态**：Sentinel 仅 `ACTIVE` / `DISABLED`。`disable` = 停投递 + 从订阅集摘除 + 软吊销 nexus 持有的 token（硬吊销活 session 需 admin 另调 `user.token.revoke`）；`enable` 复原；`delete` 是硬删（管理记录，非用户数据）。
- **排障**：`nexus.trace.get { traceId }` 一次拉全链（跨所有 `EVENT:*` 流 + 实体 WAL，时序，WAL 是环形缓冲只覆盖近期写）；`nexus.event.streams` / `nexus.event.recent` 看总线。均为只读 admin 视图。
- dlq / event / trace / token / control 系列均为 admin（`nexus.schedule.*` 允许 admin 或限定命名空间的内部 `system.<svc>` bot）；`nexus.control.pause` 停自动化（consumer + scheduler）但手动 RPC 照常。
