# 生产多栈演进路线图（`v1.4.10` 基线后）

> **定位**：基于多栈联邦生产环境在 `v1.3.x`～`v1.4.10` 周期内的真实负载、跨栈耦合与商业化交付复盘，提炼出的 SOLO 下一阶段框架级演进台账。  
> **校对基准**：`v1.4.10`（2026-12-31）。  
> **索引关系**：本文为专项下钻台账（drill-down）；集中排期入口仍以 [`BACKLOG.md`](./BACKLOG.md) 为唯一总表，跨网格与模块化主线对齐 [`VERSION.v2.md`](./VERSION.v2.md)。  
> **边界原则**：严格遵守 `CLAUDE.md §1` 纯框架边界（零业务逻辑下沉）与 `CLAUDE.md §5` 保护红线（触及 `api/router/` 的改动须先单独获批，全部改动须过 `run-2` 对抗性安全深审）。

---

## 0. 已就位基线（`v1.3.3` ～ `v1.4.10` 已闭环，勿重复造轮子）

在规划新能力前，以下能力**已在 `v1.4.10` 主干落地并经 `run-2` 审计闭环**，下游项目直接通过 `deploy/scaffold/upgrade.sh` 升级即可获得：

| 领域 | 已落地原生原语（`v1.4.10`） | 代码真源 |
| :--- | :--- | :--- |
| **跨栈履约与索引** | `fulfillment v1.8`（`once` 幂等锁、`stateGuards`、`prepare`/`transientKeys`、`concurrency.{activeKey,lane}`、`assistPolicy`、`delayMs`/`notBefore`、`peer_rpc_with_callback` + `flcb_` 一次性令牌、`idPrefix`）+ **声明式 ZSET 二级索引（`indexMetaFields`、`activeOnly`、`metaFilter`）+ 轻量投影（`includeHistory: false`、`metaFields`）+ 锁续租 `reindex`** | `api/apps/fulfillment/` |
| **实体存储与生命周期** | 等值二级索引（`indexFields` + `list({ where })` + `migrateFieldIndexes()`）、探活免写 WAL（`walIgnoreFields`）、冷热二阶段 `compact()`（`retention` + `slimFields` + 分轮 `timeBudgetMs`）、数组型多值 `$owner` 行隔离、分片批量写 `createMany`/`deleteMany` | `api/library/{entity,entity-field-index,entity-compact}.js` |
| **并发、出站与取消** | 分布式锁 `withLock(..., { autoExtend })`、唯一槽位索引 `createSlotIndex`、统一 SSRF 出站 `outbound.js`（含 `trustedHttpsHosts`）、跨栈 `peer-relay.js`、端到端加密信封 `sealed-envelope.js`、**纯读长循环断连中止 `abort.js`（`req.signal` → `-32007`）** | `api/library/{lock,slot,outbound,peer-relay,sealed-envelope,abort}.js` |
| **身份与会话** | 账号级节流滑动续期（`slidingSession` / `maxSessionAgeSec`）、只读脱敏会话健康查询 `user.session.status`、服务 Bot 分级（`botClass: 'internal' \| 'integrator'`）、跨服务主体注入（`req.userName` / `req.principalType` / `req.context`）与批量解析 `user.principal.resolve` | `api/core/user/`、`api/library/{auth,router-auth}.js` |
| **AI 算力与群通知** | 6 Provider 一致性契约矩阵（`gemini`/`openai`/`qwen`/`bitexing`/`ollama`/`solo-peer`）、生图/修图 `storeAsset: true` 直传 `storage`、分层计量 `byTier` + `byProvider`（含 `.images` 计数）+ `X-Fulfillment-Id` 归因；`gateway.webhook.send` 原生支持 `solo` / `dingtalk` / `wecom` / `feishu` 出站投递与全链路 URL/密钥脱敏 | `api/core/{agent,gateway,notification}/` |

---

## 1. 生产多栈运行实测画像（需求来源）

当下游从「单栈单机」扩展到「多栈多节点联邦协同 + 商业一体机交付」后，生产实测暴露出以下 5 组新瓶颈：

