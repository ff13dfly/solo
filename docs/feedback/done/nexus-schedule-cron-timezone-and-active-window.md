# `nexus.schedule`：固定步长 `recurrence_ms` 跨维护永久漂移，缺日历 `cron` + `timezone` + `active_window` 原语

- **来源**：finance（`api/apps/company` 玘铭 1688 每日定时自动开票履约 `company-qiming-daily-invoice`） & catalog（`api/apps/content` 晨间 `06:45 CST` 新品补全排程）
- **日期**：2026-11-30
- **状态**：已处理并归档（2026-11-30，随 `v1.3.7` 发布）
- **涉及代码**：`api/core/nexus/logic/schedule.js`、`api/core/nexus/logic/scheduler.js`、`api/core/nexus/handlers/introspection.js`（finance 当前运行 bundle：`solo.v1.3.5.js` L107336-L107555）
- **协议**：`docs/protocol/zh/event.md` §6.2「日程条目 schema（NEXUS:SCHEDULE 的成员）」

## 背景

`docs/protocol/zh/event.md` §6.2 已明确记录了当前实现的已知取舍：
> 原设计 `recurrence` 为 cron 表达式字符串（`"0 2 * * *"`），实现改为 `recurrence_ms`（毫秒整数，如 `86400000`）。两者语义不同：cron 表达式可精确到"每天 02:00"，毫秒间隔只能表达固定步长。

当 `finance` 将「1688 玘铭自营每日自动数电开票与回填」接入 `nexus.schedule`（`kind: "call_method"`, `method: "company.fulfillment.autoinvoice"`）时，碰到了三个由固定步长引发的真实生产问题。

## 问题 1（主要）：停机维护或发版重启后，每日触发时刻发生永久性漂移

在 `scheduler.js` `tick()` 中，循环日程的下次触发时间计算为：

```js
const nextFireAt = firedAt + def.recurrence_ms; // 或追赶逻辑后锚定在实际补触发链上
```

同时，若 `nexus` 在 `10:00`～`11:25` 期间因服务器重启或维护暂停（或通过 `nexus.control.pause` 暂停后恢复），也会遇到两难：
- 若按 `firedAt + 86400000` 机械顺延（当 `def.fire_at` 曾被更新或补发锚点偏移），后续每天的触发时刻会偏离原定的 **`10:00 CST`**；
- 对于电子税务局开票这类「准无人值守 + 扫码协办」场景，**`10:00 Asia/Shanghai`** 是精心选择的业务时刻——办税员在岗（遇税局隔夜掉登录或随机抽检实人刷脸可在 15 秒内手机扫码续跑），同时避开了 **1688 发票上传网关每日 `00:00–08:00 CST` 固定停服窗** 与 **电子税务局 `21:00–08:30 CST` 夜间风控窗**。一旦时刻漂移到午休、下班后或凌晨，履约单就会集体挂起超时或撞上外部网关停服报错。

## 问题 2：缺少声明式「第三方网关开放时段（`active_window`）」门禁

真实外部平台普遍存在「只关写接口、不关登录态」的固定停服或高风控窗口（例如 1688 商家后台每日 `00:00–08:00 CST` 发票上传网关固定返回 `上传错误`，`08:00` 自动恢复；电子税务局夜间批量开票高频触发风控锁票）。

目前 `nexus.schedule` 没有开放时段声明，导致 `finance`、`catalog` 等业务仓各自在 RPC handler 内部重复手写 `new Date(nowMs + 8 * 3600 * 1000)` 东八区分钟换算与窗口外跳过/顺延逻辑。

## 问题 3：`provision` 幂等脚本每次重跑都需手算下一个东八区日历时间戳

在 `finance/deploy/provision-fulfillment.cjs` 与 `catalog/deploy/provision-content-relay.js` 中，每次部署脚本为了把 `recurrence_ms: 86400000` 对齐到东八区某个时刻（如 `10:00` 或 `06:45`），都必须手写一套 `Date.parse(`${shDay}T10:00:00+08:00`)` 并在已过点时 `+ 86400000` 的样板代码。

## 建议方案（100% 向后兼容 `recurrence_ms`）

在 `nexus.schedule.{create,update}` 中保留现有 `recurrence_ms`（适合 `15m` 巡检心跳），新增可选日历排程与窗口字段：

