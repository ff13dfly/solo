# `fulfillment` Profile：`transition.actions` 缺声明式延迟/冷却原语（`delayMs`），被迫跨服务手搓 `nexus.schedule`

- **来源**：finance（`api/apps/company` 1688 发票批量回填 5 分钟限频冷却与零点停服窗挂起续传） & catalog（`api/apps/content/logic/erpsync.js` 聚水潭导出 `26s` 限流冷却与哨兵退避唤醒）
- **日期**：2026-11-30
- **状态**：已处理并归档（2026-11-30，随 `v1.3.7` 发布）
- **涉及代码**：`api/apps/fulfillment/logic/instance.js`、`api/apps/fulfillment/logic/lint.js`、`api/apps/fulfillment/handlers/introspection.js`
- **协议**：`docs/protocol/zh/fulfillment.md` §2.2 `transition.actions`、§3.1 动作发射、§3.3 状态停留超时（`stateTtls`）

## 背景

SOLO `fulfillment` 的核心设计原则（`fulfillment.md` §3.3）是：
> **跨小时/跨分钟的等待发生在持久化状态节点上，不发生在单次 HTTP 请求或进程内 `setTimeout` 内部。**

但在真实跨系统履约中，**「相邻两跳动作之间必须间隔固定冷却时长」** 是高频刚需：
1. **finance · 1688 批量上传发票向导**：单包超过 6 张易网关超时，拆成 `6 张/包` 后，1688 硬性限制**每 5 分钟仅可校验上传 1 次**（上一包 `step_completed` 后必须冷却 **`320s`** 才能派下一包）；若跨入 `00:00–08:00 CST` 停服窗，还需推迟至 `08:05 CST` 再派单。
2. **catalog · 双 ERP 增量采集（`erp_sync`）**：聚水潭同账号连续导出必须间隔 **`>= 26s`**，遇到限流或标签页瞬断时需退避 `15s~35s` 自动续跑。

## 当前痛点：Profile `actions` 只能 `0ms` 瞬发，业务层被迫堆叠四层胶水

由于当前 `fulfillment` Profile 的 `transition.actions[]`（无论是 `type: "task"` 还是 `kind: "peer_rpc_with_callback"`）都在跃迁落盘瞬间**立即**投递，不支持声明延迟，每个业务仓都被迫重复实现同一套繁琐胶水：

1. **双向跨服务 Bot 权限膨胀**：
   - 必须给业务服务 Bot（如 `system.company`、`system.content`）额外开通 `nexus.schedule.{create,get,list,update,delete}`；
   - 同时必须给 `system.nexus` 额外开通业务内部步进接口（如 `company.fulfillment.step`），并在业务鉴权守卫 `requireTaskOrAdminCaller` 中特判放行 `user === 'system.nexus'`。
2. **手工遵循 `assertBotScheduleScope` 命名与孤儿排程回收**：
   - 业务代码必须手工拼接 `<svc>-c3-cool-<instanceId>-<idx>` 格式的一次性 `schedule_id`（一旦漏写 `<svc>-` 前缀，线上实跑时即被 `nexus` `assertBotScheduleScope` 以 `-32003 FORBIDDEN` 拦截）；
   - 若在 `320s` 冷却等待期间，管理员点击了 `fulfillment.instance.cancel` 或实例因其他原因 `suspend` / `override`，业务层若漏调 `nexus.schedule.delete`，到期后仍会打出一记过期的孤儿唤醒调用，还需在业务 `step` 入口手写 `nextBackfillAt` 与状态二次核验防重。
3. **与 `profile.stateTtls` 存在时间窗口冲突隐患**：
   - 例如当实例因平台 `00:00–08:00` 停服窗挂在 `EXECUTING_TASK` 等待 `08:05`（长达数小时）时，若 Profile 配了 `stateTtls.EXECUTING_TASK.ttlMs = 1800000`（30 分钟），`fulfillment.instance.reap` 周期扫描器并不知道该实例正处于合法的声明式延迟等待中，会在 30 分钟后误将其当作卡死单收割进 `task_exec_timeout`！

## 建议方案：`transition.actions[]` 原生支持 `delayMs` / `notBefore`

在 `fulfillment` Profile 的 `transition.actions[]`（兼容 `type: "task"` 与 `kind: "peer_rpc_with_callback"`）中新增可选延迟字段，100% 向后兼容：

```json
{
  "from": "EXECUTING_TASK",
  "to": "EXECUTING_TASK",
  "event": "c3_package_queued",
  "actions": [
    {
      "type": "task",
      "delayMs": { "var": "instance.meta.invoiceFlow.cooldownMs" },
      "service": "company",
      "method": "company.fulfillment.step",
      "params": {
        "instanceId": { "var": "instance.id" },
        "stage": "invoice_execute_dispatch",
        "event": "c3_cooldown_ready"
      }
    }
  ]
}
```