1. **多栈身份割裂与外部网关单点**：6 套活跃 SOLO 业务栈并存 3 套独立用户池；为实现总控壳与各渠道子栈免二次登录，下游被迫在框架外自建反向代理网关、绑定某一业务栈的 Router 做登录认证并手搓 15s 一次性 Ticket 换票——导致该业务栈重启/升级时全员无法新登录。
2. **纯内存 Redis 承载分析宽表逼近性价比拐点**：单业务节点 Redis 达 `95 万 Key / 685 MB`，其中仅两张只读经营分析宽表就占 `80.6 万 Key / 412.6 MB`（~60%）；另有两个重数据栈被迫各自引入裸 PostgreSQL 连接池，游离在 `$owner` 行隔离、WAL 审计与统一备份契约之外；且 `entity-field-index.js` 仅覆盖等值匹配，账期/日期区间查询仍需全扫。
3. **边缘单 GPU 本地推理队列争抢与文本上下文受限**：24 GB 宿主机同时运行 4 套 SOLO 栈与常驻 ~6.7 GB 的本地 9B 多模态模型；后台批量图文任务曾占满推理队列导致跨栈实时异常分诊超时；同时 `agent` 文本接口 `4000` 字符上限使端侧采集的 DOM 摘要/日志证据无法原样喂入分诊。
4. **单向群告警缺入站协办回环 & 端侧/前端仍靠轮询或自建 WS**：群机器人只能单向发告警，人工在群内点卡片恢复挂起单（`ASSIST_REQUIRED`）或审批无原生入站适配器；执行端为低延迟接单自行引入 `ws` 建私有门铃，其余工作台仍以 `20s` 轮询查履约态。
5. **单机多栈进程开销、新栈漏备份与离线一体机授权缺口**：每套独立 SOLO 栈默认拉起十余个微服务进程，同机铺 4～6 栈时内存余量不足 `< 200 MB`；新初始化的轻量栈缺少自描述备份标准件而漏出异地互备；对外商业一体机交付缺少框架级离线 License 验签与全局 `READ_ONLY` 平滑降级阀门。

---

## 2. 六大演进方向与版本分层

按 SOLO「阶段一 `v1.x` 只加不破优先、破坏性/跨架构归 `v2`」（见 [`../runbook/release-and-branching.md`](../runbook/release-and-branching.md)）原则切分如下：

### 方向一：跨栈统一身份与联邦 Ticket SSO 原生化（优先级：P1）

| 分档 | 拟升级内容 | 触及模块 | 备注 / 关联台账 |
| :--- | :--- | :--- | :--- |
| **`v1.x` 只加不破** | **1a. `user.passport.register` 补齐 `bot` 权限模板绑定**（`role` 与 `bot` 二选一），并对齐 `user.passport.verify` 的 `returns_schema.bot` 声明 | `api/core/user/{logic/passport,handlers/introspection}.js` | 对齐 [`VERSION.v2.md` §3.7.3](./VERSION.v2.md)，零 Router 改动 |
| **`v1.x` 只加不破** | **1b. 跨栈一次性 Ticket 换票原语（`user.sso.ticket.{issue,exchange}` 或等价 `passport` 短期断言）**：支持独立轻量身份栈（只开 `router`+`user`+`administrator`）对已登录员工签发绑定 `targetOrigin`、15s 单次消费 `GETDEL` 票据，子栈核销后按本地角色/`permit` 签发独立 Host-only 会话并联动登出吊销 | `api/core/user/`、`deploy/services.minimal.json` | 消除框架外手搓 SSO 网关及绑定业务栈登录单点；保持各子栈本地权限完全自治 |

### 方向二：有序区间索引 +「Redis 热态 + SQL 温冷/分析层」官方边界（优先级：P1）

