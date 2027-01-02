# fulfillment 服务任务配方

> 由 fleet-standard `guide` 方法下发（经 Router：`system.guide { service: "fulfillment" }`）。
> 与服务代码同目录、同 commit 更新。方法签名与参数约束以 `methods` 自省为准，
> 本文只讲自省说不出的**任务流程与语义**。

## 这是什么

声明式状态机履约引擎。**profile** 是状态机模板（一组 `transitions`，转移条件用 JsonLogic），
**instance** 是挂在某 profile 上的运行实例。实例只能在 profile 定义的 `(event, from)` 转移间流转，
目标状态由命中规则的 `to` 派生——**调用方推事件，从不指定目标状态**。

## 配方一：直建模板 → 起实例 → 推进（可信路径）

1. `fulfillment.profile.create { id, name, transitions }` — 直建的 profile **无 reviewState → 立即可用**。
   `transitions` 每条 = `{ event, from, to, condition?, actions? }`；实例初始态固定是 `DRAFT`，
   至少要有一条 `from: 'DRAFT'` 的转移，否则实例起来就卡死。
2. `fulfillment.instance.create { sourceId, profileId, idPrefix?, meta?, idempotent? }` — 新实例落在 `state: 'DRAFT'`。
   `sourceId` 是外部订单号，`profileId` 指向上一步的模板；可选业务级单号前缀按 **建单入参 `idPrefix` > `profile.idPrefix` > 环境变量 `FULFILLMENT_ID_PREFIX` > `'FL'`** 三级解析并归一化为 `/^FL(-[A-Z0-9]{2,6})?$/`（如传 `'INV'` 生成 `FL-INV-YYYYMMDD-NNNN` 并按前缀独立维护日序号桶）；传 `idempotent: true` 时按 `($owner, profileId, sourceId)`
   幂等去重，已存在则直接返回原实例并附 `deduplicated: true`（防定时巡检/重试建重单）。
3. （条件读 `instance.meta.<X>` 时）先把这些值备好：`fulfillment.instance.update { id, meta }` 把值
   **合并**进 meta（不是替换），或在下一步用 `metaUpdate` 一次带上。
4. `fulfillment.instance.transition { id, event, metaUpdate? }` — 引擎按 `(event, from=当前state)` 匹配规则，
   `metaUpdate` 在**校验条件之前**合并进 meta，JsonLogic 条件通过才切到规则的 `to`，并把规则 `actions`
   解析成 `_tasks` 交 Router 异步派发。同一 `(event, from)` 可有多条不同 `condition` 的规则 = 分支，
   取第一条条件成立的。
   **数值比较缺字段 = 拦住**（fail-closed）：`<` `<=` `>` `>=` 引用的 `instance.meta.<X>` 任一缺失（undefined / null / 空串；**0 不算缺失**），该条件即为 false，转移报 `Condition not met`。要显式给缺省值写 `{ "var": ["instance.meta.x", 0] }`。`==` / `!=` / `!` 不受影响。

**语义要点**：`cancel` / `hold` 是 transition 的语义包装——分别触发 `cancel_requested` / `hold_requested`，
这两个事件**必须在 profile 里定义为当前状态出发的转移**，否则报 INVALID_PARAM。`resume` 回到 `prevState`
（动态目标，跳过规则匹配，且**不产 `_tasks`**）。`override` 管理员专用，跳过条件强推、history 标 `forced: true`。

**幂等**：transition 本身不幂等，但重复调用通常因当前态已变、事件不再匹配而报 INVALID_PARAM（不会静默重复推进）。
真正的重投保护在 `_tasks`：每个 task 带 `idempotency_key`（`{transition_id}:A{idx}`，`transition_id`
按实例单调递增），Router at-least-once 重投时由下游据此去重——所以别在下游自己再记账。
⚠️ 下游若把去重字段叫**别的名字**（`requestId` 之类），引擎注入的 `idempotency_key` 接不上，要自己在
`action.params` 里拼一个每实例唯一的键：`{ "requestId": { "cat": ["fx-", {"var":"instance.id"}, "-publish"] } }`。
**别写成字符串** `"fx-{instance.id}"`——参数模板不做字符串插值，会原样发出去，于是所有实例共用一个键、
第一张单之后每一张都命中下游幂等返回旧单，**看起来次次成功，实际一次都没派**。

### 🔴 actions 的出口有白名单，默认只有两家

Router 只把 `_tasks` 派给它 task 白名单里的目标，**出厂默认只有 `notification` 与 `gateway`**。
派给别的服务（业务派单、`agent.chat` 等）会被丢弃，而且——