```json
{
  "schedule_id": "company-qiming-daily-invoice",
  "cron": "0 10 * * *",
  "timezone": "Asia/Shanghai",
  "misfire_policy": "fire_once_within_window",
  "active_window": {
    "start": "08:05",
    "end": "20:55",
    "timezone": "Asia/Shanghai"
  },
  "action": {
    "kind": "call_method",
    "method": "company.fulfillment.autoinvoice",
    "params": { "bookId": "zqG3", "storeId": "XU5FyVH9a2gU" }
  },
  "enabled": true
}
```

1. **`cron` + `timezone`（与 `recurrence_ms` 二选一或优先于 `recurrence_ms`）**：
   - 支持标准 5 段 cron（`分 时 日 月 周`，零外部重依赖，纯 JS 约 80 行即可基于 `Intl.DateTimeFormat(locale, { timeZone })` 精确求下一个匹配分钟戳，天然兼容夏令时与 `Asia/Shanghai`）；
   - 创建时若提供了 `cron` 且省略 `fire_at`，由 `schedule.create` 自动基于 `clock.now()` 计算首个未来 `fire_at` 写入 `NEXUS:SCHEDULE` zset；
   - 每次 `tick` 触发后，调用 `nextCronTimestamp(def.cron, def.timezone || 'Asia/Shanghai', now)` 计算下一个精确日历点写回 zset，**彻底消除跨重启累计漂移**。
2. **`misfire_policy`（漏触发补跑策略）**：
   - `"skip_to_next"`：若宿主机停机错过了原定 `fire_at` 超过阈值（如 `> 15m`），不补跑过期轮次，直接推进到下一个日历点；
   - `"fire_once_within_window"`（默认）：错过了 N 个周期也只补触发 **1 次**（绝不连环补发 N 次），且若声明了 `active_window` 而当前处于窗口外（如半夜维护重启），直接顺延至下一窗口，不在停服时段盲发。
3. **`active_window`（可选开放时段守卫）**：
   - `{ start: "HH:mm", end: "HH:mm", timezone?: "Asia/Shanghai" }`；
   - 当 `tick` 到点时刻落在窗口外时，不执行 `action`，直接计算下一个窗口内的合法触发时刻重入 `zAdd` 并记一条结构化 `scheduler.deferred_outside_window` 日志。

## finance 侧当前过渡处理

- 在 `company.fulfillment.autoinvoice` 入口自行判断东八区 `08:05–20:55` 安全时段，并在每次触发时由 `system.company` 主动调用 `nexus.schedule.update` 将 `company-qiming-daily-invoice` 的 `fire_at` 强制重锚定到下一自然日 `10:00:00+08:00`。
- 待 SOLO `nexus.schedule` 原生支持 `cron` + `timezone` + `active_window` 后，可直接删除业务侧的自校准与时段换算胶水代码。

## 处理结论（2026-11-30）

已在 [`api/core/nexus/logic/cron.js`](../../api/core/nexus/logic/cron.js)、[`schedule.js`](../../api/core/nexus/logic/schedule.js)、[`scheduler.js`](../../api/core/nexus/logic/scheduler.js) 与 [`introspection.js`](../../api/core/nexus/handlers/introspection.js) 完整落地（100% 兼容 `recurrence_ms`）：
1. **零依赖日历 `cron` + IANA `timezone`**：基于 `Intl.DateTimeFormat` 实现 5 段标准 cron 求解（默认 `Asia/Shanghai`），提供 `cron` 时 `schedule.create` 可省略 `fire_at` 自动计算首跳，每次触发后重锚定下一精确日历点，彻底根除跨维护重启时刻漂移。
2. **`active_window` 开放时段守卫**：支持 `{ start: "HH:mm", end: "HH:mm", timezone? }`（含跨午夜窗口），落入停服窗自动顺延至下一开放窗口并记录 `scheduler.deferred_outside_window`。
3. **`misfire_policy` 与停机连环风暴修复**：支持 `fire_once_within_window`（默认，停机错过 N 轮最多补跑 1 次）与 `skip_to_next`（超阈值跳过），并修复既有 `recurrence_ms` 在停机恢复后 `firedAt + recurrence_ms < now` 引发的连环补发风暴；新增 [`cron-schedule.test.js`](../../api/core/nexus/tests/cron-schedule.test.js) 验证通过。
