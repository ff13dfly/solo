# SOLO `v1.3.7` 对抗性安全与代码深审报告（Cloudflare `security-audit` + SOLO `run-2` 标准）

- **审计日期**：2026-11-30
- **审计范围**：`v1.3.6` → `v1.3.7` 全部变更面及关联信任边界：
  - **Domain 1（Fulfillment 引擎、延迟动作、跨栈回调与扇入屏障）**：`api/apps/fulfillment/{config.js,index.js,handlers/introspection.js,logic/{instance,lint,rules,barrier}.js}`、`api/router/handlers/tasks.js`、`deploy/bot-permits.js`
  - **Domain 2（Nexus 日历 Cron、时区窗口、补发策略与服务 Bot 委派边界）**：`api/core/nexus/{handlers/introspection.js,logic/{cron,schedule,scheduler,stream}.js}`
  - **Domain 3（Router 履约归因透传、Agent 分层账本、跨箱 `SoloPeerProvider`/`peer-relay` 与 `doctor.sh`）**：`api/router/{index.js,handlers/{trace,forward}.js}`、`api/core/agent/{index.js,handlers/introspection.js,lib/tokenLogger.js,logic/decide.js,providers/solo-peer.js}`、`api/core/user/logic/anchors.js`、`api/library/{relay,peer-relay}.js`、`deploy/scaffold/doctor.sh`
- **审计方法**：3 路只读 `research` 子代理按信任边界并行对抗性狩猎 + 主会话逐条源码复核 + 编写 [security-run2-v137.test.js](../../api/tests/unit/security-run2-v137.test.js) 先跑红（`9/9 FAILED`）→ 最小修复 → 跑绿闭环。

---

## 一、六大结构性深审判据总表（SOLO `run-2` Matrix）

| 判据维度 | 核查焦点 | 发现问题编号 | 收口状态 |
| :--- | :--- | :--- | :--- |
| **1. 既往修复复核矩阵** | Passport 锚点命名空间保留、Inverted Gate `escalate` 降级、SSRF 防重定向与内网拦截、`$owner` 行级隔离 | `D3-F1`, `D3-F5`, `D3-F7`, `F3`, `F4` | **`CLOSED`** |
| **2. 同效异路横向对表** | 立即 `_tasks` vs 延迟 `flush` vs `reap`；Admin vs `system.*` Bot 调度；直接 RPC vs Router Header vs 事件流归因 | `F1`, `NX-01`, `D3-F2`, `NX-03`, `D3-F3`, `F8` | **`CLOSED`** |
| **3. 黑名单闸口绕过** | `paramsFromMeta.upstream.callbackUrl` 覆盖、`schedule.update` 裸 `...changes` 透传、`__proto__` 原型污染、`stripSensitiveMeta` 数组漏扫 | `F2`, `NX-05`, `D3-F4`, `F4` | **`CLOSED`** |
| **4. 全量状态销毁对表** | `CANCELLED`/`COMPLETED` 终态回收 `CBTOKEN`、通配符 `from: '*'` 终态复活拦截、`PENDING_REVIEW` 冻结与跨租户 `flush` 误删防护 | `F5`, `F6` | **`CLOSED`** |
| **5. 归属锁与跨箱对偶性** | `suspend` → `resume` 后在途 `flcb_` 令牌 `expectedTransitionId` 重绑定、`withInstanceLock` 跨网络 IO 内联回调死锁解除 | `F5`, `F7` | **`CLOSED`** |
| **6. 轮询风暴与复杂度审计** | 不可能日历（`31 Feb`）$O(1)$ 拦截与共享步数预算、`recurrence_ms` 边界校验、`zRangeWithScores` 免误弹未来任务、`doctor.sh` 禁 `source .env` | `NX-04`, `NX-02`, `NX-06`, `D3-F6` | **`CLOSED`** |

---

## 二、确认缺陷与修复清单（按风险等级）

### 🔴 P0 高危边界问题（5 项）