- **看不出来**：白名单是在 `res.json()` **之后**才查的。transition 返回 200、新状态、history 干净，
  响应里连 `_tasks` 字段都没有（Router 发送前删掉了）。被挡下只在服务器上留一行 `console.warn`。
- **判据**：拿 action 里那个幂等键**自己复派一次**下游方法，看回来的是原单还是新单——新单 = 从没派出去过。

要派给别的服务，先改白名单（admin）：

```js
const wl = await call('setting.task.get');            // ← 必须先读
wl.hive = { allowFrom: ['fulfillment'], allowMethods: ['hive.job.create'] };
await call('setting.task.update', { whitelist: wl }); // ← 整体替换，不是合并
```

**`setting.task.update` 是整体替换**：直接写一项会把 notification/gateway 一起抹掉。
`profile.submit` / `profile.update` 的 lint 会**在激活前**把这类不可达的 action 报成 error（规则 7），
所以正常路径下你会先看到明确报错，而不是线上静默丢活。

⚠️ **升级不会带来新的默认白名单**：Router 只在这个 key **不存在**时播种一次。好处是运维改过的白名单
不会被重启/升级覆盖；代价是框架将来往默认值里加一家，**存量部署一个都拿不到，且没有任何提示**。

**条件里可以用 `now`**（epoch ms，与 factory 时间字段同形态）：`{ ">": [{"var":"now"}, {"var":"instance.meta.deadline"}] }`
写停留超时。action 的 `params` 里同样可用——**相对死期用 `+`**，别烤成绝对时刻：

```json
{ "expireAt": { "+": [{ "var": "now" }, 7200000] } }
```

`cat` 与 `+` 是 params 里仅有的两个算子（`library/jsonlogic.js` 的 `RESOLVE_OPS`），
**orchestrator 的 workflow step params 认同一套**——两个声明面不会再一边能写一边静默失效。

## 配方二：外部投稿模板 → 人审激活（投稿闸）

外部 agent **不能自建即用的 profile**，必须走投稿闸（对齐 workflow 的 C1 审批）：

1. `fulfillment.profile.submit { name, transitions, meta_fields?, allowedActions? }` — 先过 lint（静态校验：
   `source`/`action` 方法是否已注册、`source.pick` 路径是否真实、状态机能否离开 DRAFT 等；给 `allowedActions`
   还查动作是否越权）。**lint 有 error 直接拒、什么都不存**（返回 `{ ok:false, lintReport }`）；
   通过则落 `reviewState: PENDING_REVIEW`，**此时仍不可用**。
2. （可选先探路）`fulfillment.profile.generate { requirement }` — 用自然语言让 LLM 产候选 + lint + 有界修复，
   返回**候选** `{ ok, profile, lintReport }`，**不创建**；人审后再 submit/create。
3. `fulfillment.profile.approve { id }` — 管理员审批，**审批人必须 ≠ 投稿人**（职责分离），
   PENDING_REVIEW → APPROVED，落 `approvedDigest`（绑定"批的是哪一版"）。此后 profile 才能被实例使用。
   驳回用 `fulfillment.profile.reject { id, reason? }`。
4. 追溯治理（enroll）：`fulfillment.profile.submit { id, enroll: true }`（管理员）把一个**既有的
   可信直建** profile 转入审核通道——重新 lint（结构坏的拒收、profile 原样保持可用）、置
   PENDING_REVIEW、其实例立即被激活闸冻结，直到 approve。记 `enrolledBy/enrolledAt` 而非
   `submittedBy`：enroll 不算内容投稿（定义早已存在），否则「审批人 ≠ 投稿人」会让单管理员
   系统 enroll 之后无人能批。这是「先跑起来、后补治理」的唯一入口。

**激活闸（关键）**：`fulfillment.instance.create` **和** `fulfillment.instance.transition` 都会拒绝 reviewState 存在且 ≠ APPROVED
的 profile（FORBIDDEN）——新建和 in-flight 实例都拦。改一个已 APPROVED 模板的**可执行字段**
（`transitions` / `meta_fields` / `stateTtls` / `stateGuards` / `concurrency` / `assistPolicy`）会**重新 lint + 回落 PENDING_REVIEW + 清审批**，其 in-flight 实例随之冻结待重审；
只改 `name` 或 UI 展示块 `state_meta`（`label` / `group` / 展示用 `terminal`）不触发回审。

## 坑与约定

