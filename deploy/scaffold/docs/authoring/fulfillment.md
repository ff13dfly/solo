# 业务履约状态机 · 编写指南（AI / 人都能照着写）

> 本文件让你（或一个 AI）**只凭脚手架交付的信息**就能写出一条 `fulfillment` 引擎可直接运行的高可靠业务履约流。
> 校准基准：与 `{{PROJECT_NAME}}` 随附的 Solo v{{SOLO_VERSION}} **`@solo/fulfillment`（Protocol v1.8）执行引擎**逐字段对齐——引擎不支持的草案字段（如 `ai_hooks`）这里**不会出现**。
> 运行时亦可随时调用 `system.guide { "service": "fulfillment" }` 查阅内置任务配方。

---

## 0. 先选对工具：`fulfillment` vs `orchestrator`

| 场景特征 | 用哪个 | 为什么 |
|---|---|---|
| 秒级内顺序调完 2～5 个 `ai:true` RPC、无需等待外部回调 | **orchestrator**（见 [`workflows.md`](./workflows.md)） | 内存顺序跑完即返，轻量直接 |
| 跨分钟/跨天长周期、需等外部 RPA/Webhook 异步回调（`flcb_`）、需浏览器/账号物理车道互斥排队、或含**不可逆外部写操作**（开票/打款/上架） | **fulfillment**（本文件） | 自带乐观锁审计链、单次回调凭证、动作级不可逆锁 `once`、物理共享车道 `lane`、断点挂起 `suspend` 与有界自动续跑 `assistPolicy` |

### 0.5 按需选用：基础层（覆盖 80% 流程） vs 高级收敛层（别一上来全堆满）

- **基础层（普通异步审批 / Webhook / 内部长流程只用这 4 样）**：`transitions`（`event`/`from`/`to`/`condition`）+ 本栈 `actions: [{ type: "task" }]`（或 `token.issue` + `callback`）+ `stateTtls` 超时收割 + `concurrency.activeKey` 防重。
- **高级收敛层（仅跨箱执行器、物理浏览器/账号排队、或不可逆外部写操作按需开启）**：`peer_rpc_with_callback`（含 `once: true` 单次锁）、`stateGuards.nonRepeatable`、`prepare` + `transientKeys`（瞬态密文零落盘）、`evidence`（反空表/脱敏假成功）、`concurrency.lane`（跨单物理车道排队）、`assistPolicy`（有界自动续跑）、`barrier_checkin`（子单扇入汇合）。

---

## 1. 头号设计铁律：拆细一级状态，严禁 `meta.phase` 自环套娃

- ❌ **头号反模式（严禁）**：只建一个粗状态 `EXECUTING_TASK`，写十条 `EXECUTING_TASK -> EXECUTING_TASK` 自环，靠 `instance.meta.phase` 在业务 JS 里写二级 `switch` 暗跳。这样 JSON 完全丢失先后拓扑，超时 `stateTtls`、不可重入守卫 `nonRepeatable` 与车道授权 `acquireOnStates` 全部失效，AI 排障成本翻倍。
- ✅ **标准做法**：把每个真实的推进/等待里程碑拆成**大写一级状态**（如 `DRAFT -> B_PACKING -> C1_SUBMIT -> C2_VERIFY -> COMPLETED`），再用纯展示字段 `state_meta[STATE].group` 给前端进度条聚合成 3～5 个宏观阶段（修改 `state_meta` **不改变** `approvedDigest`，不会冻结在途单据）。

---

## 2. 方言防串味对照表（刚看完 `workflows.md` 必读）

`fulfillment` 与 `orchestrator` 的模板语法**不同**，切勿混写：