1. **`[D3-F1]` Passport `bot.*` 锚点碰撞与 `$owner` 会话绕过 `agent.stats.record` 鉴权**
   - **根因**：`api/core/agent/lib/tokenLogger.js` 的 `assertStatsRecordAuthorized` 允许 `user.startsWith('bot.')` 且未拒绝携带 `constraints.$owner` 的会话；而 `api/core/user/logic/anchors.js` 仅保留了 `system.*`，未保留 `bot.*`（且 `startsWith` 区分大小写），导致外部 Passport 账号若注册 `bot.xxx` 锚点并获授 `agent` 权限即可伪造全栈 AI 账本。
   - **修复**：`assertStatsRecordAuthorized` 强制拦截 `req.constraints.$owner` 并移除 `bot.*` 分支（仅允许 `admin` 或无行级约束的 `system.*` 服务 Bot）；`anchors.js` 大小写不敏感保留 `system.*` 与 `bot.*` 前缀。

2. **`[NX-01]` 非管理员服务 Bot 可通过 `nexus.schedule.{create,update}` 越权注册 `run_command` / `emit_event`**
   - **根因**：`api/core/nexus/logic/schedule.js` 的 `assertBotScheduleScope` 仅在 `action.kind === 'call_method'` 时校验服务前缀，遗漏了 `run_command`（以 `system.orchestrator` 高权投递任意工作流）与 `emit_event`（以 `system.nexus` 伪造哨兵事件）。
   - **修复**：非管理员 `system.<svc>` Bot 强制只允许 `action.kind === 'call_method'` 且 `action.method` 必须落在 `<svc>.*` 命名空间内；同时扩展全局 `FORBIDDEN_SCHEDULE_METHOD_RE`，拦截 `nexus.*`、`orchestrator.*` 及 `user.{password,token,passport,account}.*`。

3. **`[F1]` 后台 `reap` / `flush` 绕过 Router `_tasks` 管道导致权限断链，以及管理员触发时租户 `_owner` 未降权**
   - **根因**：`fulfillment/index.js` 后台定时器直接进程内调用 `reap`/`flush` 后用 `system.fulfillment` 调业务方法（`bot-permits.js` 无业务服务权限，100% 报 `-32604` 丢单）；而经管理员 RPC 触发 `reap`/`flush` 时，Router `tasks.js` 未按实例 `task._owner` 将下游调用收敛为租户隔离态。
   - **修复**：`immediateTasks`、`reapedTasks`、`flushedTasks` 统一携带实例级 `_owner`；Router `handlers/tasks.js` 对 `sourceService === 'fulfillment'` 且含 `_owner` 的任务强制收敛为 `permit: 'user'` + `constraints.$owner`；`bot-permits.js`（及 `scaffold/bot-permits.js`）为 `system.fulfillment` 开通 `fulfillment.instance.{reap,flush}`，后台定时器统一在 `relay` 持有效令牌时经 Router 标准链路触发（未配令牌时不弹出 `FULFILLMENT:DELAYED` 到期项）。

4. **`[F2]` `peer_rpc_with_callback` 允许 `paramsFromMeta.upstream.callbackUrl` 劫持回调地址窃取 `flcb_` 令牌**
   - **根因**：`api/apps/fulfillment/logic/instance.js` 组装 `dispatchPayload.upstream` 时展开了 `mergedActionParams.upstream` 并读取 `mergedActionParams.upstream?.callbackUrl`，使受调用方控制的 `meta[paramsFromMeta]` 可将一次性高权 `flcb_` 令牌外发至攻击者服务器。
   - **修复**：剥离 `mergedActionParams.upstream` 中的全部控制面保留键（`callbackUrl`、`callbackToken`、`tokenId`、`instanceId`、`expectedTransitionId` 等），`callbackUrl` 严格只取受信 Profile `action.callbackUrl` 或服务端配置；`lint.js` 增加 `action.callbackUrl` 静态格式校验。

