# 跨箱 `peer_rpc_with_callback` 不确定超时误吊销令牌与 `entity.list` 万级大表事件循环阻塞反馈

- **来源项目**：`finance`（`BC002`，SOLO `v1.4.1`）⇄ `steward`（`BC001`，SOLO `v1.3.8`）
- **发生日期**：2026-12-11（同类现象亦见 2026-12-10 `H4k4vnLHPUmRVaUM`）
- **代表实例**：`FL-VOI-20261211-0004`（本策日用品数电开票 · 实人扫脸取码 Hop 4，`STEWARD:BRIDGE:79vPS1mjVFpW7aL9` / `HIVE:JOB:jY4KJkyP4MUfPcn8`）
- **当前状态**：待 triage（核心修复 #1 已先合入主干 `solo@d711f48`，待随下版 bundle 发布；#2 / #3 / #4 待框架层评估与收敛）

---

## 一、生产事故时间线（实证）

用户在 Finance 侧发起数电批量开票履约，RPA 节点（`ext-76798c56`）实际仅用 **22.6 秒**就截取到了电子税务局扫脸二维码，但 Finance 端空等 **4 分 25 秒**始终无二维码弹出，最终被迫手工取消。两端日志与 Redis 落盘时间线如下（CST）：

| 时间 | 节点 | 事件 | 说明 |
| :--- | :--- | :--- | :--- |
| `13:45:52.064` | BC001 Steward | Hop 3（`playbook-zj-tax-login-qr`）正常完成 | 确认已登录目标主体 |
| `13:45:54.016` | BC002 Finance | 收到 Hop 3 回调（`T13`），Router `_tasks` 派发 `company.fulfillment.step` | 准备发 Hop 4 扫脸取码 |
| `13:45:59.xxx` | BC002 Router | `_tasks` 默认 5s 超时触发重试：`company.company.fulfillment.step (attempt 1/3): timeout of 5000ms exceeded` | 对端 BC001 已开始卡顿 |
| `13:46:00.4xx` | BC001 Steward | 10 路并发 `steward.run.list` 命中 `STEWARD:RUN:INDEX`（**12,506 条**，单条美客多记录 **~83 KB**） | 未走 `cursor` 路径，全量 `sMembers` + 同步反序列化锁死 `:8930` 主线程约 20~28s |
| `13:46:08.9xx` | BC002 → BC001 | Finance `T14` 触发 `peer_rpc_with_callback`，签发一次性 `flcb_` 令牌并调 `steward.bridge.dispatch` | — |
| `13:46:18.912` | BC001 Router | 转发到 `localhost:8930` 达 **10,000ms** 超时，向 BC002 返回 `-32099: Upstream Service Error (steward): timeout of 10000ms exceeded` | **但 `steward:8930` 队列中的请求并未中止** |
| `13:46:19.069` | BC002 SOLO | `fulfillment/logic/instance.js` 进入 `catch (err)`，**立即 `redis.del` 吊销了刚签发的 `flcb_` 令牌**，但实例停留在 `EXECUTING_TASK` | 令牌被提前销毁 |
| `13:46:28.114` | BC001 Steward | `:8930` 恢复响应，**把 9 秒前超时的 `steward.bridge.dispatch` 请求继续落地执行**，创建 `79vPS1mjVFpW7aL9` / `jY4KJkyP4MUfPcn8`（携带已失效的旧 `flcb_` 令牌） | 派单“幽灵复活” |
| `13:46:35.854` → `13:46:58.464` | macbook16 → BC001 | 插件 **22.6s** 成功取到扫脸二维码（9510 字节 PNG + 资产 `aCmw9EdsEQzRajMe`），Bridge 置 `COMPLETED` | RPA 本身完全正常 |
| `13:46:59.625` | BC001 → BC002 | Steward 1.1s 后回调 `fulfillment.instance.callback`，BC002 返回 **`-32003 Unauthorized`**；Steward 判 `retryable: false` 放弃重试 | 二维码永久失联，只能干等 30 分钟 `stateTtls` |
| `13:51:24.170` | BC002 Finance | 等待 4 分 25 秒无响应，管理员手工取消 | — |

---

## 二、暴露的框架层共性问题与建议

### 1. `fulfillment`: `peer_rpc_with_callback` 在不确定超时场景不应吊销 `flcb_` 令牌（已先修主干 `d711f48`）
- **问题**：`api/apps/fulfillment/logic/instance.js` 原逻辑在 `peerClient.call(...)` 抛出任意异常时无条件删除 `${CBTOKEN_PREF}${tokenHash}` 并从 `pending_callbacks` 摘除。对于 HTTP 408/502/503/504、网络断连、超时及 JSON-RPC `-32099`（Upstream Service Error）等**结果不确定（in-doubt）错误**，对端可能已经入队并在数秒后执行完成；此时提前销毁令牌必然导致延迟回调永久报 `-32003 Unauthorized`。
- **已落地修复（`solo@d711f48`）**：
  - 区分确定性拒绝（`-32600/-32601/-32602/-32001..-32005`、HTTP 4xx 非 408）与不确定超时/上游错误；
  - 当属于不确定错误且未配置 `onError.event` 切态时，保留受 `instanceId + expectedTransitionId + allowedEvents + ttlMs` 强约束的 `flcb_` 令牌，并在错误元信息中标记 `tokenRetained: true`。