| 用途 | ❌ 错误写法（静默当字面量或报错） | ✅ `fulfillment` 正确写法 |
|---|---|---|
| 读实例元数据 / 单号 | `"$input.amount"` / `"{instance.sourceId}"` | `{ "var": "instance.meta.amount" }` / `{ "var": "instance.sourceId" }` |
| 拼动态幂等键 / 作用域 | `"req-{instance.id}"`（不做字符串插值！） | `{ "cat": ["req-", { "var": "instance.id" }] }` |
| 算未来时间戳（相对 `now`） | 写死绝对时间戳 | `{ "+": [{ "var": "now" }, 3600000] }`（`now` 为 epoch ms） |
| 数值比较缺字段兜底 | `{ ">=": [{ "var": "instance.meta.qty" }, 1] }`（`qty` 缺失直接判 `false`） | 允许缺省为 0 时写 `{ "var": ["instance.meta.qty", 0] }`（`0` 本身算合法有值） |
| 写入元数据参数名 | 在 `create/update` 传 `metaUpdate` | `instance.create` / `update` 用 **`meta`**；`instance.transition` 用 **`metaUpdate`**（兼容 `meta` 别名） |
| 同跳内读 `prepare` 返回值 | 在同一条规则的 `condition` 里读 `prepare` 产出的键 | **不可行**：引擎执行序固定为 **① `condition` 选规则 → ② `nonRepeatable` & `once` 守卫 → ③ 调 `prepare` → ④ 过 `evidence` → ⑤ 过 `lane` → ⑥ CAS 落盘** |

---

## 3. Profile 顶层与 v1.8 五大收敛原语速查

`fulfillment.profile.create`（可信直建，入库即强制校验图结构与 v1.8 语法）或 `fulfillment.profile.submit`（外部投稿 → `approve` 激活，额外校验目标方法已注册与 `_tasks` 白名单）接收以下结构：

### 3.1 顶层字段

| 字段 | 必填 | 作用 |
|---|:---:|---|
| `id` / `name` | ✅ | 模板唯一标识（如 `invoice_issue_v1`）与名称 |
| `idPrefix` | ❌ | 业务级单号前缀（如 `'INV'` 或 `'FL-INV'`，归一化校验 `/^FL(-[A-Z0-9]{2,6})?$/`，生成 `FL-INV-YYYYMMDD-NNNN`；优先级低于建单入参 `idPrefix`，高于环境变量 `FULFILLMENT_ID_PREFIX`） |
| `transitions` | ✅ | 状态转移数组；实例初始态固定为 `DRAFT`（内置终态 `COMPLETED` / `CANCELLED`） |
| `meta_fields` | ❌ | 元数据声明；可配只读自动拉取 `source: { service, method, params?, pick }`（仅允许 `get/list/query/search/count/resolve/info` 后缀，禁调 `user/admin/setting/system`） |
| `stateTtls` | ❌ | 状态停留超时收割：`{ STATE: { ttlMs, event, reason? } }`（`lane` 排队期挂起，获租约刻起算） |
| `stateGuards` | ❌ | **可执行状态守卫**：`{ FAILED: { terminal: true }, C1_SUBMIT: { nonRepeatable: true } }`。`terminal: true` 触发释放 `activeKey` 与 `lane`；`nonRepeatable: true` 阻断跨态重入（报 `-32602 NON_REPEATABLE_STATE`，豁免同态自环与 `resume`） |
| `concurrency` | ❌ | **双层并发护栏**：① `activeKey`（字符串或 JsonLogic，建单时按 `($owner, profileId)` 冻结防重，冲突报 `-32009 ACTIVE_KEY_CONFLICT`）；② `lane`（物理共享资源车道，见 §3.3） |
| `assistPolicy` | ❌ | **确定性挂起分诊**：按 `whenReasonCodeIn` + JsonLogic `condition` 判定 `auto_resume`（配 `delayMs: 1000..86400000` + 必填 `resumeEvent`）或 `hold`，顶层防篡改计数 `instance.assist.autoResumes`（人工 `resume` 自动归零） |
| `indexMetaFields` | ❌ | **声明式 ZSET 二级索引**（`v1.4.9+`）：最多 8 个顶层安全标量 `meta` 键（如 `["companyId", "storeId"]`），**不计入 `approvedDigest`**（调整索引不冻结已批模板）；配合 `instance.list({ profileId, metaFilter, activeOnly, includeHistory: false, metaFields })` 实现 `O(log N + limit)` 快查与轻量投影，存量单据升级后调一次 `fulfillment.instance.reindex` |
| `state_meta` | ❌ | 纯 UI 展示元数据 `{ STATE: { label, group, terminal? } }`，不计入 `approvedDigest` |

### 3.2 单条 `transition` 与三类动作（`actions[]`）