### 核心语义与安全闭环（由 `fulfillment` 引擎统一保障）

1. **支持常量与 JsonLogic 动态求值**：
   - `delayMs` 可写非负整数常量（如 `320000`），也可写 `RESOLVE_OPS` / `{"var": ...}` 从当前跃迁合并后的 `instance.meta` 动态读取（若求值为 `0` 或未声明，保持现有同步 `_tasks` / 立即 `peer-relay` 路径零开销）。
   - 可选支持绝对时间戳字段 `notBefore`（如 `{ "var": "instance.meta.invoiceFlow.nextWindowOpenAt" }`，等价于 `delayMs = max(0, notBefore - now)`），直接覆盖「推迟至次日 `08:05 CST` 开窗执行」。
2. **绑定 `expectedTransitionId` 自动防孤儿触发（无需业务手动删排程）**：
   - 当 `delayMs > 0` 时，`fulfillment` 在实例持久化记录 `pending_delayed_actions: [{ actionId, transitionId, fireAt, actionSpec }]` 并由 `fulfillment` 自身（内置 due-zset 或用 `system.fulfillment` 身份注册 `fulfillment:delay:<id>:<tid>:A<idx>`）到期执行；
   - **到期执行前强制核验乐观锁**：在 `withInstanceLock(id)` 内检查实例当前非终态、未处于 `suspension` 挂起态，且 `history.at(-1).transition_id === transitionId`；若期间实例已被 `cancel`、`suspend`、`override` 或已进入下一轮跃迁，自动静默丢弃该延迟动作并清理记录，**从根源消灭孤儿回调与跨服务删排程胶水**；
   - 若实例调用 `cancel` 或 `suspend`，引擎在同一次原子写中顺手清空 `pending_delayed_actions`。
3. **`stateTtls` 自动感知合法延迟窗口（防 `reap` 误杀）**：
   - `fulfillment.instance.reap` 计算某实例在当前状态是否超时时，若存在绑定当前 `transition_id` 的未到期 `pending_delayed_actions`，超时起算基线自动取 `max(instance.stateChangedAt, max(pending.fireAt))`（即等延迟动作真正发射后才开始计 `ttlMs` 执行超时），彻底避免停服窗等待被 `reap` 误判为执行挂死。
4. **`lint.js` 静态校验**：
   - 规则校验 `delayMs` 若为字面量须为 `0 <= delayMs <= 7 * 86400 * 1000` 的有限整数，若为对象须为合法 `var` / `+` 表达式。

## finance 侧当前过渡处理

- 已在 `finance/api/apps/company/logic/fulfillment/relay-client.js` 中封装 `scheduleOneShotCall`（强制收敛 `company-*` 前缀，由 `system.company` 调 `nexus.schedule.create` 到期回调 `company.fulfillment.step`），并在 `autoinvoice` 取消陈旧单时手动调用 `nexus.schedule.delete` 清理。
- 待 SOLO `fulfillment` 原生落地 `actions[].delayMs` / `notBefore` 后，`finance` 与 `catalog` 均可收回业务 Bot 的 `nexus.schedule.*` 写权限，回归纯声明式 Profile 配置。

## 处理结论（2026-11-30）

已在 [`api/apps/fulfillment/`](../../api/apps/fulfillment/) 原生落地声明式动作延迟原语（100% 向后兼容）：
1. **支持常量与动态求值**：`transition.actions[]`（含 `type: "task"` 与 `kind: "peer_rpc_with_callback"`）支持 `delayMs`（`0..7d` 整数常量或 JsonLogic 表达式）与 `notBefore`（绝对时间戳或 JsonLogic 表达式）。
2. **乐观锁防孤儿与凭证安全**：`effectiveDelayMs > 0` 时写入实例 `pending_delayed_actions` 与持久化有序集 `FULFILLMENT:DELAYED`（`peerSpec` 不落盘内联密钥，且 `flcb_` 令牌延迟至实际发射时刻签发以保足 `ttlMs`）；新增 `fulfillment.instance.flush` 与内置 `delayTimer`（默认 `2000ms`），实例 `cancel`、`suspend` 或推进下一跳时主动 `zRem` 并在 `flush` 执行前二次核验 `expectedTransitionId`。
3. **`stateTtls` 自动豁免合法延迟窗**：`reap` 自动跳过处于未到期延迟等待窗口中的实例，并在延迟动作发射后以 `lastDelayedAction.firedAt` 起算 `ttlMs`。
4. **静态 Lint 与单测**：`lint.js` 补齐 `delayMs` / `notBefore` 静态检查，新增 [`delayed-actions.test.js`](../../api/apps/fulfillment/tests/delayed-actions.test.js) 验证通过。
