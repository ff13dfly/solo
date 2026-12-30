# Gateway & Notification 原生支持钉钉群自定义机器人（加签 Webhook）投递

- **提交日期**：2026-12-30
- **来源仓库**：`finance`（当前运行时 `.solo-version = v1.4.5`）
- **关联核心服务**：`api/core/gateway`（`webhook.js` / `index.js` / `introspection.js`）、`api/core/notification`（`worker.js` / `config.js`）
- **当前状态**：已落地（`v1.4.8`）

---

## 一、业务背景与跨项目通用价值

在 `finance` 自动开票履约闭环中，当销方主体触发税局受限（如风险纳税人限制开票 `tax_risk_blocked`、小规模季度 30 万免税线预警、全年 450 万硬红线拦截、月度可用授信额度不足）或受限解除恢复开具时，需要按「受限主体 → 在营店铺 → 所属渠道」自动向钉钉内部群发送结构化 Markdown 通知卡片并 `@对应渠道负责人`，形成受限告警与解除恢复闭环。

除 `finance` 之外，该能力对整个 SOLO 生态具备直接复用价值：
- `notification` 自身的 `ops.dlq_depth` 死信告警、`nexus.sentinel` 巡检异常、`fulfillment` 人工协助挂起（`ASSIST_REQUIRED`）均可直接复用 `notification.send` 触达钉钉群，天然享有 24h `ref` 幂等去重、指数退避重试与死信队列（DLQ）托管；
- `catalog`、`amazon`、`meli` 等业务系统无需各自私建出站适配层或绕过 `gateway` 直连公网。

---

## 二、现状核实与 3 处框架缺口（基于 `v1.4.5` 源码）

`api/core/gateway/logic/webhook.js` 文件头注释已明确其定位包含 `chat-ops bots`，且 `gateway.webhook.send` 已具备按 `target` 分发多协议的结构（当前支持 `webhook` 与 `solo`）。但对照钉钉群自定义机器人（加签模式）实测，存在 3 处阻断性缺口：

### 缺口 1：请求体信封与加签方式不兼容钉钉机器人协议
- **现状**（`api/core/gateway/logic/webhook.js:97-178`）：
  - `targetMode` 仅允许 `'webhook'` 或 `'solo'`；
  - 默认 `'webhook'` 模式固定发送 SOLO 信封 `{"type","targetId","payload","sent_at"}`，并将 HMAC-SHA256 签名放在 `X-Solo-Signature` Header 中。
- **钉钉机器人要求**：
  - 顶层 JSON 必须为钉钉消息体（如 `{"msgtype":"markdown","markdown":{"title":"...","text":"..."},"at":{"atMobiles":[...],"isAtAll":false}}`），收到 SOLO 信封会直接返回 `errcode: 300001 / msgtype missing`；
  - 开启「加签」安全策略时，必须将 `timestamp`（epoch ms）与 `sign = encodeURIComponent(Base64(HMAC-SHA256(secret, "${timestamp}\n${secret}")))` 追加至请求 URL query（`&timestamp=...&sign=...`），而非放进 HTTP Header。

### 缺口 2：钉钉业务错误常返回 HTTP 200，导致静默假成功与错误重试策略失灵
- **现状**（`api/core/gateway/logic/webhook.js:285-290`）：
  - 非 `solo` 模式仅检查 `res.statusCode >= 200 && res.statusCode < 300` 即 `resolve({ success: true })`。
- **钉钉实际行为**：
  - 签名错误/关键词不匹配（`errcode: 310000`）、`access_token` 无效（`errcode: 300001`）、触发每分钟 20 条限流（`errcode: 130101`）等场景，钉钉常返回 **HTTP 200** + `{"errcode": <非0>, "errmsg": "..."}`。
  - 若不解析响应体并按 `errcode` 分级映射 `httpStatus`，`notification` worker 会误判投递成功；且无法让 `worker.js:65-70` 的 `isPermanent()` 区分「配置/签名永久错误（直进 DLQ）」与「频控限流（429 指数退避重试）」。

### 缺口 3（安全红线）：Webhook URL 中的 `access_token` 与 `secret` 存在明文泄露面
- **现状**：
  1. `api/core/gateway/logic/index.js:371-395` 将原始 `url` 原样打入 `logger.info`、写入 `ledger.run({ target: url })`（可经 `gateway.delivery.list` 查出）并拼进审计键 `insert(\`webhook:${url}\`, { url })`；
  2. `api/core/notification/logic/config.js:28-34` 的 `notification.config.get` 与 `deadletter.list` 原样返回 `rules[].params`（含 `url` 中的 `access_token` 与加签 `secret`）。