| 分档 | 拟升级内容 | 触及模块 | 备注 / 关联台账 |
| :--- | :--- | :--- | :--- |
| **`v1.x` 只加不破** | **2a. `library/entity` 有序数值/时间区间二级索引（`rangeFields`）**：在 `createEntity` 支持可选 `rangeFields`（≤ 4 个毫秒时间戳或有限数值字段，维护 `ZSET` score），使 `entity.list({ where })` 支持 `{ $gte, $lte, $gt, $lt }` 区间下推并与 `$owner` / 软删前置交集 | `api/library/{entity,entity-field-index}.js` | 解决财务账期、开票日期、增量同步水位查询退化为全表扫描的问题 |
| **`v2` 中长期** | **2b. 官方双层存储原语（Redis 热态 + SQL 温冷分析/归档层）**：明确状态机/锁/会话/活跃单据留 Redis，百万级只读宽表与跨年历史归档走标准 SQL 适配原语（内置 `$owner` 强制过滤参数化注入、迁移钩子与快照导出声明） | `api/library/`（新模块）、`deploy/scaffold/` | 对齐 [`BACKLOG.md` §6](./BACKLOG.md)；收编下游私建的裸 `pg` 连接池 |

### 方向三：本地与跨栈 AI 算力调度（双车道优先级 + `assetId` 长文本证据）（优先级：P1）

| 分档 | 拟升级内容 | 触及模块 | 备注 / 关联台账 |
| :--- | :--- | :--- | :--- |
| **`v1.x` 只加不破** | **3a. 本地模型并发信号量与双车道优先级（`priority: 'interactive' \| 'batch'`）**：在 `core/agent` 为 `ollama` / `solo-peer` 维护有界并发槽与快慢车道；实时交互/L1 分诊优先放行，后台跑批满载时立即返回 `-32029`（含 `retry_after`）而非堆积拖至网关超时；支持可配置 `OLLAMA_KEEP_ALIVE` 透传 | `api/core/agent/{logic,providers/ollama,providers/solo-peer,config}.js` | 防止单卡宿主机后台视觉/翻译批处理饿死跨栈实时请求 |
| **`v1.x` 只加不破** | **3b. 文本推理支持 `storage` `assetId` 引用输入**：`agent.text.parse` 与 `agent.decide` 新增可选 `assetId` / `assetIds`（经调用方 `$owner` 鉴权直读 `storage`，受控上限如 `64KB～128KB`），突破 JSON-RPC 内联 `4000` 字符限制 | `api/core/agent/`、`deploy/bot-permits.js` | 对齐 [`BACKLOG.md` §3](./BACKLOG.md) DOM 提取遗留项第 ② 条；让异常分诊能读取落盘 DOM/日志证据 |
| **`v1.x` 只加不破** | **3c. 跨 Provider `agent.chat({ messages })` 归一化**：将多轮 `messages`（含 `system`/`user`/`assistant`）统一纳入 `provider-conformance.test.js` 矩阵 | `api/core/agent/providers/*` | 对齐 [`BACKLOG.md` §3](./BACKLOG.md) agent provider 能力面第 ① 条 |

### 方向四：办公群机器人入站交互与协办回调闭环（优先级：P2）

| 分档 | 拟升级内容 | 触及模块 | 备注 / 关联台账 |
| :--- | :--- | :--- | :--- |
| **`v1.x` 只加不破** | **4a. `core/ingress` 钉钉 / 企微 / 飞书入站回调验签适配器**：在 `ingress.source` 支持 `provider: 'generic' \| 'dingtalk' \| 'wecom' \| 'feishu'`，内置各平台签名/时间戳防重放与加密报文解包、挑战握手（URL 验证），将外部员工标识映射为受控事件信封投递 `EVENT:WEBHOOK:{sourceId}` | `api/core/ingress/`、`.agents/skills/solo-webhook-bot/` | 与 `v1.4.8`～`v1.4.9` `gateway.webhook.send` 出站对称闭合，支撑群内卡片点选触发 `approval` 或 `fulfillment.instance.resume` |

### 方向五：原生轻量实时推送门铃（WS Doorbell）与写超时不确定态契约（优先级：P2）

