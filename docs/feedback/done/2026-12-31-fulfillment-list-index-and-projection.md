# `fulfillment.instance.list` 缺二级索引与轻量投影导致 `O(N²)` 慢查及 `entity` 索引演进反馈

- **来源项目**：`finance`（`BC002`，SOLO `v1.4.8`）
- **反馈日期**：2026-12-31
- **影响接口**：`fulfillment.instance.list`（`api/apps/fulfillment/logic/instance.js:1013`）及 `library/entity` 过滤型台账列表
- **当前状态**：已落地并归档（2026-12-31，含 `run-2` 安全审计全量闭环）

---

## 一、生产现象与 `BC002` 实测数据

`finance` 发票管理平台 V3「履约管理」页切换查看**指定公司的履约历史**（`company.fulfillment.list { bookId, companyId, limit: 20, offset: 0 }`）时，加载明显偏慢。2026-12-31 在 `BC002` 生产节点本机环回（`127.0.0.1:8426`，不含公网与前端渲染）实测如下：

| 调用场景 | 实测耗时 | 响应体积 | 说明 |
| --- | ---: | ---: | --- |
| `company.fulfillment.list`（大公司 66 条，取 20 条） | **818 ~ 860 ms** | 139 KB | 实际只需 20 条 |
| `company.fulfillment.list`（小公司 19 条，取 20 条） | **837 ms** | 90 KB | 公司记录再少也一样慢 |
| `company.fulfillment.list`（全量取 20 条） | **914 ms** | 130 KB | — |
| `company.invoiceclean.issue({ action: 'status' })`（20s 轮询） | **1,186 ms** | 27 KB | 同样触发履约全量扫描 |
| `fulfillment.instance.list`（单次 5 页累计，offset 0~400） | **854 ms** | **12.24 MB** | 占 `company.fulfillment.list` 耗时 95%+ |
| 对照：`company.fulfillment.get`（最大单条 `208 KB`） | **38 ms** | 67 KB | Redis 单点读取极快 |
| 对照：`company.store.list`（200 家店） | **34 ms** | 200 KB | — |
| 关联台账：`company.invoiceclean.list`（`view: 'issued'`, `redState: 'approved_red'`） | **828 ms** | 31 KB | 扫 `COMPANY:ISSUED`（9,326 条）仅返回 7 条 |

### `BC002` Redis 实测体量与结构拆解

- **硬件与 Redis 水位**：4 核 / 11 GiB RAM（可用 9.4 GiB），Redis 总内存 `685.19 MB`（RSS `719.24 MB`），`950,095` keys。
- **`FULFILLMENT:INSTANCE` 规模与增速**：
  - 当前实例数：**472 条**（月增速：2026-10 `16` 条 → 2026-11 `52` 条 → 2026-12 **`403` 条**；随多席位放量预计 500~800 条/月，年增 6,000~10,000 条）。
  - 原始 JSON 总重 **`12.28 MB`**（Redis 内存 `13.87 MB`），平均 **`26.64 KB/条`**（190 条在 20~100 KB，13 条在 100~500 KB，最大 `FL-VOI-20261227-0007` 达 **`208 KB`**，53 次跃迁）。
  - **字段体积占比**：
    - `history`：**`8.80 MB`（71.7%）** —— 列表视图完全不用，却每次全量读取、反序列化并跨 Router HTTP 传输；
    - `meta`：**`3.32 MB`（27.0%）** —— 其中 `trace` 1.03 MB、`bound` 0.90 MB、`invoiceFlow` 0.64 MB。
- **其他大表参考**：
  - `COMPANY:ISSUED`：9,326 条 / `14.15 MB`（预计年增 4~6 万条）；
  - `COMPANY:INVOICECLEAN`：3,885 条 / `15.06 MB`；
  - `INSIGHT:INVENTORY` + `INSIGHT:SALESAGG`：80.6 万 keys / `412.6 MB`（占总 Redis 内存 ~60%）。

---

## 二、根因定位（SOLO 框架源码）

1. **`fulfillment.instance.list` 缺少按 `meta` 维度和 `state` 维度的二级索引，被迫触发业务侧 `O(N² / P)` 翻页全扫**
   - 见 `api/apps/fulfillment/logic/instance.js:1013-1028`：
     ```js
     async list({ state, sourceId, profileId, stateChangedBefore, limit = 50, offset = 0 } = {}, req) {
         const ids = await redis.sMembers(INDEX);
         const keys = ids.map((id) => `${PREFIX}${id}`);
         const results = await redis.mGet(keys);
         let items = results.filter((r) => r !== null).map((r) => JSON.parse(r));
         // 全量 filter + sort 后才 slice(offset, offset + limit)
         return { items: items.slice(offset, offset + limit), total };
     }
     ```
   - 业务侧按主体（`meta.companyId`）、店铺（`meta.storeId`）或仅查活跃单（非终态）时，因接口不支持 `meta` 过滤与 `activeOnly`，只能串行调用 `fulfillment.instance.list({ profileId, limit: 100, offset })` 翻页拉全量再过滤。
   - **放大效应**：456 条记录翻 5 页 = 触发 **5 次全库 `mGet(472)`** = 反序列化 **`2,360` 次完整实例（~61 MB）** + Router 跨进程传输 **`12.24 MB`** JSON。
   - **线性转平方恶化**：按当前 400~800 条/月增速，3~4 个月达到 2,000 条时，翻 20 页全扫将暴涨至 **10~15 秒以上**，直接撞上 Router 10s 转发超时；且 `fulfillment` 尚无 `cursor` 模式或 `activeOnly` 快捷查询，连“查当前有没有在跑的履约单”（建单防重、20s 总览轮询、定时任务）也得全扫所有历史终态单。

