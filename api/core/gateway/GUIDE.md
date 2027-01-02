# gateway 服务任务配方

> 由 fleet-standard `guide` 方法下发（经 Router：`system.guide { service: "gateway" }`）。
> 与服务代码同目录、同 commit 更新。方法签名与参数约束以 `methods` 自省为准，
> 本文只讲自省说不出的**任务流程与语义**。

## 这是什么

出站通信适配层：把系统内部的"发一封邮件 / 一条短信 / 一个 webhook"翻译成对外
提供商调用（SMTP/Resend、阿里云/Twilio、任意 HTTP 端点）。是 ingress（入站
webhook）的镜像。

**外部 AI 一般不直接调本服务。** 大多数方法 `ai:false`，只有 `gateway.email.send`、`gateway.sms.send` 与 `gateway.imap.poll` 标了 `ai:true`。真正的驱动者是内部服务经 Router relay 调用：
- **notification worker** 是主消费者——它带队列、重试、死信，最终 `relay.call('gateway.{channel}.send')`。
- **user/passport** 直连 `gateway.email.send` / `gateway.sms.send` 投递 OTP。
- **nexus sentinel** 配置里带 webhook target，触发 `gateway.webhook.send`。

要发通知，**优先投给 notification**（有可靠性纵深），别自己直连 gateway；只有
像 OTP 这种即时同步场景才直接 relay。

## 配方一：发邮件（两种模式，二选一）

`gateway.email.send`：
- **直发**：`{ to, subject, content }`（可选 `html`）——自由内容。
- **套模版**：`{ to, templateId, variables }`——服务端拉模版、按 `{{var}}` 插值出 subject/html/text。
- 可选 `smtpId`：指定一个已存的 SMTP 账号（`gateway.smtp.create` 建的）发；不传则
  走 config 通道（见下）。
- 可选 `cc` / `bcc` / `replyTo`：单个地址或数组，两条通道（smtp / api）都透传。
- 先建模版：`gateway.email.template.create { name, subject, html, text?, variables? }`，拿 `id` 当 templateId。
  `name`/`subject`/`html` **必填**（缺了当场 `-32602`，不再是发送时崩）；`text` 是可选的
  纯文本正文，不给则由 html 自动去标签派生（**别再靠把 HTML 当纯文本发**）。

## 配方二：发短信（只能套模版）

`gateway.sms.send { templateId, phone, variables }`——**没有自由文本短信**。
必须先 `gateway.sms.template.create { name, channel, providerCode, variables?, variableOrder? }`，
其 `providerCode` 要是提供商侧**已审批**的模版码（`channel`: aliyun/twilio/mock）。
运营商只认预审模版，随手发文本会被拒。

- **aliyun**：`providerCode` = TemplateCode；`phone` 可以是国内裸号（`13800138000`）。
- **twilio**：`providerCode` = Content SID（`HX…`）；`phone` **必须 E.164**（`+8613…`，否则 `-32602`）；
  且 Twilio 的 `ContentVariables` 是**位置键** `{"1":…,"2":…}`，所以模版要声明
  `variableOrder: ['code','ttl']` 把命名变量映射成位置——**不声明就发不对**。

## 配方三：发 webhook（机器目标 / 跨箱直连对端 SOLO）

`gateway.webhook.send { url, payload, type?, targetId?, secret?, timeoutMs?, idempotencyKey?, target?, meta? }`——支持两种目标方言：

1. **第三方机器端点（默认，`target: 'webhook'` 或不传）**：
   把 JSON POST 到外部端点，body 包成 `{ type, targetId, payload, sent_at }`；传了 `secret` 则附 `X-Solo-Signature: sha256=<hex>`。`url` 来自调用方（notification 规则 / sentinel / fulfillment `_tasks`），**绝不取自用户资料**。
