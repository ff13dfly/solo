# SOLO 上游反馈：`library/router-auth` 丢失 `payload.context` 与 Router `_tasks` 5s 超时静默吞错

- **来源项目**：`catalog`（与 `finance` 同款复现）
- **SOLO 版本**：`v1.3.8`
- **日期**：2026-12-02（2026-12-03 核实投递）

---

## 问题描述

在 `fulfillment.instance.callback`（匿名一次性 `flcb_` 令牌回调）联动 Router `_tasks` 推进下游微服务内部算子（如 `content.erpsync.step`、`company.tax.step`）的生产链路中，暴露出两个上下游契约缺口：

### 缺口 1：`api/router/handlers/tasks.js` 签发了 `context: "task"`，但 `api/library/router-auth.js` 与 `auth.js` 将其丢弃

1. **Router 侧现状**：
   - `api/router/handlers/tasks.js` 在派发 `_tasks` 时签发 `X-Router-Token`：
     `{ iss: "router", iat, user: username, permit: effectiveIsAdmin ? "admin" : "user", context: "task", ... }`（单测 `api/router/tests/tasks.test.js:156` 亦断言了 `expect(payload.context).toBe('task')`）。
   - 当上游触发源是公开端点 `fulfillment.instance.callback`（外部 `BC001` 凭 `flcb_` 回调）时，Router 会话主体为 `{ user: "guest", permit: "user" }`。
2. **Library 侧断层**：
   - `api/library/router-auth.js:94-101` 的 `parseRouterToken()` 返回值仅保留了 `{ iss, iat, user, permit, constraints, meta }`，丢弃了 `payload.context`；`api/library/auth.js:114-117, 136-139` 也未挂载 `req.context`。
   - 导致下游微服务的内部推进方法（既要拦截普通登录用户直调，又要放行 `admin` / `system.*` / Router `_tasks`）在框架升级同步 `api/library/` 后，`req.context` 变为 `undefined`，直接对 `flcb_` 触发的 `_tasks` 返回 `-32003 Forbidden`。
   - 目前 `finance`（`api/apps/company/index.js`）与 `catalog`（`api/apps/content/handlers/router-task.js`）均只能在业务层二次解码验签 `X-Router-Token` 提取 `context` 来规避框架升级覆盖。

### 缺口 2：Router `tasks.js` 固定 `5000ms` 超时 + 忽略 JSON-RPC `error` 响应体

`api/router/handlers/tasks.js:63` 中的 `postWithRetry` 当前实现为：
```js
await axios.post(url, rpcBody, { headers, timeout: 5000 });
```
这带来两个反向隐患：
1. **JSON-RPC 业务报错静默黑洞**：SOLO 微服务对 `-32003 Forbidden` / `-32602` / `-32603` 默认返回 HTTP `200` + `{ jsonrpc: "2.0", error: {...} }`。`axios.post` 看到 HTTP `200` 即判定投递成功退出，既不重试，也不写入 `ERROR:QUEUE:router`，导致 `_tasks` 被拒时零告警静默丢单。
2. **重型异步步骤 5s 超时引发 3 次并发重放**：数据入库、AI 批处理等 `_tasks` 目标方法若同步执行超过 `5s`，Router 会在第 5s、6s、8s 连续重放 3 次同一请求（同时写入 `TASK_ERROR: timeout of 5000ms exceeded`），逼迫每个业务服务自行实现 `context === 'task'` 快速 ACK + 内存幂等锁。

---

## 建议上游演进方案

1. **`api/library/router-auth.js` & `api/library/auth.js`（2 行零破坏补齐）**：
   - `parseRouterToken()` 返回对象补齐 `context: payload.context || null`；
   - `auth.js` 的 `middleware` 同步挂载 `req.context = payload.context || null`，使 `req.context === 'task'` 成为跨项目正式公开契约。
2. **`api/router/handlers/tasks.js` 投递回执判据增强**：
   - 检查 `const resp = await axios.post(...)` 的 `resp.data?.error`：
     - 若为确定性权限/参数错误（`-32001` / `-32003` / `-32601` / `-32602`），不盲目重试，直接记入 `ERROR:QUEUE:router`（如 `code: "TASK_RPC_REJECTED"`），消灭 HTTP `200` 静默吞错；
     - 支持在方法自省表或 `_tasks` 项上声明可选 `timeoutMs`（或引导重型 `_tasks` 统一走立即 ACK 模式）。


---

## 处理结论

**2026-12-06 triage（solo 会话）：两项缺口全部属实，当日按 Red→Green 闭环修复落地。**

1. **`api/library/router-auth.js` 与 `api/library/auth.js` 补齐 `context` 透传契约**：
   - `parseRouterToken()` 返回对象新增 `context: (typeof payload.context === 'string' && payload.context) ? payload.context : null`；
   - `library/auth.js` 的公开方法（best-effort）与受保护方法两条认证分支同步挂载 `req.context = payload.context`（本地开发绕过路径不伪造 `req.context`），使 `req.context === 'task'` 成为跨项目正式公开契约。
2. **`api/router/handlers/tasks.js` 回执判据增强与可选 `timeoutMs` 支持**：
   - `postWithRetry` 检查 HTTP 200 与异常响应中的 `data?.error`：命中确定性拒绝错误码（`-32700` / `-32600` / `-32601` / `-32602` / `-32604` / `-32000`..`-32005` / `-32009`..`-32012`）时**不再盲目重试**，立即写入 `ERROR:QUEUE:router`（`code: 'TASK_RPC_REJECTED'`，含 `rpcCode`、`sourceService`、`targetService`、`method`、`error`、`attempts`）；命中瞬态或内部错误（`-32006` / `-32007` / `-32029` / `-32099` / `-32603` 或网络超时）时按退避策略重试，耗尽后写入 `TASK_ERROR`。
   - 超时支持按 `task.timeoutMs` > `CAPABILITY_MAP[method]?.taskTimeoutMs` > `config.tasks.timeoutMs`（`TASK_TIMEOUT_MS`，默认 `5000ms`）解析并钳位在 `[1000, TASK_MAX_TIMEOUT_MS(默认 120000)]`；`service.js`（两处）与 `capability.js` 三条自省构建路径同步透传 `taskTimeoutMs`，`fulfillment` 的 `type: "task"` 动作同步支持声明并透传 `timeoutMs`。
3. **验证**：`router-auth.test.js`、`auth-coverage.test.js`、`router/tests/tasks.test.js`、`fulfillment` 单测与静态门禁全部通过。