- **待办**：随 `v1.4.2`（或下个发布点）打包 bundle 并同步升级 `finance` / `steward`。

### 2. `library/entity`: 无游标 `list()` 在万级大载荷实体上缺少慢查告警与事件循环让出（高优先级）
- **问题**：
  - `entity.list({ filter })` 在未显式传 `cursor` 时走旧路径 `redis.sMembers(INDEX)` + 全量 `mGet` + 同步 `JSON.parse`。
  - 当业务表增长至万级且单条载荷较大（例如 `STEWARD:RUN` 12,506 条 × ~80KB ≈ 数百 MB），少量并发（10 路）就能把单进程 Node.js 主线程锁死 **20 秒以上**，连带触发同进程所有核心写接口（`steward.bridge.dispatch`、`steward.script.get`）撞上 Router 10s 超时。
  - 目前已在业务侧紧急止血（`steward@e3f078a`：并发去重 + `RUNNING` 集合快路径 + 游标分块让出事件循环），但其他派生项目（`catalog` / `finance` / `procurement`）的高增长审计/流水实体仍有同样隐患。
- **建议**：
  1. 在 `api/library/entity.js` 的 legacy `list()`（未传 `cursor`）中，当 `ids.length > 2000` 时打印结构化 `[entity:slow-scan]` 警告日志（含 `entityName`、`count`、`hasFilter`），便于早期暴露膨胀表；
  2. 在 `multiGet` / `readManyData` 大批量 `JSON.parse` 超过阈值（如每 200~500 条）时插入 `setImmediate` 让出事件循环，至少避免单次慢读饿死同进程关键写 RPC；
  3. 在 `autocheck` 静态检查中，对大载荷字段（已有软删载荷告警）或声明高增长的实体提示 `list()` 优先使用 `cursor` 分页。

### 3. `router` & `fulfillment`: `_tasks` 默认 5s 超时与跨箱 `step` / 转发超时的协同
- **问题**：
  - Router `_tasks` 默认 `5000ms` 超时对纯本地写库足够，但对需要跨箱调对端服务的 `fulfillment.step`（如 `company.fulfillment.step` 内部调 `steward.bridge.preflight` / `resolvePlaybook`）极易在 5s 触发 `attempt 1/3` 重试，叠加并发压力；
  - Router 转发下游默认 `10000ms` 超时后虽然断开上游响应，但下游服务没有收到中止信号仍会继续执行，放大了「上游超时 + 下游幽灵落地」窗口。
- **建议**：
  1. 在 `fulfillment` authoring 文档与 Profile 脚手架中明确提示：涉及跨箱 RPC 的 `_tasks` 动作应显式声明 `timeoutMs`（如 `15000`–`30000`），避免依赖 5s 默认值；
  2. 评估 Router 转发层是否支持按服务/方法或请求头透传 `timeoutMs` 预算及 `AbortSignal` 通知下游取消，缩短“上游判死、下游继续落库”的窗口。

### 4. `fulfillment`: 跨箱回调丢失后的可观测性与声明式探活（中长期可选）
- **现状**：本次在 `finance@da35a40` 新增了业务侧 `bridge-reconcile.js`（当 `activeBridge` 滞留超过 18s 时按 10s 冷却节流主动反查 `steward.bridge.get` 并用 `expectedTransitionId` 乐观锁推进）。
- **建议**：如果后续有多个业务系统（`catalog`、`finance`、`procurement`）复用 `peer_rpc_with_callback`，可考虑在 SOLO `fulfillment` 引擎层为标记了 `tokenRetained: true` 或超期未回调的 `pending_callbacks` 暴露统一可观测指标（或可选 `reconcile` 声明式探活配置），减少各业务仓重复造轮子。

---

## 三、关联提交（业务侧已先行止血）

- `solo@d711f48`：`fix(fulfillment): retain flcb_ callback token on ambiguous peer dispatch timeouts (-32099/network)`
- `finance@da35a40`：`fix(company/fulfillment): self-heal stale activeBridge on poll when Steward callback is lost or unauthorized`
- `steward@e3f078a`：`perf(steward/run): coalesce concurrent run.list calls and use bounded RUNNING/cursor fast paths`


---

## 处理结论（2026-12-17，方案一落地 + `run-2` 安全深审收口）

经逐项源码核实并与用户确认采用**方案一（不动 Router 转发层，精准从根因与服务侧收口）**，四项反馈均已处理完毕并通过双域并行 `run-2` 对抗性安全深审（先红后绿闭环）：