- **`prepare`（前置算子 + 零落盘密文）**：
  `{ service, method, params?, timeoutMs?(<=8000), transientKeys?: ["pendingDispatch"], onError?: { event: "suspend" | "<ev>", reasonCode?, metaKey? } }`
  - 以 `system.fulfillment` 身份经 Router 同步调用，自动注入 `_fulfillment: { instanceId, profileId, fromState, toState, owner }`；
  - `transientKeys` 列出的返回键**仅在当跳进程内存中**供给即时动作（如 `paramsFromMeta: "pendingDispatch"`）与 `evidence`，落盘 Redis、`history`、事件与 `barrier_checkin` 前强制剥离；声明 `transientKeys` 时目标态**必须**配置 `stateTtls`，且消费瞬态键的动作禁止声明 `delayMs`/`notBefore` 或进入 `lane.acquireOnStates`。
- **`evidence`（反假成功门禁）**：
  `{ requiredFields?: ["fileUrl"], rejectMasked?: true, rejectLoopbackUrls?: true, minRows?: { "rows": 1 }, minBytes?: 128 }` —— 自动拦截空表、`****`/`••••` 脱敏乱码与 `localhost`/`127.0.0.1` 死链。
- **三类可执行 `actions[]`**：
  1. **本栈异步任务**：`{ type: "task", service?, method, params, timeoutMs?, delayMs?, notBefore?, once?, onceKey? }`（经 Router `_tasks` 派发，携带 `req.context === 'task'` 与自动注入的 `idempotency_key`；可选 `timeoutMs` 范围 `1000..120000`，默认 `5000`；确定性 JSON-RPC 拒单不盲目重试并直接写入 `ERROR:QUEUE:router` 的 `TASK_RPC_REJECTED`）。**跨箱慢算子约定**：若 `step` / 业务算子内部会跨箱调用对端服务（如 `preflight`、`resolvePlaybook` 等），必须显式声明 `timeoutMs`（建议 `15000`–`30000`，或在目标方法自省中声明 `taskTimeoutMs`），切勿沿用 `5000ms` 默认值以免触发无谓重试。
  2. **跨栈带回调委托（推荐外部 RPA / 跨箱写操作）**：
     `{ kind: "peer_rpc_with_callback", peer: "worker", method: "worker.job.dispatch", paramsFromMeta?, params?, once?: true, onceKey?: "submit_issue", resultMetaKey?: "bridgeInfo", callback: { allowedEvents: ["ok_ev"], ttlMs? }, onError?: { event: "suspend", metaKey: "dispatchErr" } }`
     —— 状态提交同事务自动签发绑定单实例与 `expectedTransitionId` 的一次性 `flcb_...` 令牌，对端完成后调公开方法 `fulfillment.instance.callback` 推进。当对端派发遇到不确定超时/网络故障（如 `-32099` / HTTP `502`/`503`/`504` / `ETIMEDOUT`）且未配置 `onError.event` 跳变时，引擎会保留在途 `flcb_` 令牌并在 `pending_callbacks[]` 标记 `dispatchAmbiguous: true`，确保延迟回调不被误杀（确定性拒单码仍立即吊销）。
     **`once: true`** 将 `onceKey` 写入引擎托管的 `instance.firedOnce`，重入（含自环和普通 `override`）一律报 `-32602 ONCE_ACTION_ALREADY_FIRED`，仅管理员传 `override { id, event, reason, replayOnce: true }` 才放行并留痕。
  3. **进程内扇入屏障打卡**：
     `{ kind: "barrier_checkin", barrierKey: { "var": "instance.meta.batchKey" }, itemId?, outcome?: "DONE"|"FAILED"|"SKIPPED", result?, skipIfEmpty?: true }`
     —— 按建单时固化的 `$owner` 作用域同进程幂等打卡（兼容匿名 `flcb_` 回调与管理员 `reap` 超时路径），全部子单到齐后单次唤醒父协调单。

### 3.3 物理共享车道 `concurrency.lane` 要点