- **两条生命周期轴别混**：instance 的业务态是 `state`（DRAFT→…，**无 `status` 键**）；profile 记录是
  `status`（ACTIVE/DELETED 软删轴，**无 `state` 键**）；profile 的审批轴是独立的 `reviewState`
  （PENDING_REVIEW/APPROVED/REJECTED，**直建的没有这个键**）。取错静默走错分支。
- **`submit` 是在审核通道里创建新 profile，不是「提交已有 profile 进审核」**——撞已存在的 id
  会明确报错并指向 enroll。可信直建的 profile 想事后补一道审核，只有
  `submit { id, enroll: true }`（管理员）这一条路，转入即冻结其实例。
- **附带元数据：transition 用 `metaUpdate`，create/update 用 `meta`**（两者语义相同，都是浅合并进
  `instance.meta`）。v1.1.17 起 transition 也收 `meta` 作别名，但**别指望「传错了会报错」**——
  Router 不校验未声明参数，写错的字段既不报错也不进日志，只是悄悄不见（colony 的镜像就这么丢了
  一天多的 `closeReason`/`realizedPnl`，而状态机、事件、history 全绿）。
- **想知道「这一跳的守卫当时读到什么」，看 `history[].meta_update`**（v1.2.15 起，非空才落）。
  `instance.meta` 是**覆盖合并、无版本**的，后一跳会把前一跳的值抹掉：0.55 被拒转人工、0.95 通过之后，
  库里只剩 0.95，光看 history 只知道它去过 NEEDS_HUMAN、不知道为什么。`meta_update` 把那一跳的**输入**
  和**输出**（`state`）记在同一条里。⚠️ 走 `instance.update` 写 meta 的**不进 history**（它不是跃迁），
  只留 `updatedBy` + `updatedAt`——要可回放就把证据随 transition 的 `metaUpdate` 送，别先 update 再空跃迁。
- **profile 软删**：`delete` 是软删，返回**整条记录**（`status: DELETED`），不是 `{ success: true }`；
  `restore` 复活为 ACTIVE；`destroy` 才是真删、返回 `{ success: true }`。instance **不软删**。
- **写方法对 AI 关闭（但向已获授权账号开放自省）**：只有 create/get/list 类是 `ai:true`（LLM 自由对话可自主调）；所有 transition/cancel/hold/
  override/审批类是 `ai:false`——状态推进走人工或明确授权的执行层，不由 LLM 自由触发（决策/执行分层）。若外部哨兵使用最小权限账号（非 admin），只要在 RBAC `permit.services.fulfillment` 中显式授予了这些写方法，调用 `system.capability.list` 即可自省到已授权方法的完整参数契约，同时也可随时调 `system.guide { service: "fulfillment" }` 查阅本配方。