2. **`fulfillment.instance.list` 缺少轻量投影 / `history` 剥离，71.7% 载荷纯浪费**
   - `history` 数组随多跳履约（如数电开票 6~15 跳 + 多次重试/续跑）持续增长，目前已占实例总字节的 **71.7%**。
   - 列表场景只需摘要字段（`id / profileId / sourceId / state / prevState / suspension / createdAt / updatedAt / stateChangedAt` 及精简 `meta`），完全不需要 `history`，却被迫在 Redis → `fulfillment` 服务 → Router → 业务服务之间全量序列化与反序列化。

3. **相关共性问题：`library/entity` 高频多条件过滤台账缺少等值二级索引**
   - 虽已在 `2026-12-11` 反馈落地了分片 `readManyData` 和 `cursor` 防阻塞（见 `docs/feedback/done/2026-12-11-peer-timeout-token-and-entity-slow-scan.md`），但当业务台账（如 `COMPANY:ISSUED`、`COMPANY:INVOICECLEAN`）按 `companyId`、`state`、`redState` 做精准筛选时，仍需顺序扫完整个表（9,326 条已需 `828 ms`；涨到 5 万条将达 4~5 秒）。

---

## 三、框架层演进建议（保持向后兼容，严守 SOLO 边界）

### 建议 1（P0）：`fulfillment` 声明式索引 + `list` 过滤下推与 `activeOnly` 快路径
1. **Profile 声明式元数据索引（有界白名单）**：
   - 在 `fulfillment.profile` 定义中允许声明可选 `indexMetaFields`（如 `['bookId', 'companyId', 'storeId', 'actionId']`，上限如 ≤ 8 个标量字符串字段）。
   - 引擎维护按 `createdAt` 为 score 的 Redis `ZSET` 索引：
     - 全局/按 Profile：`FULFILLMENT:IDX:PROFILE:<profileId>`
     - 活跃未终态集：`FULFILLMENT:IDX:ACTIVE:<profileId>`（实例进入终态自动 `ZREM`，使总览轮询、建单防重、定时巡检变为 **`O(活跃单数)`**，通常仅个位数！）
     - 按状态：`FULFILLMENT:IDX:STATE:<profileId>:<state>`
     - 按声明的 `meta` 字段：`FULFILLMENT:IDX:META:<profileId>:<field>:<value>`
   - 在 `create` / `transition` / `update` / `cancel` / `suspend` / `resume` 内同步维护索引，并提供幂等运维方法 `fulfillment.instance.reindex`（供存量数据一键回填索引）。
2. **`fulfillment.instance.list` 扩展参数**：
   - 新增 `metaFilter`（如 `{ companyId: 't4gKKpv4' }`，仅接受该 profile 声明的 `indexMetaFields`，命中单个索引直接 `ZREVRANGE` 取当前页 `limit` 个 ID 再 `mGet(limit)`；多个条件可用小集合交集或小集合驱动过滤）；
   - 新增 `activeOnly: true`（直接读 `ACTIVE` 索引，无需扫历史 `COMPLETED/CANCELLED` 终态单）；
   - 同时保留旧 `limit / offset` 与 `$owner` 隔离语义完全向后兼容。

### 建议 2（P0）：`fulfillment.instance.list` 轻量投影与 `history` 分离评估
1. **短期（接口零破坏）**：`fulfillment.instance.list` 新增 `includeHistory?: boolean`（可选参数，默认保持 `true` 兼容旧调用方，业务列表传 `includeHistory: false`）或 `summary: true`（对齐 `hive.job.list` / `hive.node.list` 惯例），列表路径直接省略 `history`（并可按需裁剪 `meta` 大字段），跨进程 JSON 体积直降 **70%+**。
2. **中期（存储结构优化）**：评估将 `instance.history` 从主实例 JSON 中拆出到独立 Key（如 `FULFILLMENT:HISTORY:<id>`），仅 `instance.get` 与状态跃迁审计时按需读取，彻底避免 `mGet` 列表时把 72% 历史审计数据从 Redis 拉进内存。