- **风险**：钉钉（以及后续飞书/企微/Slack）群机器人的 `access_token` 位于 URL query 参数中，本身等同于发送凭据，落盘进日志、台账或列表接口会造成凭据扩散。

---

## 三、建议设计方案（最小侵入、零新增方法）

### 1. 优先扩展 `gateway.webhook.send` 的 `target: 'dingtalk'` 模式
不建议另起平行 RPC 方法，优先沿用 `target: 'solo'` 的扩展范式，在 `gateway.webhook.send` 中新增 `target: 'dingtalk'`（实现可拆分为独立模块 `api/core/gateway/logic/webhook-dingtalk.js`，便于后续同构扩展 `feishu` / `wecom`）：

- **零破坏兼容**：
  - `notification/logic/config.js` 的 `channel` 白名单保持 `['email', 'sms', 'webhook', 'none']` 不变；
  - `notification/logic/worker.js:136-138` 已将规则 `params` 原样展开透传给 `gateway.webhook.send`（`{ ...params, idempotencyKey, type, targetId, payload }`），在 `notification.config.set` 中配置如下规则即可端到端生效：
    ```json
    {
      "type": "tax.restricted",
      "channel": "webhook",
      "params": {
        "target": "dingtalk",
        "url": "https://oapi.dingtalk.com/robot/send?access_token=...",
        "secret": "SEC...",
        "atMobiles": ["13800138000"]
      }
    }
    ```
  - 既有的 `permit` 白名单（`gateway.webhook.send`）与 `nexus.sentinel.broadcast` 均无需变更。

### 2. 钉钉协议校验、加签与载荷适配契约
1. **严格白名单校验（fail-closed）**：
   - 仅允许 `https:` 协议（`WEBHOOK_ALLOW_LOOPBACK === '1'` 时放行 loopback 供单测）；
   - `hostname` 白名单锁死 `oapi.dingtalk.com`，`pathname` 锁死 `/robot/send`，且 query 必含非空 `access_token`；
   - 沿用现有 `safeLookup` DNS 解析后私网/保留 IP 校验、禁止 3xx 跨源重定向跟随、保留 `MAX_RESPONSE_BYTES`（64KB）与 `timeoutMs` 护栏。
2. **加签注入**：
   - 当 `secret` 非空时，使用 `clock.now()` 生成毫秒时间戳 `timestamp`；
   - 计算 `sign = encodeURIComponent(crypto.createHmac('sha256', secret).update(\`${timestamp}\n${secret}\`).digest('base64'))`；
   - 追加到请求路径 query（`timestamp`、`sign`），若原 URL 已带过期 `timestamp`/`sign` 参数应覆盖而非重复拼接。
3. **载荷适配（同时支持原生卡片与通用 `notification` 降级）**：
   - 允许白名单 `msgtype`：`markdown`、`text`、`link`、`actionCard`；
   - **快捷 Markdown 构造**：当 `payload` 未显式传 `msgtype` 或 `msgtype === 'markdown'` 时，支持直接传入 `{ title, text, at?, atMobiles?, atUserIds?, isAtAll? }` 自动装配为钉钉标准结构；
   - **通用告警自动降级**：若来自 `ops.dlq_depth` / `nexus.sentinel` 等只传 `{ subject, content }` 或任意对象的通知，自动降级为 `markdown`（`title = payload.title || payload.subject || \`[${type}]\``，`text = payload.text || payload.content || JSON.stringify(payload)`），使框架现有通知零改造即可推钉钉；
   - **`at` 合并规则**：单条消息 `payload.at` / `payload.atMobiles` 优先并与规则级静态 `params.atMobiles` / `params.atUserIds` 去重合并（若 `payload.at.isAtAll === false` 或显式传 `atMobiles: []` 则允许单条覆盖）。
4. **响应解析与错误分级**：
   - 必须解析响应 JSON：仅当 `res.statusCode >= 200 && res.statusCode < 300 && body.errcode === 0` 时返回 `{ success: true, status: 200, provider: 'dingtalk', messageId: \`dt-${sentAt}\` }`；
   - 业务错误分级（对齐 `notification/logic/worker.js` 的 `isPermanent` 语义）：
     - **可重试（非永久）**：`errcode === 130101`（触发每分钟 20 条频控）→ `httpStatus = 429`；上游返回非法 JSON / 5xx → `httpStatus = 502`；
     - **永久失败（直进 DLQ）**：`errcode === 300001`（token 无效）→ `httpStatus = 401`；`errcode === 310000`（签名/关键词/IP 校验不通过）→ `httpStatus = 403`；其他客户端参数错（如缺少字段/超长）→ `httpStatus = 400`；
   - 报错信息仅保留 `errcode` 与截断后的 `errmsg`，绝不回显 `url` 明文或 `secret`。