5. **`[F3]` 非管理员 `fulfillment.barrier.create` 可借用服务端命名 `peer` 凭据或发起内网 SSRF**
   - **根因**：`api/apps/fulfillment/logic/barrier.js` 仅对 `targetType === 'local'` 做了管理员门禁，非管理员可传入 `onSettled: { target: 'peer', peer: 'steward', method: '...' }` 盗用服务端环境变量 `SOLO_PEER_*` 凭据调用远端任意方法，或传入内网 `endpoint` 触发 SSRF。
   - **修复**：非管理员 `targetType === 'peer'` 严禁指定命名 `peer`、严禁携带 `apiKey`/`password`/`token`（仅允许一次性 `callbackToken`），远端方法白名单收敛为 `fulfillment.instance.callback` / `ingress.ingest`，并对 `onSettled.endpoint` 执行 `isInternalOrReservedHost` SSRF 校验；同时记录 `creatorPermit` 并在 `dispatchOnSettled` 保留 `_tasks._owner`。

---

### 🟠 P1 重要安全与正确性问题（6 项）

6. **`[D3-F2 & NX-03]` 履约单用量账本跨租户/跨事件流归因污染防护**
   - **修复**：`router/handlers/trace.js` 默认拒绝 `X-Fulfillment-*`（仅在 `authenticated === true && !rowScoped && !external` 时放行）；`router/handlers/forward.js` 剥离 `sessionUser.meta` 中的 `fulfillmentId`/`profileId`；`nexus/logic/stream.js` 仅从 `EVENT:FULFILLMENT:*`（且合法来源）提取归因；`tokenLogger.js` 使用 `hSetNX` 防止后续写入篡改既有 `profileId`。

7. **`[D3-F3 & D3-F4]` `tokenLogger` `__proto__` 原型链污染阻断与 `agent.stats.*` / `agent.model.*` 纵深鉴权**
   - **修复**：`cleanKeySegment` 与所有统计聚合函数（`parseDailyBreakdown`、`shapeFulfillmentHash`、`hourly`、`range`）全面拦截 `__proto__` / `constructor` / `prototype` 并截断长度为 `64`；`core/agent/index.js` 对 `agent.stats.*` / `agent.model.list` 拦截 `$owner` 租户越权读取，对 `agent.model.{set,reset}` 强制要求 `permit === 'admin'`；补齐 `agent/handlers/introspection.js` 中 5 个方法的 `model` 参数声明及 `hourly`/`range` 必填声明。

8. **`[D3-F5 & D3-F7]` `SoloPeerProvider.decide` 保留远端 `escalate: true` 人工升级语义、开启跨箱跳数刹车并禁 HTTP 重定向**
   - **修复**：`SoloPeerProvider` 透传 `confidence_threshold` 与 `escalate: Boolean(res.escalate)`，全部跨箱调用开启 `{ propagateHop: true }`（默认 `maxHops = 3`），且仅在成功响应时记账；`logic/decide.js` 合并 `Boolean(data.escalate) || confidence < threshold`；`library/peer-relay.js` 显式设置 `redirect: 'error'` 阻断 307/308 重定向凭据与 `flcb_` 泄漏；`library/relay.js` 补齐 `TRACE_ID_RE` Header 注入防护。

9. **`[D3-F6]` `deploy/scaffold/doctor.sh` 移除 `source .env` 命令注入/崩溃隐患并强化 URL 查询串脱敏与 `ping` 探活**
   - **修复**：以 Node 静态逐行解析替代 bash `source "$ROOT_DIR/.env"`（彻底消除密码含 `$` / `$(...)` 导致的命令执行或 `set -u` 空输出崩溃）；`CHECKS_LOG`/`SERVICES_LOG` 改用 `\x1f` 分隔符；`REDIS_URL` 密码做 `decodeURIComponent`；`stripUrlAuth` 与 `redactText` 清洗 URL 查询参数中的 `token`/`api_key`/`secret`/`sig`；跨箱探针修正为真实 `"ping"` 方法并校验 `!j.error && j.result !== undefined` 且设 `redirect: "error"`。