- **自愈环路防 ABA 并发覆盖（`expectedTransitionId`）**：当状态机存在 `EXECUTING <-> needs_assist` 等环路时，迟到的上一轮回调可能因 `fromState` 再次同名而误推状态或覆盖 `meta`。`transition` 与 `update` 均支持可选参数 `expectedTransitionId`（传当前轮次的 `instance.history.at(-1).transition_id`，如 `FL-xxx-T2`），若实例已被推进到新轮次则立即拒绝（`-32602`）。
- **多车道与僵尸单巡检（`stateTtls` + `reap` + `list` 过滤）**：profile 可声明 `stateTtls: { DISPATCHED: { ttlMs: 1800000, event: "timeout_exceeded", reason? } }`（lint 规则 8 校验 `event` 必须存在于该状态出发的 `transitions`），由管理员/定时任务调 `fulfillment.instance.reap { profileId?, dryRun?, limit? }`（或设环境变量 `FULFILLMENT_REAP_INTERVAL_MS` 开启内置巡检）自动收割超时实例并触发下游 `_tasks`；`fulfillment.instance.list` 同时支持 `profileId` 与 `stateChangedBefore` 供只读观测。
- **任意态人工协助断点栈（`suspend` + `resume`）**：RPA 遇验证码/扫码/DOM 漂移时无需在每个状态写 N×M 条 `hold_requested` 规则，直接调 `fulfillment.instance.suspend { id, reason, reasonCode?, checkpoint?, aiSuggestion?, metaUpdate?, expectedTransitionId? }` 进入 `ASSIST_REQUIRED` 并保存 `suspension.blockedState` 与 `checkpoint`；人工排障后调 `fulfillment.instance.resume { id, resolution?, metaUpdate?, expectedTransitionId? }` 原路恢复至阻塞前状态。
- **反静默假成功证据闸门（`transition.evidence`）**：每条 transition 可选配 `evidence: { requiredFields?, rejectMasked?, rejectLoopbackUrls?, minRows?, minBytes? }`，在状态落定前自动拦截 `••••••`/`****` 脱敏乱码、`127.0.0.1`/`localhost` 死链、空表（0 行）等伪成功回执；lint 规则 9b 同时拦截同一模板中 `completed` vs `COMPLETED` 大小写状态分裂。
- **外部执行手最小权限单次回调凭证（`token.issue` + `callback`）**：派单方调 `fulfillment.instance.token.issue { id, allowedEvents, ttlMs?, bindCurrentTransition? }` 签发绑定单实例、允许事件白名单与当前 `transition_id` 的一次性 `flcb_...` 凭证（仅存 SHA-256，同步登记在 `instance.pending_callbacks`）；外部执行手/跨箱回调经 `POST /jsonrpc` public 方法 `fulfillment.instance.callback`（优先走 `Authorization: Bearer flcb_...` 或 `X-Callback-Token` 头，不赋予全局状态推进权限）原子单次消费推进状态。
- **v1.8 声明式收敛五原语（消灭业务仓平行状态机与散装锁）**：
  1. **动作级不可逆幂等锁（`once` / `onceKey`）**：在 `task` 或 `peer_rpc_with_callback` 上设 `once: true`（可选 `onceKey: "tax_submit"`），状态提交时原子登记至引擎自管 `instance.firedOnce`，二次触发（含同状态自环与普通 `override`）一律报 `-32602`（`data.reason = 'ONCE_ACTION_ALREADY_FIRED'`）；仅管理员显式传 `override { id, event, reason, replayOnce: true }` 才允许重放并留痕。
  2. **可执行状态守卫（`profile.stateGuards`）**：`stateGuards[S].terminal = true` 声明业务终态（如 `FAILED`），供 `activeKey`、共享车道与 `assistPolicy` 释放/收口；`stateGuards[S].nonRepeatable = true` 拦截从其他状态重入 `S`（`-32602 NON_REPEATABLE_STATE`，豁免 `resume` 与 `S -> S` 自环）。
  3. **跃迁前置准备与零落盘瞬态键（`transition.prepare` + `transientKeys`）**：规则选定后、证据门禁前以 `system.fulfillment` 身份调用本栈幂等算子（自动注入 `_fulfillment: { instanceId, profileId, fromState, toState, owner }`，`timeoutMs <= 8000`）；`transientKeys` 仅在当跳内存中供即时动作读取（如一次性加密口令 `sealedInputs`），落盘 `meta`、`history`、事件与日志前强制剥离。
  4. **活跃单防重与跨 Profile 物理资源车道（`profile.concurrency`）**：`activeKey` 按 `($owner, profileId)` 在建单时冻结防重（冲突报 `-32009 ACTIVE_KEY_CONFLICT`，读取时自动核验持有者活性防孤儿锁）；`lane` 按物理 `namespace + scope` 跨 Profile、跨租户互斥排队（多跳 `acquireOnStates` 无感续持、`minIntervalMs` 放行间隔、`suspend` 默认保租约防顶号、`releaseOnSuspendCodes` 释放、`cascadeSuspendCodes` 连带预防性挂起 `LANE_CASCADE` 并在持有者恢复后自动归队，响应仅暴露最小信息 `_lane: { status, position }`）。
  5. **确定性挂起分诊与进程内屏障打卡（`profile.assistPolicy` + `kind: "barrier_checkin"`）**：`assistPolicy` 按 `whenReasonCodeIn` / `condition` 驱动 `FULFILLMENT:DELAYED` 有界自动续跑（引擎自管防篡改计数 `instance.assist.autoResumes` + 必带 `resumeEvent` 重派）；`barrier_checkin` 按实例创建时冻结的 `$owner` 作用域进程内直调 `barrier.checkin`，支持 `flcb_` 回调与 `reap` 超时路径精准扇入汇聚。