### 建议 3（P1）：`library/entity` 等值二级索引与中长期冷热分层评估
1. **中期索引原语**：评估在 `createEntity` 中增加可选 `indexFields: string[]`（标量字符串字段，底层维护 `ZSET` 按 `createdAt` 排序 + 幂等回填），让 `entity.list({ where: { companyId, state }, limit, offset })` 具备 `O(log N + limit)` 能力，惠及 `finance`（`COMPANY:ISSUED` / `INVOICECLEAN`）、`catalog`、`steward` 等全部万级台账。
2. **中长期冷热分层参考**：`BC002` 上仅 `INSIGHT:INVENTORY` + `INSIGHT:SALESAGG` 已达 80.6 万 Key / 412 MB；若后续多账套/多年份持续积累，纯内存 Redis 承载百万级只读分析宽表与多年历史归档单据的性价比会持续下降。建议在 SOLO 长期路线中评估「Redis 热态（状态机/锁/配置/近期活跃台账）+ SQL 归档/分析存储层」的官方原语边界，避免下游业务仓各自私建平行数据库。

---

## 四、预期收益（验收基线）

| 指标 | 现状（`BC002`, 472 条） | 落地建议 1+2 后预期 | 放量至 10,000 条后预期 |
| --- | ---: | ---: | ---: |
| `company.fulfillment.list`（单公司 20 条） | `818 ~ 914 ms` | **`< 40 ms`**（提速 20~50×） | **`< 50 ms`**（现状将超时不可用） |
| 单次列表跨 Router 传输体积 | `12.24 MB`（5 页全拉） | **`< 60 KB`**（降幅 >99%） | **`< 60 KB`** |
| `issue({ action: 'status' })` 20s 轮询 | `1,186 ms` | **`< 50 ms`**（仅读 `ACTIVE` 集） | **`< 50 ms`** |

---

## 五、落地与验收记录（2026-12-31）

1. **P0 · `fulfillment` 声明式二级索引 + 轻量投影 + `reindex`**：
   - 新增 `api/apps/fulfillment/logic/instance-index.js`，在 `profile` 支持 `indexMetaFields`（≤8 安全标量字段，不纳入 `execDigest`）；
   - 维护按 `createdAt` 排序的 `FULFILLMENT:IDX:{ALL,ACTIVE,PROFILE,STATE,META}` ZSET 索引，并通过 `optimisticUpdate` 的 `onMulti` 与所有实例写入口（`create` / `advance` / `suspend` / `resume` / `update` / `peer postMetaWrites` / `prepare onError.metaKey`）绑定进同一 Redis `MULTI` 原子提交；
   - `fulfillment.instance.list` 向后兼容新增 `activeOnly`、`metaFilter`（白名单强校验，单条件省略冗余 `PROFILE` 超集交集直走 `O(log N + limit)`）、`includeHistory: false`（剥离 `history` 并补 `historyCount` + `lastTransitionId`）、`metaFields` 投影；`fulfillment.instance.reap` 同步切至 `ACTIVE` ZSET 快路径；
   - 新增 admin/`system.fulfillment` 幂等运维接口 `fulfillment.instance.reindex`（分布式锁 + `REBUILDING` 降级保护 + 500 键分片清理 + 并发写对账 + `GLOBAL_READY`/`ACTIVE_STALE` 显式标记）。
   - 暂未物理拆 `FULFILLMENT:HISTORY:<id>` Key，保留单 Key CAS 与 WAL 原子性（二级索引 + 投影已将列表读量与载荷压至 `< 5%`）。
2. **P1 · `library/entity` 等值二级索引**：
   - 新增 `api/library/entity-field-index.js`，支持 `createEntity(..., { indexFields })`（≤8 标量/点路径字段，禁用 `sensitiveFields`）、`entity.list({ where })`、`entity.listAll({ where })` 与幂等 `entity.migrateFieldIndexes()`（分布式锁 + 分片清理 + 并发写对账 + 过期 `IDX:READY` 字段自动清理）；
   - 同步接入 `create` / `createMany` / `update` / `delete` / `deleteMany` / `destroy` / `compact` 同一 `MULTI` 维护；`$owner` 行隔离与软删 `status` 过滤严格前置生效。
3. **中长期议题（建议 3 节选）**：Redis 热态 + SQL 分析归档层记入 `docs/planning/BACKLOG.md §6`，本轮保持单 Redis 极简底座。
4. **`run-2` 安全与正确性对抗审计**：共定位并修复 3 项 P0（`where.status` 软删绕过、`reindex`/`migrateFieldIndexes` 并发与孤儿 ID 失活、畸形 `$owner` 兜底放行与 `migrateFieldIndexes` 缺 `$owner` 守卫）、4 项 P1（冗余超集 `ZRANGE 0 -1` 内存放大、无界 `DEL` 单批、`onMulti` 原子性与 `stateGuards.terminal` 变更失效、`IDX:READY` 删后重加陈旧标记）、2 项 P2（`listAll`/`batchSize`/`limit` 边界与 `profile.submit` 对齐），全部补齐回归单测（`13/13` 套件 `234/234` 绿，`precheck.sh` 4/4 绿，`check-doc-drift.js` / `check-error-codes.js` 绿）。