```json
"lane": {
  "namespace": "shared_worker_slot",
  "scope": { "cat": [{ "var": "instance.meta.nodeId" }, ":", { "var": "instance.meta.platform" }] },
  "acquireOnStates": ["AUTH_LOGIN", "SCRAPING"],
  "maxConcurrent": 1,
  "minIntervalMs": 5000,
  "maxHoldMs": 1800000,
  "queueTimeoutMs": 2700000,
  "releaseOnSuspendCodes": ["NODE_OFFLINE"],
  "cascadeSuspendCodes": ["NODE_OFFLINE"]
}
```
- **跨 Profile、跨 `$owner` 共享**：凡 `namespace + scope` 相同的实例共享同一把物理锁（`scope` 求值为空串则该单不受车道约束）；在 `acquireOnStates` 连续状态间流转无感续持租约；排队时响应仅返回 `_lane: { status: "QUEUED", position }`，当前跳动作自动暂存并在轮到租约时经 `flush` 补发。
- **挂起与连带保护**：普通 `suspend`（如 `CAPTCHA` 扫码）默认**保留租约**防别人插队顶号（若人工一直未处理超过 `maxHoldMs`，`reap` 会自动驱逐过期租约）；命中 `releaseOnSuspendCodes` 立即让出车道；命中 `cascadeSuspendCodes` 将同车道排队等待者预防性挂起为 `LANE_CASCADE`（跨租户不暴露持有者 ID），持有者 `resume` 或 `cancel` 时等待者自动恢复归队。

---

## 4. 上线接线 4 步检查单（写完 JSON 必核）

1. **开通 `_tasks` 出口白名单（读-改-写，禁直接覆盖）**：Router 出厂只放行 `notification` 与 `gateway`。若 `actions` 派给本栈其他服务，须用管理员账号执行 `setting.task.get` → 追加目标服务与方法 → `setting.task.update`（直接传单条会把默认白名单抹掉）。
2. **授予 `transition.prepare` 最小权限（如用到 `prepare`）**：在 `deploy/bot-permits.js` 给 `'system.fulfillment'` 显式添加精确方法名（严禁 `'*'` 通配），运行 `node deploy/seed-bots.js` 同步令牌；被调业务方法须从 `params._fulfillment.owner` 核验租户归属。
3. **开启超时与延迟驱动**：在 `.env` 配置 `FULFILLMENT_REAP_INTERVAL_MS=30000`（`FULFILLMENT_DELAY_TICK_MS` 默认 `2000` 已开启），或由 `nexus.schedule` 定期调用 `fulfillment.instance.reap` / `flush`。
4. **幂等建单、快查投影与排障诊断**：
   - **建单防重**：调用 `fulfillment.instance.create` 时传 `idempotent: true`（按 `$owner + profileId + sourceId` 原子去重，重投返回 `{ ...existing, deduplicated: true }`）；
   - **列表快查**：工作台轮询或按业务维度查列表优先传 `activeOnly: true` / `metaFilter`（须先在 Profile 声明 `indexMetaFields` 并对历史数据跑一次 `fulfillment.instance.reindex`）及 `includeHistory: false`（省去 ~70% 审计历史载荷）；
   - **条件排障**：若 `transition` 报 `-32602 Condition not met`，直接查看 `error.message` 与 `error.data.missingMetaKeys`——引擎会直接列出当前所处 `fromState`、评估的候选目标态以及条件中缺失（`undefined`/`null`/`""`）的 `meta` 键名。

---

## 5. 可直接抄用的两个标准样板

位于 [`fulfillment-examples/`](./fulfillment-examples/)（已由 CI 静态校验与引擎 100% 对齐）：

- [`01-readonly-lane-harvest.json`](./fulfillment-examples/01-readonly-lane-harvest.json)：**只读采集流**（`activeKey` 防重 + `lane` 物理节点排队与 `NODE_OFFLINE` 级联保护 + `assistPolicy` 冷却自动续跑 + `evidence` 防空表/死链 + `barrier_checkin` 批次汇合）。
- [`02-irreversible-prepare-once.json`](./fulfillment-examples/02-irreversible-prepare-once.json)：**不可逆外部写操作流**（`stateGuards.nonRepeatable` + `prepare` 瞬态密文 `transientKeys` 零落盘 + `peer_rpc_with_callback` `once: true` 单次锁 + 超时转只读核验防重开 + `state_meta` UI 分组）。
