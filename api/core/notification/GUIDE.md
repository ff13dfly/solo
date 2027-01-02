# notification 服务任务配方

> 由 fleet-standard `guide` 方法下发（经 Router：`system.guide { service: "notification" }`）。
> 与服务代码同目录、同 commit 更新。方法签名与参数约束以 `methods` 自省为准，
> 本文只讲自省说不出的**任务流程与语义**。

## 这是什么

系统通知的**存储 + Inbox + 投递路由**引擎。`notification.send` 把消息落库并写进
收件人的 Inbox，后台 worker 再按投递规则异步触达（email / sms / webhook 经 gateway），
自带退避重试 + 死信队列。事务性消息（OTP、验证码等实时且无需存档的）**不走这里**，
业务服务直连 gateway。

## 配方一：可靠地发一条系统通知

1. `notification.send { targetId, type, payload, sourceId?, ref? }`
   - `targetId`：收件人（uid、角色组标识或 agent_id），也是 Inbox 的寻址键。
   - `type`：**必填**——语义化命名（`workflow.completed` / `system.alert` / `custom` …），delivery 规则按它匹配。
   - `payload`：调用方自定义消息体。
   - `sourceId`：可选发件人标识（溯源展示用）。
2. 返回 `{ id, status, queued }`：`queued` = 命中的投递规则条数；`0` = 无匹配规则（仅落了 Inbox）。

**幂等性（重要）**：只有传了 `ref` 才去重。同 `(targetId, ref)` 在 `dedupTtlSec`
（默认 **24h**）内重复 send 只建一条消息，直接返回既有 `id` + `status:'duplicate'`
+ `queued:0`。批量灌消息 / 重试链路**务必带上稳定 ref**（如来源事件 id、workflow id），
中断后可整批重跑。不传 ref = 每次都新建一条，无法去重。

## 配方二：收件人拉取并确认自己的 Inbox（模式 C）

1. `notification.inbox.list { targetId, unreadOnly?, limit?, offset? }` → `{ items, total }`
   - 默认 `unreadOnly: true`，按 `createdAt` **倒序**（新消息在前）窗口过滤，默认 `limit: 20`（亦兼容旧 `page`/`pageSize`）。
2. 处理完调 `notification.inbox.ack { ids }` 把这些标为已读（`status` unread→read）。
   ack 幂等，已读的自动跳过。

消息只有 `unread` / `read` 两态，**没有删除、无软删**——处理过就 ack，别指望能删掉。

## 配方三：配置投递通道（把通知推到 Inbox 之外，含群机器人 Mode A）

1. `notification.config.set { targetId, rules }`，`rules = [{ type, channel, params }]`。
   `type` 用 `'*'` 匹配全部类型；`channel ∈ email | sms | webhook | none`（`sse` 尚未实现，配置时显式 fail-closed 拒收 `-32602`）。
   - `channel: 'webhook'` **已完整打通 `gateway.webhook.send`（模式 A）**：`params` 支持 `{ url, secret?, target?: 'webhook'|'solo'|'dingtalk'|'wecom'|'feishu', timeoutMs?, atMobiles?, atUserIds?, isAtAll? }`，可直推外部 HTTP 端点、跨箱 SOLO 栈或钉钉/企业微信/飞书群机器人。
   - **凭据回读脱敏与无损部分更新**：`notification.config.get` 与 `notification.deadletter.list` 会自动对 webhook URL 查询串脱敏并剥离明文 `secret`（仅返回 `hasSecret: true` 与 `urlFingerprint`）。后续再次调用 `notification.config.set` 修改同槽位规则（如增删 `@手机号`）时，若沿用脱敏 URL 或省略 `secret`，服务端会按 `urlFingerprint` **自动回填原明文 URL 与 `secret`**，不会覆盖弄丢凭据。
2. **依赖顺序**：先 `config.set` 定规则，之后该 `targetId` 的 send 才会入投递队列；
   已发的旧消息不追溯。
3. **现实约束**（别把入队当已送达）：
   - email/sms 未配 gateway 凭证时 worker 落到 mock（`provider:'mock'`），记为 `mocked` 并 ack——不是真投递。
   - 无出站地址（用户 profile 没 email/phone 且 params 没给）→ **降级为仅落 Inbox**，不算失败。

> `config.set/get` 在自省里 `ai:false`（不对 AI 广告）；死信与 relay token 系列是管理员方法。

## 坑与约定

- **时间字段是 epoch 毫秒数字**（`createdAt` / `readAt` = `Date.now()`），不是 ISO 字符串——
  别按字符串解析。
- `ref` 一字段两用：既是关联资源 id（溯源）也是幂等键；`sourceId` 是发件人 id，
  `targetId` 是收件人，三者别混。
- 投递失败分两类：**永久失败**（方法不存在 / 参数错 / 权限 / 4xx 非 408·429）直接进死信；
  其余按**指数退避**（base 5s，每次翻倍，上限 5min）重试，最多 5 次后才进死信。
- 死信是管理面：`notification.deadletter.list / requeue`（管理员；`deadletter.list` 输出已脱敏，但 Redis DLQ 原始记录保留完整参数，因此 `requeue` 可无损重投）；单条 requeue 上限 3 次，超了留人工，不再自动重烧。
- `channel` 白名单外的值会被 `config.set` 拒绝；`sse` 会被显式拒绝（未实现）。
- 本服务满足不了你的任务时，把缺口提到 `system.report`（用法见 Router guide），
  不要静默放弃或绕野路子。