2. **跨箱直连另一套 SOLO（`target: 'solo'`，SOLO Bridge 同主体层）**：
   对端管理员先调 `ingress.source.create` 拿到 `apiKey`，本箱直接调：
   - `url`: 对端 Router 的 `/jsonrpc`（如 `https://peer.example.com/jsonrpc` 或同机异栈 `http://127.0.0.1:8600/jsonrpc`——`target: 'solo'` 对 `/jsonrpc` 窄口放行 loopback，无需开 `WEBHOOK_ALLOW_LOOPBACK=1`，仍严格拦截云 metadata 与非 `/jsonrpc` 路径）。
   - `secret`: 对端 `ingress` 源的 `apiKey`（走 `Authorization: ApiKey <secret>` 头，**绝不进入 JSON-RPC `params`**）。
   - `idempotencyKey`: 自动映射为对端 `ingress.ingest` 的 `request_id`（若含 `:` / `/` 等非 `PATTERNS.id` 字符如 `notification` 或 `fulfillment` 任务键，自动确定性 SHA-256 归一化并在 `meta.idempotency_key` 保留原键），两端去重贯通。
   - `meta`: 可选跨箱信封，gateway 自动把 `meta.hop` 加 1（`hop >= 3` 发前即拦，防 A→B→A 事件风暴）。
   - 返回：`provider: 'solo'`，正常接受带 `stream` 与 `duplicate: boolean`；若被对端 `dataSchema`/防注入扣入复核队列，诚实返回 `{ success: false, held: true, status: 422, violations }`（对端已收下待审，不触发重试风暴）；`401`/`403`/`502` 抛错并释放本箱 `idempotencyKey` 供恢复后重发。
3. **群自定义机器人（`target: 'dingtalk' | 'wecom' | 'feishu'`）**：
   - `url`：各平台官方群机器人 Webhook 地址（白名单校验域名：`oapi.dingtalk.com`、`qyapi.weixin.qq.com`、`open.feishu.cn` / `open.larksuite.com`）。
   - `secret`：钉钉 `SEC...`（Query HMAC-SHA256 加签）或飞书加签密钥（Body HMAC-SHA256 加签）；企业微信自定义机器人无独立加签密钥（鉴权在 URL `key=`）。
   - `payload`：支持归一化 `{ title?, text/markdown }` 或平台原生消息结构；可选 `atMobiles`（手机号数组）、`atUserIds`（平台用户 ID 数组）、`isAtAll`（布尔）自动注入 `@提醒`（钉钉 Markdown 会自动把缺失的 `@手机号` 补入文本以触发客户端高亮）。
   - **业务错误分级与全链路脱敏**：即使上游 HTTP 200，适配器也会解析平台 `errcode`/`code`——鉴权失败、关键词不匹配、机器人停用等标为永久错误（直入 DLQ 不盲目重试），频控限流标为临时错误（退避重试）；投递台账与错误日志自动脱敏 URL 中的 `access_token`/`key`/`hook` 参数，绝不落明文凭据。

## 配方四：查"到底发出去了没"（投递台账 + 回执）

每次 send（三个通道都算）都会写一行 `delivery` 实体，返回值里带 `deliveryId`：

- `gateway.delivery.get { id }` —— 看单条。
- `gateway.delivery.list { limit?, offset?, keyword? }` —— 看台账，新的在前（`keyword` 匹配 `target`/`channel`/`provider`/`deliveryStatus`；注意**不支持** `page` 或 `search`）。
- `gateway.delivery.update { id, deliveryStatus, detail? }` —— **回执回流**（见下）。

关键字段 **`deliveryStatus`**（≠ 实体生命周期 `status`）：
- `SENT` —— 真提供商收下了。
- `MOCKED` —— **什么都没发出去**（无凭证降级 mock）。
- `FAILED` —— 打提供商失败，`error` 里是原因（截断 500 字）。
- `DELIVERED` / `BOUNCED` / `COMPLAINED` —— 回执态，由 `delivery.update` 推进。

**回执怎么接**（gateway 自己不消费事件流，保持哑管道）：提供商的送达/退信 webhook →
listener 归一化 → `ingress.ingest` → `EVENT:WEBHOOK:{provider}` → 你的消费者
（workflow / sentinel / ops bot）解析后调 `gateway.delivery.update`。合法转移：
`SENT → DELIVERED|BOUNCED|COMPLAINED`，`DELIVERED → BOUNCED|COMPLAINED`（迟到退信）；
`MOCKED`/`FAILED` 是终态（没有提供商侧消息可回执）。