- **父子履约终局联动配方（禁 `while (true)` 轮询子单）**：父单编排 1 个或 N 个子履约时，**不要在业务算子里 `while (true)` 轮询 `instance.get`**。标准范式：① 父单在扇出前调 `fulfillment.barrier.create({ barrierKey, expectedCount: N, ttlMs, onSettled: { target: 'fulfillment', instanceId: parentId, event: 'children_settled', failedEvent: 'children_failed', timeoutEvent: 'children_timed_out' } })`（1:1 子单传 `expectedCount: 1` 即可）；② 建子单时把 `batchBarrierKey` 写入子单 `meta`；③ 子单 Profile 在所有终态跃迁挂一条 `kind: "barrier_checkin"` 动作（`barrierKey: { "var": "instance.meta.batchBarrierKey" }`、`itemId: { "var": "instance.id" }`、`outcome: "DONE" | "FAILED"`）。任一子单到达终态即进程内原子打卡，全部齐套（或 `barrier.reap` 超时）由引擎唯一一次推进父单。
- **异步启动标准范式（禁进程内 `setImmediate` 野任务）**：`fulfillment.instance.create` 固定落在 `DRAFT` 不派 `_tasks`。需要「落库后立即异步开跑且重启可自愈」时，采用两步标准配方：① `fulfillment.instance.create({ sourceId, profileId, idempotent: true, meta })` 幂等建单；② 立即调 `fulfillment.instance.transition({ id, event: 'start' })` 推入 `DISPATCHED` 并由该跃迁的 `actions` 经 Router `_tasks` 异步驱动下游；③ 在 Profile 的 `stateTtls.DISPATCHED` 配置超时重试/兜底事件，确保服务在 `_tasks` 尚未投递前重启也能由 `reap` 自动接管，零进程内孤儿任务。
- **跨箱直连动作（`peer_rpc_with_callback`）与模糊超时保令**：动作声明 `kind: 'peer_rpc_with_callback'` 时，引擎自动签发绑定当前跃迁的一次性 `flcb_` 回调令并发起跨箱调用（支持 `resultMetaKey` 同步回写对端受理回执、`onError: { event, metaKey? }` 同步派发失败自愈跳转）；若跨箱 HTTP 请求发生**超时/断连等结果未知（ambiguous）错误**，引擎会**保留**已签发的 `flcb_` 令牌不提前撤销，防止对端实际已收单执行完回推时报 `-32003`。
- **延迟动作与 `system.fulfillment` 令牌前置**：动作带 `delayMs` / `notBefore`（以及 `assistPolicy` 自动续跑、`reap` 超时产 `_tasks`）依赖后台循环经 `relay.call('fulfillment.instance.flush' / 'reap')` 穿过 Router 才能真正派发 `_tasks`——部署时**必须**已播发 `RELAY:TOKEN:fulfillment`（`deploy/seed-bots.js` 自动完成）；注意 `barrier.reap` 无内置定时器，若用 `barrier` 超时兜底需由管理员或 `nexus.schedule` 定期调用。
- **v1.8 静态 Lint 附加硬约束**：① 使用 `transition.transientKeys` 时目标态 `to` 必须配置 `stateTtls[to]`（防下游掉线后零落盘瞬态口令丢失导致永久卡单）；② `concurrency.lane` 建议显式关注 `maxHoldMs` / `queueTimeoutMs` 租约上限；③ 条件不满足抛 `-32602` 时 `err.data` 会携带结构化诊断（`reason: 'CONDITION_NOT_MET'` 等）供调用方精确分支。

## 分页与二级索引（v1.4.9+）

- **`fulfillment.instance.list`（无界集合）**：默认 `limit: 50`（最大 `1000`），返回 `{ items, total }`，按 `createdAt DESC` 排序，并接入 `req.signal` 客户端断连中止保护：
  - **二级索引快路径（O(log N + limit)）**：Profile 声明 `indexMetaFields: ['shopId', 'batchNo']`（最多 8 个标量键，不计入审批 `approvedDigest`）后，`instance.list` 传 `{ profileId, metaFilter: { shopId: 'S01' } }`、`{ activeOnly: true }`、`{ state }` 或 `{ profileId }` 均直走 ZSET 索引窗口切片，无需全表反序列化；存量历史实例升级后跑一次管理员幂等维护 RPC `fulfillment.instance.reindex {}` 即可补齐索引。
  - **列表瘦身投影**：列表轮询推荐传 `includeHistory: false`（剥离完整 `history[]`，仅附 `historyCount` 与 `lastTransitionId`）及 `metaFields: ['shopId', 'error']` 按需白名单裁剪 `meta`，避免大单据列表把 MB 级历史数组反复拉过 Router。
- **`fulfillment.profile.list`（有界集合）**：支持 `{ limit?, offset? }`（默认 50），返回 `{ items, total }`。

- **时间戳是 epoch 毫秒数字**（`stateChangedAt`/`createdAt`），不是 ISO 字符串；例外：`hold` 的
  `expectedResume` 参数按 ISO 8601 字符串传。
- **外键 `{targetService}Id`**：`profileId` 指模板；`sourceId` 是外部订单号，刻意不带命名空间（来自任意上游）。
- **Router 全局限流**：错误码 `-32029`，退避重跑；批量操作串行或小并发。
- 本服务满足不了的缺口，提到 `system.report`（用法见 Router guide），别静默绕路。