1. **`apps/fulfillment` `peer_rpc_with_callback` 不确定超时保令牌加固（`api/apps/fulfillment/logic/instance.js`）**：
   - 继承 `d711f48` 的 `-32099`/网络超时保留 `flcb_` 令牌能力，并进一步收敛：
     - 补齐确定性拒单码白名单（`-32700`、`-32604`、`-32000`、`-32006`、`-32007`、`-32009`..`-32012`、`-32029`），且当 `err.isRpcError === true` 时仅对 `-32099` 视为不确定（关闭黑名单兜底绕过）；
     - 提前拦截确定性建连前/TLS/本地配置错误（含 `TypeError('fetch failed')` 的 `err.cause.code` 如 `ECONNREFUSED`/`ENOTFOUND`/`CERT_*` 及登录鉴权阶段错误），收紧 `502`/`503`/`504` 为 HTTP 状态上下文词边界正则，杜绝 `ORD-502` 等业务报错误留死令牌；
     - 统一脱敏 `errObj.message`、`errObj.endpoint`（含 `PEER_ENDPOINT_MISSING` 分支）与 `errObj.code`（清除 `flcb_`、`Bearer`/`ApiKey`/`Basic`、URL userinfo 与查询串敏感参数），拦截 `onError.event === 'suspend'` 注入 `RESERVED_SUSPEND_REASON_CODES`，并在 `optimisticUpdate` 仅当 `curTid === transitionId` 时合并 `postMetaWrites` 防并发覆盖；
     - 保留令牌时在 `pending_callbacks[]` 条目上打标 `dispatchAmbiguous: true`（即使 Profile 未配 `resultMetaKey` 也具备可观测性）。
2. **`library/entity.js` 分片防卡死 + 限频慢扫描告警 + `autocheck` 静态预警（`api/library/entity.js`、`api/autocheck/static/soft-delete-check.js`）**：
   - `readManyData` 与 `multiGet` 默认按 `500` 条分片执行 `mGet` → 解析 → 过滤（未命中行逐批释放 GC）并在批次间 `setImmediate` 让出事件循环；严格校验 `list({ batchSize })` 正整数入参，杜绝负数/布尔值退化为 `step=1` 放大及绕过分页；
   - 旧无索引 `list()` 扫描量 `≥ 2000` 条时按实体每 `60s` 限频输出 `[entity:slow-scan]` 告警（`cursor` 模式零告警）；
   - `autocheck` `soft-delete-check.js` 新增规则 6：对真实使用 `EntityFactory` 且含大载荷字段（`≥ 100KB`）或配置了 `retention` 的实体，若其 `*.list` 未声明 `cursor` 分页参数则输出非阻断 `⚠️ [分页]` 告警（剥离注释、支持单文件多实体与 4 段法名，且零误报 `storage.asset` 等非工厂实体）。
3. **服务侧消灭 Router 超时后的「幽灵执行」+ 跨箱 `timeoutMs` 编写规范（`api/library/auth.js`、`deploy/scaffold/docs/authoring/{fulfillment,service}.md`）**：
   - `library/auth.js` 在中间件入口检测已断开客户端（`req.socket?.destroyed` / `res.destroyed` / `res.closed && !res.writableEnded`，避开 Node 18+ `body-parser` 后 `req.destroyed` 误判），直接短路不进入业务 handler，并挂载 `req.signal`（`AbortController`，在正常 `finish` 与提前 `close` 均对称卸载监听，防内存泄漏）及 10s 限频防未鉴权断连日志洪泛；
   - Router 转发层按 `CLAUDE.md` §5 保持零改动（保留 `ROUTER_FORWARD_TIMEOUT_MS` 兜底，慢任务坚持走异步 `_tasks` / `peer_rpc_with_callback`）；
   - `docs/authoring/fulfillment.md` 与 `service.md` 补充跨箱 `_tasks`/`step` 显式声明 `timeoutMs`（`15000`–`30000`）及大载荷实体 `cursor` 分页规范。
4. **声明式 `reconcile` 轮询 DSL（第 4 项）**：
   - 维持 `fulfillment.md` §3.4.3 架构边界，**不**在履约 Profile JSON 内引入命令式对端状态反查 DSL；以 `pending_callbacks[].dispatchAmbiguous: true` + `stateTtls` / `nexus` 哨兵承担超时兜底。

### 回归验证
- 新增/扩展纯内存与 Redis 回归套件：`api/apps/fulfillment/tests/logic.test.js`、`api/library/tests/entity-chunked-slowscan.test.js`、`api/library/tests/auth-coverage.test.js`、`api/autocheck/tests/large-entity-cursor-rule.test.js`（全部登记进 `api/jest.ci.config.js`）；
- `bash deploy/precheck.sh`、`node deploy/check-doc-drift.js`、`node deploy/check-error-codes.js` 及受影响全量 CI 测试套件全绿。