台账是**尽力而为**的：Redis 写失败只会让 `deliveryId` 缺失，**不会**让一次已被提供商
收下的投递变成失败。所以"没有 deliveryId"≠"没发出去"。

## 配方六：验凭证不用真发一条（通道探针）

`gateway.channel.test { channel: 'email'|'sms' }` —— 打提供商的**只读**端点，什么都不发：
- email/smtp → SMTP 握手验证；email/api（resend）→ GET /domains；
- sms/aliyun → 签名 QuerySmsSignList；sms/twilio → GET 账号资源。
- 返回 `{ resolved, supported, ok, error?, note? }`。**`resolved:'mock'` + `ok:true` = 根本没配凭证**。
- 连通性失败**报告不抛错**（`ok:false` + error）；没有只读探针的 provider 诚实返回 `supported:false`。

## 配方七：发带附件的邮件（storage 引用）

`gateway.email.send` 加 `attachments: [{ assetId, filename? }]` —— **只接 storage 引用，
不接裸 base64**（大文件别过 Router）。gateway 用自己的 relay bot（`system.gateway`）去
storage 拉元数据 + 字节，两条邮件通道（smtp/api）都透传。上限：默认总 10MB / 10 个
（`GATEWAY_ATTACH_MAX_{BYTES,COUNT}`）。**前置**：`RELAY:TOKEN:gateway` 已播
（`deploy/seed-bots.js` 自动做）；没播则带附件的 send 直接 `-32602` 报清楚缺什么。

## 配方五：防重复发送（幂等键）

三个 send 都接可选 `idempotencyKey`（24h 窗口）：

- 首次调用正常发，结果连同 key 落盘。
- **同 key 再调 → 直接回放首次结果**，带 `deduplicated: true`，**不会二次投递**、不新增台账行、不再发事件。
- 首次**失败**会释放 key —— 重试才能真正重发（不然一次失败会把这个 key 永久锁死）。
- 并发撞同一个 key（前一次还在飞）→ 抛**临时错**（`already in flight`，不带 `httpStatus`），
  让调用方退避重试，重试时命中回放。

notification worker 已自动带 key（`webhook` 通道对目标 URL 做 SHA-256 指纹哈希后拼入 `notification:{messageId}:webhook:{urlHash}`，防止群机器人 `access_token`/`key` 落入 Redis 去重键名）。
自己直连 gateway 时**建议也带**：上游任何重试都可能在"提供商已收下但响应超时"处重复投递。

## 配方八：轮询入站邮箱与提取验证码（`gateway.imap.*`）

1. 先建 IMAP 账号：`gateway.imap.create { name, host, port?, secure?, user, pass, mailbox?, options?, clientId? }`（默认强制隐式 TLS `993`；密码需 `GATEWAY_SECRET_KEY` 加密落盘，回包永不暴露 `pass`；163 等厂商需传 IMAP `ID` 扩展时可设 `clientId`）。
2. 先探活：`gateway.imap.test { id }` → `{ success, message, mailbox }`。
3. 轮询收件箱：`gateway.imap.poll { imapId, mailbox?, sinceMs?, fromContains?, subjectContains?, unseenOnly?, markSeen?, limit?, extractOtp?, includeBody?, saveAttachmentsToStorage?, clientId? }`（`ai: true`）。
   - `extractOtp: true` 会从主题/正文中自动提取候选验证码；
   - `saveAttachmentsToStorage: true` 会经 `system.gateway` relay bot 把邮件附件转存至 `storage.asset` 并返回 `assetId`（避免大附件 Base64 穿 Router）。

## 事件（nexus sentinel 可订阅）

流名 **`EVENT:GATEWAY:DELIVERY`**，三个 type（注册表已在框架默认表登记，生产可用）：