| 分档 | 拟升级内容 | 触及模块 | 备注 / 关联台账 |
| :--- | :--- | :--- | :--- |
| **`v1.x`（⛔ 涉 Router）** | **5a. Router 同端口 `notify-only` WebSocket 门铃**：默认全关，按 `EVENT_EXTERNAL_STREAMS` 白名单开放；仅推送「流名称 + 最新游标 ID」通知帧（at-most-once、零业务载荷泄露），客户端收到门铃后仍经标准鉴权 RPC 拉取数据 | `api/router/index.js`（`server.on('upgrade')`） | ⛔ **涉 `api/router/` 保护区，须经单独授权后实施**；对齐 [`BACKLOG.md` §3](./BACKLOG.md) 对外推送面，退掉下游自建 `ws` 与 `20s` 轮询 |
| **`v1.x`（⛔ 涉 Router）** | **5b. 转发超时不确定态语义收口**：写方法在 Router 转发超时（`-32099`）时附带 `data.ambiguous = true` 提示调用方按 `idempotencyKey` 对账而非盲目重放；纯读方法结合 `AbortController` 断连透传 `req.signal` | `api/router/handlers/forward.js`、`api/library/jsonrpc.js` | ⛔ **涉 `api/router/` 保护区，须经单独授权后实施**；对齐 [`BACKLOG.md` §3](./BACKLOG.md) 转发超时假失败条目 |

### 方向六：单机多栈轻量化、脚手架标准备份与离线一体机底座（优先级：P2 / `v2`）

| 分档 | 拟升级内容 | 触及模块 | 备注 / 关联台账 |
| :--- | :--- | :--- | :--- |
| **`v1.x` 只加不破** | **6a. 生产级单进程合并运行时（`monolith` 模式硬化）与按需服务切片下发**：基于已落地的 `build.sh --services` 与 `monolith-entry.js`，在脚手架 `run.sh` 提供可选 `SOLO_RUNTIME_MODE=monolith`（单 Node 进程按 `services.json` 装载子集服务），显著降低同机部署多套轻量栈的内存底噪 | `api/monolith-entry.js`、`deploy/scaffold/run.sh`、`deploy/build.sh` | 对齐 [`VERSION.v2.md` §4](./VERSION.v2.md) B 线先行档；让单台 24 GB 主机从容承载多套独立渠道栈 |
| **`v1.x` 只加不破** | **6b. 脚手架原生整栈备份/恢复标准件（`backup.sh` / `restore.sh`）**：随 `init.sh` / `upgrade.sh` 下发标准备份脚本（原子快照 Redis `dump.rdb`、`uploads/assets` 与可选外部库钩子；`restore.sh` 强制前置清理 `appendonlydir` 防旧 AOF 覆盖），并在 `doctor.sh --json` 暴露最近备份健康字段 | `deploy/scaffold/` | 防止新初始化栈上线后遗漏备份配置 |
| **`v1.x` / `v2` 可选** | **6c. 离线非对称签名 License 与全局 `READ_ONLY` 平滑降级阀门**：面向私有化一体机交付的可选框架模块（未启用时零开销）：Ed25519 公钥离线验签 `license.lic`（硬件指纹 / 到期与宽限期 / 并发席位与模块白名单）+ 单调时钟防回拨检测 + `ACTIVE → GRACE → READ_ONLY` 全局阀门（`READ_ONLY` 态统一拦截写 RPC、`_tasks` 写派发与 `nexus.schedule` 触发，100% 保留只读查询与数据导出） | `api/core/administrator/`、`api/library/`（若进网关统一拦截则 ⛔ 涉 `api/router/`） | 避免在每个业务服务内散落手写到期判断导致漏口或误锁客户历史数据导出权 |

---

## 3. 建议推进节奏

1. **第一批（纯 `v1.x`、零 Router 改动、立竿见影）**：
   - `1a`（`user.passport.register` 补 `bot`）+ `2a`（`entity` `rangeFields` 有序区间索引）+ `3a/3b`（`core/agent` 本地推理快慢车道 + `assetId` 长文本证据输入）+ `6b`（脚手架标准 `backup.sh`/`restore.sh`）。
2. **第二批（纯 `v1.x` 独立特性包）**：
   - `1b`（独立轻量身份栈 Ticket SSO 换票原语）+ `4a`（`ingress` 三大办公平台入站回调验签）+ `6a`（`monolith` 轻量单进程生产运行时）。
3. **第三批（涉 `api/router/` 保护区或 `v2` 跨架构立项，逐项先出规格获批后动工）**：
   - `5a/5b`（Router WS 门铃与转发超时不确定态契约）→ `6c`（离线一体机 License 与全局 `READ_ONLY` 阀门）→ `2b`（Redis 热态 + SQL 温冷分析/归档官方双层存储原语）。