### 3. 凭据脱敏与安全护栏（建议一并修补，全 `webhook` 模式受益）
1. 在 `gateway` 增加统一 `redactWebhookUrl(rawUrl)`：对 URL query 中的敏感参数（`access_token`、`token`、`sign`、`secret`、`key`、`api_key` 等）及 URL userinfo 统一脱敏（如 `access_token=abcd***wxyz`），用于：
   - `logger.info` 输出；
   - `ledger.run({ target: safeUrl })` 与 `gateway.delivery.get / list`；
   - `insert(\`webhook:${safeUrl}\`, { url: safeUrl, ... })` 审计记录；
   - 错误消息与 `idempotencyKey` 计算前后的日志字段（注意：`notification` 侧 `idempotencyKeyFor` 如需区分同域名不同机器人，应对 `params.url` 取 SHA-256 短哈希，避免在幂等键或日志里出现明文 `access_token`）。
2. 在 `notification` 侧增强敏感规则保护：
   - `notification.config.get` 与 `notification.deadletter.list` 返回时对 `params.secret` 替换为脱敏掩码（或返回 `hasSecret: true`），对 `params.url` 做 query 凭据脱敏；
   - `notification.config.set` 支持在提交更新时若 `params.secret` 为脱敏掩码/省略且 `target` 匹配既有规则，可安全保留原密钥（避免管理端回显后保存把密钥覆盖成掩码或清空）。

---

## 四、建议验收标准与单测矩阵

1. **协议与加签**：验证 `target: 'dingtalk'` 的 `timestamp + "\n" + secret` HMAC-SHA256 Base64 URL-encode 与钉钉官方测试向量逐字节一致，且 `markdown` / `text` / `link` / `actionCard` 及通用 `{ subject, content }` 降级渲染均符合钉钉 schema，`atMobiles` / `atUserIds` / `isAtAll` 正确合并。
2. **HTTP 200 业务错误分级**：
   - Mock 返回 HTTP 200 + `{"errcode":0,"errmsg":"ok"}` → `success: true, provider: 'dingtalk'`；
   - Mock 返回 HTTP 200 + `{"errcode":310000,"errmsg":"sign not match"}` → reject 且 `httpStatus: 403`（`notification` worker 判定 `permanent: true` 直进 DLQ，不重试）；
   - Mock 返回 HTTP 200 + `{"errcode":130101,"errmsg":"rate limit"}` → reject 且 `httpStatus: 429`（`notification` worker 触发指数退避重试）。
3. **SSRF 与目标白名单**：非 `https://oapi.dingtalk.com/robot/send`（含 `http://`、其他域名、错误 path、缺失 `access_token`、解析至私网 IP）在 `WEBHOOK_ALLOW_LOOPBACK !== '1'` 时一律 `400 / -32602` 拒绝。
4. **零凭据泄露回归**：断言单次投递后，日志输出、`gateway.delivery.list`、`gateway.delivery.get`、Redis 审计记录、`notification.config.get`、`notification.deadletter.list` 及异常 `Error.message` 中均不含明文 `access_token`、`sign` 或 `secret`。
5. **端到端 `notification` 闭环**：通过 `notification.config.set` + `notification.send({ targetId, type, payload, ref })` 验证同 `ref` 24h 去重、限流 429 重试后成功、以及 `idempotencyKey` 防重复推送。

---

## 五、上游业务方使用方式预览（`finance` 侧）

待 SOLO 落地并发布新 bundle 后，`finance` 只需：
1. 在 `company.channel` / `company.store` 或全局设置中维护各业务群机器人的 `notification.config.set` 规则（按国内事业部「财务群 + 国内开票协同群」或「财务 + B端/C端/业务部 4 分群」配置）；
2. 在税局受限（`tax_risk_blocked`、30 万/450 万额度红线、授信额度不足）与「主体核实」解除受限时，直接 `relay.call('notification.send', { targetId, type, payload, ref })`，零自建出站客户端与重试队列即可完成通知闭环。