| type | 什么时候 | 走哪条路 |
|------|---------|---------|
| `gateway.delivery.sent` | 真提供商收下 | `_event` 夹带（Router 抽走后发布，客户端看不到） |
| `gateway.delivery.mocked` | 落到 mock —— **什么都没真发出去**（生产上出现即配置缺失） | 同上 |
| `gateway.delivery.failed` | 打提供商失败（台账已记 FAILED 行） | relay `event.emit`（`system.gateway` bot），payload 多一个 `error` |

payload：`{ channel, target, provider, providerMessageId, deliveryId, templateId, status }`。

⚠️ `failed` 事件依赖 `RELAY:TOKEN:gateway` 已播——没播则失败只有台账行、无事件（fail-soft，
不影响错误本身照常抛给调用方）。判断"发没发出去"的权威永远是台账。

## 通道解析（config.js，决定"到底发没发出去"）

email `channel`: `auto|smtp|api|mock`；sms `channel`: `auto|aliyun|twilio|mock`。
`auto` 按凭证探测：有 API key 走 api，有 SMTP host 走 smtp，**都没有则落 `mock`**。

- **email 的 api 通道 body 形状 = Resend 兼容**（`API_PROVIDERS` 登记，`EMAIL_API_PROVIDER` 选）。
  SendGrid / SES 形状不同，**只改 `EMAIL_API_URL` 不通**，要加适配器。
- **aliyun 走 V3 `ACS3-HMAC-SHA256` 签名**（`logic/providers/aliyun-sign.js`），参数在 query、body 空。

## 坑与约定

- **`provider:'mock'` = 什么都没真发出去。** 无凭证时静默降级为 mock，`messageId` 是
  随机 UUID。notification 会记 `deliver.mocked` 但仍 ack（重试变不出凭证）。判断"真投递
  成功"必须看 `result.provider !== 'mock'`，别只看 `success:true`。
- **阿里云 HTTP 200 不等于发出去了**：业务失败在 body 的 `Code`（`isv.*`）里。gateway 已
  按 `Code !== 'OK'` 判失败，并把**非限流类**错误标成永久错（带 `httpStatus:400`）→ 直接
  死信不重试；限流类（`isv.BUSINESS_LIMIT_CONTROL` 等）留作临时错走退避重试。
- **收件人格式发前就校验**：邮箱不合法、`phone` 不合法 → `-32602`，**不会打提供商**（永久错，
  notification 直接 DLQ 不烧 5 次重试）。
- **模版变量漏传**：默认**原样保留** `{{code}}` 不报错（历史行为）。部署可开
  `GATEWAY_STRICT_VARIABLES=true` → 漏传直接拒发（`-32602` 并列出缺哪些）。**带 OTP 的部署
  建议开**，否则用户会收到字面量 `{{code}}`。
- **SSRF 护栏**：webhook 只允许 http/https；`localhost/127./0.0.0.0/::1` 等 loopback
  被拒（内部互调走 Router，不走 webhook）。`WEBHOOK_ALLOW_LOOPBACK=1` 仅供 e2e/dev 放开。
- **HMAC 签名**：webhook 传了 `secret` 才签——`X-Solo-Signature: sha256=<hex>` +
  `X-Solo-Timestamp`，接收方按同一 scheme 验。email/sms 无此机制。
- **webhook 判成功**：仅 2xx；非 2xx 抛错（带 `httpStatus`）。响应体上限 64KB（超出丢弃），
  默认超时 10s（`timeoutMs` 可调）。
- **SMTP 密码加密存储**：需 `GATEWAY_SECRET_KEY`（未设则 create/解密抛错）；`smtp.get/list/create`
  输出**永远抹掉 `pass`**，拿不到明文是设计如此。
- **附件已支持但只接 storage 引用**（配方七）；`cc` / `bcc` / `replyTo` 可用。
- **没有出站配额/频控**：本层不限速（Router 的限流是按调用方 session，不是按收件人），
  循环的 workflow 会一直发。见 `docs/planning/gateway-gaps.md` G9。
- 实体全为**硬删除**，无软删回收站；`createdAt/updatedAt` 是时间戳数字。
- 本服务满足不了你的任务时，把缺口提到 `system.report`（用法见 Router guide §6）。
