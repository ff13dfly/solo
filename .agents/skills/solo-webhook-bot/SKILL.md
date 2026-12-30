---
name: solo-webhook-bot
description: SOLO 框架原生群机器人（钉钉 `dingtalk` / 企业微信 `wecom` / 飞书 `feishu`）接入与运维统一指南。凡在任意 SOLO 下游系统中配置群告警/通知机器人、调用 `notification.config.set` / `notification.send` 或 `gateway.webhook.send`、处理 `@指定成员`（手机号 `atMobiles` / `atUserIds` / `isAtAll`）、区分三平台消息格式与加签协议、排查机器人限流/鉴权/死信（DLQ）或执行脱敏安全核查时必调。
---

# solo-webhook-bot — SOLO 原生群机器人接入与实战指南

> **唯一真源**：`/Users/fuu/Desktop/AI/solo/.agents/skills/solo-webhook-bot/SKILL.md`（全局 `~/.gemini/antigravity-cli/skills/solo-webhook-bot` 软链至此）。
> **最低版本要求**：
> - 钉钉群机器人（`target: 'dingtalk'`）+ 全链路脱敏：`SOLO >= v1.4.8`
> - 企业微信（`target: 'wecom'`）+ 飞书/Lark（`target: 'feishu'`）：`SOLO >= v1.4.9`（或 `solo` `main` `>= 9c9d95e`）
> **核心实现**：[webhook.js](file:///Users/fuu/Desktop/AI/solo/api/core/gateway/logic/webhook.js)、[webhook-dingtalk.js](file:///Users/fuu/Desktop/AI/solo/api/core/gateway/logic/webhook-dingtalk.js)、[webhook-wecom.js](file:///Users/fuu/Desktop/AI/solo/api/core/gateway/logic/webhook-wecom.js)、[webhook-feishu.js](file:///Users/fuu/Desktop/AI/solo/api/core/gateway/logic/webhook-feishu.js)、[config.js](file:///Users/fuu/Desktop/AI/solo/api/core/notification/logic/config.js)

---

## 0. 架构与安全红线（接入前必读）

1. **禁止业务服务直连群机器人 API**：严禁在业务代码里手写 `fetch` / `axios` / `https.request` 拼钉钉/企微/飞书 Webhook 或自行做 HMAC 加签；统一走 SOLO 原生通道：
   - **生产业务通知首选 `notification.config.set` + `notification.send`**：自带异步队列、指数退避重试、基于哈希 URL 的幂等去重、永久失败直进死信（DLQ）与脱敏管理。
   - **同步探测 / 一次性直发 / `_tasks` 直派走 `gateway.webhook.send`**：无需写通知规则，直接返回 `{ success, status, provider, messageId }`。
2. **凭据与个人隐私零落盘铁律**：
   - 严禁把真实机器人 `access_token`、`key`、飞书 `hook/<token>`、加签 `secret` 或员工明文手机号写进代码仓库、文档、Skill 或测试用例。
   - 生产凭据只通过 `notification.config.set` 写入目标系统的 SOLO Redis 配置（读取时自动脱敏），联调脚本仅通过环境变量临时传入内存。
3. **仅限公司/机器人目标（Machine Target）**：群机器人 URL 必须来自管理员维护的配置规则，绝不取自外部用户输入或普通用户资料（防 SSRF）。

---

## 1. 三大平台协议与能力速查表

| 维度 | 钉钉 (`target: 'dingtalk'`) | 企业微信 (`target: 'wecom'`) | 飞书 / Lark (`target: 'feishu'`) |
| :--- | :--- | :--- | :--- |
| **生产 URL 白名单** | `https://oapi.dingtalk.com/robot/send?access_token=<token>`（精确单 `access_token`） | `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<key>`（精确单 `key`） | `https://open.feishu.cn/open-apis/bot/v2/hook/<token>` 或 `open.larksuite.com`（禁 query/fragment） |
| **安全校验（加签）** | 可选 `secret`（`SEC...`）：URL 注入毫秒级 `timestamp` + `encodeURIComponent(Base64(HMAC-SHA256(secret, "${ts}\n${secret}")))` | 无加签（靠 `key` 鉴权） | 可选 `secret`：JSON 顶层注入**秒级** `timestamp` + `Base64(HMAC-SHA256(key="${tsSec}\n${secret}", msg=""))` |
| **支持消息类型** | `markdown`（默认）、`text`、`link`、`actionCard` | `markdown`（默认）、`markdown_v2`、`text`、`news`（≤8条）、`template_card` | `interactive`（默认，支持 `markdown` 简写自动转卡片）、`text`、`post`、`share_chat` |
| **支持 `@` 方式** | `atMobiles`（手机号）、`atUserIds`（企业 userId）、`isAtAll` | `text` 支持 `atMobiles`/`atUserIds`/`isAtAll`；`markdown` 仅支持 `atUserIds`（自动追加 `<@userid>`） | **仅支持 `atUserIds`（`open_id`/`user_id`）与 `isAtAll`，不支持手机号 `@`** |
| **中文姓名能否直接 `@`** | ❌ 不能（只认手机号或 `userId`） | ❌ 不能（只认手机号或 `userid`） | ❌ 不能（只认 `open_id` / `user_id`） |
| **成功回执 `messageId`** | `dt-<sentAt>` | `wc-<sentAt>` | `fs-<sentAt>` |

---

## 2. 生产标准接入：`notification.config.set` + `notification.send`

### 2.1 分两层管理信息（避免代码里写死手机号和机器人）

1. **机器人凭据 + 固定责任人 → 放 `notification.config.set`**（管理员配一次即可）：
   - 按 `targetId`（如 `'ops-alerts'` / `'finance-ops'`）与消息 `type`（如 `'invoice.failed'`）绑定机器人规则。
   - 某类告警固定 `@` 某几个人时，直接把 `atMobiles` / `atUserIds` 配在规则 `params` 里，业务代码发消息时无需传人选。
2. **动态 `@` 责任人 → 复用系统已有用户/负责人实体**：
   - 如需「按单据创建人 / 店铺运营负责人」动态 `@`，从 SOLO 原生 `core/user`（已有 `phone` 字段）或业务系统的负责人表读取手机号/ID，在发消息时传入 `payload.at`。
   - 只需群播报、不点名个人时，完全不用维护任何手机号或 userId。

### 2.2 配置规则示例（`notification.config.set`）

```json
{
  "method": "notification.config.set",
  "params": {
    "targetId": "ops-alerts",
    "rules": [
      {
        "type": "invoice.failed",
        "channel": "webhook",
        "params": {
          "target": "dingtalk",
          "url": "https://oapi.dingtalk.com/robot/send?access_token=<REAL_TOKEN>",
          "secret": "SEC<REAL_SECRET>",
          "atMobiles": ["13800138000"]
        }
      },
      {
        "type": "sync.report",
        "channel": "webhook",
        "params": {
          "target": "wecom",
          "url": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=<REAL_KEY>",
          "atUserIds": ["zhangsan"]
        }
      },
      {
        "type": "deploy.notice",
        "channel": "webhook",
        "params": {
          "target": "feishu",
          "url": "https://open.feishu.cn/open-apis/bot/v2/hook/<REAL_HOOK_TOKEN>",
          "secret": "<REAL_FEISHU_SECRET>",
          "atUserIds": ["ou_xxxxxxxxxxxx"]
        }
      }
    ]
  }
}
```

### 2.3 业务侧发送消息（`notification.send`）

```json
{
  "method": "notification.send",
  "params": {
    "targetId": "ops-alerts",
    "type": "invoice.failed",
    "ref": "inv-20261230-001",
    "payload": {
      "msgtype": "markdown",
      "title": "开票失败告警",
      "text": "### 开票失败告警\n- 单号：`FL-1001`\n- 原因：税局登录失效\n- 负责人：@13800138000"
    }
  }
}
```

- **动态追加 `@`**：在 `payload.at`（或 `payload` 顶层）传 `atMobiles` / `atUserIds`，会与规则默认名单自动去重合并。
- **单条静默取消 `@`**：在消息中显式传 `payload.at.atMobiles: []`（或 `atUserIds: []`、`isAtAll: false`），即可覆盖规则级默认值，本条消息不 `@` 人。

### 2.4 `config.get` 脱敏与二次 `config.set` 回写规则

- `notification.config.get` 返回时会自动脱敏：
  - `url` 中的 `access_token` / `key` / 飞书 `/hook/<token>` 变为 `xxxx***yyyy`；
  - `secret` 变为 `'********'` 并附带 `hasSecret: true`；
  - 附带 `urlFingerprint`（12 位 SHA-256 指纹）用于同 `targetId` 下多条脱敏 URL 碰撞消歧。
- **管理后台做「读取 → 改部分字段（如改 `atMobiles`）→ 原样回写 `config.set`」时**：
  - 保留原规则返回的脱敏 `url`、`urlFingerprint`、`secret: '********'`（或 `hasSecret: true`），服务端会自动无损恢复底层真实凭据。
  - **禁止**把脱敏 URL 或 `hasSecret: true` 拷贝到新规则里（服务端 fail-closed 报错 `-32602`）。

---

## 3. 各平台 `@` 提醒与消息格式实测要点

### 3.1 钉钉（`target: 'dingtalk'`）

- **`msgtype: 'text'`（短消息点名最清晰）**：
  - 建议在 `text.content` 中直接写入 `@<手机号>`（如 `"@13800138000 今天天气不错"`）**同时**传 `at: { atMobiles: ['13800138000'], isAtAll: false }`。
  - 钉钉客户端会自动把正文里的 `@13800138000` 替换渲染为蓝色 `@姓名` 并触发强提醒（已在真实钉钉群实测通过）。
- **`msgtype: 'markdown'`（默认，适合结构化告警）**：
  - 钉钉协议规定：`markdown` 消息**必须**在 `markdown.text` 正文中显式包含 `@<手机号>`（或 `@<userId>`）并配合 `at.atMobiles` / `at.atUserIds`，客户端才会高亮并推送提醒；只传 `at` 而不写进正文可能不显示蓝字。
- **通用降级**：不指定 `msgtype` 时，传 `{ title, text }` 或 `{ subject, content }` 甚至任意 JSON 对象，适配器会自动兜底为 `markdown`。

### 3.2 企业微信（`target: 'wecom'`）

- **`msgtype: 'text'`**：支持 `atMobiles`（映射为 `mentioned_mobile_list`）、`atUserIds`（映射为 `mentioned_list`）及 `isAtAll`（自动注入 `@all`）；同时兼容原生 `text.mentioned_list` / `text.mentioned_mobile_list`。
- **`msgtype: 'markdown'`（默认）**：企微官方 Markdown **不支持手机号 `@`**，仅支持 `<@userid>`；传入 `atUserIds` 时适配器会自动把正文未出现的 `<@userid>` 追加到末尾。
- **`msgtype: 'news'`**：`articles` 最多 8 条，`url`/`picurl` 仅允许 `http:` / `https:`。
- **`msgtype: 'template_card'`**：要求提供 `template_card.card_type`，嵌套深度上限 10 层。

### 3.3 飞书 / Lark（`target: 'feishu'`）

- **只能用 `open_id` / `user_id` 做 `@`**（传 `atUserIds`），严禁把手机号塞进 `atUserIds` 期望触发 `@`。
- **`msg_type: 'interactive'`（默认，支持传 `msgtype: 'markdown'` 简写）**：自动拼装宽屏卡片并追加 `<at id=ou_xxx></at>`（或 `<at id=all></at>`）。
- **`msg_type: 'text'`**：自动追加 `<at user_id="ou_xxx"></at>`（或 `<at user_id="all"></at>`）。
- **语法约束**：所有平台的 `atUserIds` / `atMobiles` 均启用严格正则校验，禁止在 `atUserIds` 中塞入 `all` / `@all` 绕过 `isAtAll: false` 或注入标签。

---

## 4. 错误码分级、重试与死信（DLQ）排障

三平台适配器均将上游业务错误码同时映射到 `httpStatus` 与标准 JSON-RPC `code`，跨 Router/Relay 不丢失：

| 错误类型 | 触发条件 | JSON-RPC `code` / HTTP | Worker 行为 | 排查动作 |
| :--- | :--- | :--- | :--- | :--- |
| **无效凭据** | 钉钉 `300001` / 企微 `93000` / 飞书 `19001` | `-32001` / `401` | **永久失败 → 直入 DLQ** | 核对机器人是否被删或 token/key 抄错 |
| **签名/安全策略拒绝** | 钉钉 `310000` / 企微 `93004, 93008` / 飞书 `19021, 19022, 19024` | `-32003` / `403` | **永久失败 → 直入 DLQ** | 核对 `secret`、机器人安全设置（加签/关键词/IP 白名单）及宿主机时钟偏差 |
| **请求体/参数非法** | 其他客户端错误、不支持的 `msgtype`、飞书 `9499` | `-32602` / `400` | **永久失败 → 直入 DLQ** | 检查 `payload` 必填字段、URL 格式与长度限制 |
| **机器人限流** | 钉钉 `130101`（20条/分）/ 企微 `45009`（20条/分）/ 飞书 `11232, 99991400` / HTTP `429` | `-32029` / `429` | **瞬态 → 指数退避重试** | 合并告警消息或调大 `ref` 去重窗口 |
| **上游繁忙/超时** | `errcode=-1` / HTTP `408` (`-32007`) / `5xx` / 非法 JSON | `-32007` / `502` | **瞬态 → 指数退避重试** | 检查出口网络或等待上游恢复 |

**死信排障流程**：
1. 调 `notification.deadletter.list` 查看失败原因与时间（返回结果已全链路脱敏，安全可读）。
2. 修复机器人配置（`notification.config.set`）或出口网络后，调 `notification.deadletter.requeue` 无损重放（底层会保留原始完整凭据重新入队）。

---

## 5. 联调验证与安全自检清单

1. **生产环境严禁开启 `WEBHOOK_ALLOW_LOOPBACK=1`**：该变量仅限本地单元测试 mock 环回地址（且只放行 loopback IP）。
2. **临时真机联调模板**（不写文件、凭据走环境变量、仅打印脱敏回执）：
   ```bash
   DT_URL='<WEBHOOK_URL>' DT_SECRET='<SECRET>' AT_MOBILE='<MOBILE>' \
   node -e '
   const webhook = require("./api/core/gateway/logic/webhook");
   webhook.send({
     target: "dingtalk",
     url: process.env.DT_URL,
     secret: process.env.DT_SECRET,
     payload: {
       msgtype: "text",
       text: { content: `@${process.env.AT_MOBILE} 连通性测试` },
       at: { atMobiles: [process.env.AT_MOBILE], isAtAll: false }
     }
   }).then(r => console.log(JSON.stringify(r))).catch(e => { console.error(e.code, e.message); process.exit(1); });
   '
   ```
3. **上线前核对 4 项**：
   - URL 不含 `userinfo`、非 443 端口、域名尾部点（`.`）或空白/控制字符；
   - `notification.config.get` 与日志输出中无明文 `access_token` / `key` / `/hook/<token>` / `secret`；
   - 需要点名提醒的场景已在规则或业务实体的负责人字段中维护对应标识（钉钉/企微用手机号或 `userId`，飞书用 `open_id`/`user_id`）；
   - 高频告警已带业务去重键 `ref`，防止撞上 20 条/分钟限流。