10. **`[F4 & F5]` `instance.meta` 嵌套数组 `flcb_` 递归清洗、`$owner` 字段防篡改、终态禁通配复活及 `suspend → resume` 回调令牌续接**
    - **修复**：`stripSensitiveMeta` 与 `sanitizePeerResult` 递归清洗嵌套数组与字符串内嵌 `flcb_*` 令牌；`enforceOwnerMetaField` 在 `create`/`transition`/`suspend`/`resume`/`update` 全路径锁死 `meta[owner.field]`；禁止 `from: '*'` 规则将 `COMPLETED`/`CANCELLED` 终态实例复活，并在进入终态时立即销毁关联 `CBTOKEN`；新增 `${CBTOKEN_PREF}ID:<tokenId>` 反向索引，使 `suspend` → `resume` 自动将在途 `flcb_` 令牌的 `expectedTransitionId` 平滑重绑定至恢复后的新 `transition_id`。

11. **`[F6 & F7]` `flush()` 租户隔离与 `PENDING_REVIEW` 延期保护 + 解除 `withInstanceLock` 跨网络调用内联回调死锁**
    - **修复**：`flush()` 在 `zRem` 前先校验租户归属（非本租户绝不误删 ZSET 成员）与 Profile 审核态（`PENDING_REVIEW` 推迟 `score = now + 5000` 而非永久丢弃），并传入 Redis `LIMIT`；将 `advance` 拆分为锁内原子提交 `commitAdvanceLocked`（含 `CBTOKEN` 预落盘）与锁外网络派发 `executePeerAndFinalize`，彻底消除对端同步内联回调 `fulfillment.instance.callback` 导致的自死锁。

---

### 🟡 P2 健壮性与边界收敛问题（3 项）

12. **`[NX-04 & NX-05]` 日历 Cron 不可能日期 $O(1)$ 拦截、共享步数预算、`recurrence_ms` 范围校验与 `schedule.update` 字段白名单**
    - **修复**：`parseCron` 在 $O(1)$ 时间内拦截如 `"0 0 31 2 *"` / `"0 0 31 4 *"` 等不可能日历组合；`computeNextFutureFireAt` 共享总计 `15000` 步预算防事件循环阻塞；`recurrence_ms` 强制校验整数 `[1000, 366d]`；`schedule.update` 收敛为显式可写字段白名单并强制 `enabled` 为布尔值。

13. **`[NX-02, NX-06 & NX-07]` 禁用计划任务防丢失、重启用防旧槽误触发、夏令时窗口边界与自省契约修正**
    - **修复**：`scheduler.tick` 优先使用 `zRangeWithScores(0, now)` + `zRem` 原子认领（不再把未来任务弹出 ZSET）；`schedule.js` 维护 `NEXUS:SCHEDULE:IDS` 集合并在重启用过期循环任务时自动推进 `fire_at > now`；`parseField` 修正 `dow` 步长上限为 `6`；`nextActiveWindowStart` 改为窗口判定步进以兼容夏令时跳变；移除 `nexus/handlers/introspection.js` 中拦截 `:` 的错误 `pattern: 'id'`。

14. **`[F8]` `computeActionDelayMs` 完整 JsonLogic 算子支持与 `lint.js` 审核门禁补齐**
    - **修复**：`computeActionDelayMs` 升级为 `rules.apply`（完整支持 `if`、`*`、`-`、`+` 等声明式表达式）；`suspendUnlocked` 兼容仅含 `from: '*'` 出边的非终态；`lintProfile` 拦截终态 `t.to` 上非法的 `onError.event: 'suspend'`，并对 `peer_rpc_with_callback` 同步执行 `options.allowedActions` 策略校验。

---

## 三、实证验证结果

- **对抗性回归单测（Red → Green）**：`api/tests/unit/security-run2-v137.test.js` 覆盖全部 3 大域核心攻击向量，修复前 `9/9` 用例全红复现，修复后全绿通过。
- **全量回归与静态门禁**：`precheck.sh`、`autocheck --static`、`check-doc-drift.js`、`check-error-codes.js`、`check-upgrade-path.sh` 全绿通过。
