# Catalog 旁路收敛审计反馈：SOLO 框架 4 项原生原语缺口

- **提交日期**：2026-12-22
- **来源仓库**：`catalog`（`HEAD = 2848449e`，在执行「SOLO 原生边界与旁路全量排查」时实证收敛）
- **当前状态**：✅ 已核实落地并完成 `run-2` 双域安全审计闭环（2026-12-22，待切发 `v1.4.6`）

### 处置结论（2026-12-22）
- **缺口 1（P0）**：已全量落地。`core/user` 新增 Bot 分类 `botClass: 'internal' | 'integrator'`（降级至 `integrator` 立即吊销活跃会话）与批量脱敏解析 RPC `user.principal.resolve`；经用户批准后，Router（`handlers/auth.js` / `forward.js` / `tasks.js`）与 `library/router-auth.js` / `library/auth.js` 零额外 Redis RTT 透传 `req.userName` 与 `req.principalType`（`'human' | 'system' | 'integrator' | 'passport' | 'guest'`）。
- **缺口 2（P2）**：保留 `entity.js` 主体按 `id` 寻址边界（`entity.multiGet` / `entity.listAll` 已内置），新增独立薄封装 `api/library/slot.js`（`createSlotIndex`：自动 `$owner` 行隔离、Lua compare-and-del/set 软删悬空自愈、空原型 `byValue` 防污染、批量 `getMany`）。
- **缺口 3（P1）**：新增 `api/library/lock.js`（`acquireLock` / `releaseLock` / `extendLock` / `withLock` + `claimOnce`，随机 128-bit token + Lua 原子释放/续期 + fail-closed）。
- **缺口 4（P1）**：`api/library/outbound.js` 新增 HTTPS-only 组织内网域名白名单 `trustedHttpsHosts` / `SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS`（仅放行 RFC1918 / CGNAT（排除 `100.100.100.200`）/ IPv6 ULA，硬拦回环/元数据/HTTP/跨源重定向跃迁与 `Host` vhost fronting），并在 `api/apps/fulfillment/GUIDE.md` 与 `docs/protocol/zh/fulfillment.md` 附录 D 补齐父子履约终局联动（`barrier` + `barrier_checkin` + `onSettled`）与异步启动（`create(idempotent:true) + transition(_tasks) + stateTtls`）标准配方。
- **安全闭环**：完成 Domain A & Domain B 并行 `run-2` 审计，13 项对抗性用例全量红→绿（`api/tests/unit/security-run2-v146.test.js`）。

---

## 背景

`catalog` 已将 7 条核心异步业务（`visual_pipeline`、`catalog_visual_automation`、`erp_sync`、`white_bg_batch`、`white_bg_rpa`、`catalog-publish`、`sku_enrich`）全面托管至 `@solo/fulfillment`，并将动态运行配置收敛至 `library/config`。但在逐文件审计裸 Redis、跨服务访问与长轮询时，发现仍有 4 类结构性代码**不是业务有意建旁路，而是框架缺少对应原语而被迫在业务层手搓或裸读**。

---

## 缺口 1：跨服务安全获取调用主体名称与 Bot 角色分类（消除裸读 `user:<uid>`）

### 现状与实证
- `api/library/router-auth.js` 当前向业务服务仅注入 `req.user`（UID）、`req.permit`（`'admin' | 'user'`）与 `req.constraints`。
- `user` 核心服务虽有 `user.profile` / `user.bot.get`，但未向业务微服务提供轻量的只读主体解析原语，Router JWT 也未携带调用方显示名（`userName`）与主体类别（人类账号 vs 内部系统 Bot vs 外部集成 Bot）。
- 结果在 `catalog` 中被迫在 3 处跨服务直接读取 `user` 服务的底层 Redis 键 `user:${uid}`：
  - `catalog/api/shared/domain-rules.js`（`canViewFinance` / `canViewUnitCost` 回退读 `user:${uid}`）
  - `catalog/api/apps/content/index.js`（`resolveActorName` 读 `user:${uid}` 记录审计人名）
  - `catalog/api/apps/connector/logic/job.js`（`isTrustedPrincipal` 读 `user:${uid}` 判断是否为系统 Bot）
- 衍生风险：此前因缺乏明确的 `botClass` / `externalIntegrator` 语义，多个分支按 `name.startsWith('system.')` 放行，险些将外部 PoLP 集成 Bot（如 `system.meli_catalog`）误判为内部特权主体。

### 期望原语
1. **Router / `router-auth` 透传只读主体元数据**：在签发/透传请求上下文时补充 `req.userName`（如 `fuu`、`integrator.meli`、`system.content`）与主体分类标识（如 `req.principalType: 'human' | 'system' | 'integrator'` 或在 `permit` 中显式标记 `external: true`）。
2. **可选配套 RPC**：在 `user` 服务暴露面向服务间 `relay` 的只读方法（如 `user.principal.resolve`），按 UID 批量返回 `{ id, name, kind, disabled }`（不含密码/token 哈希），彻底斩断业务服务跨服务读 `user:*` Redis 键的耦合。

---

## 缺口 2：`library/entity` 声明式唯一二级索引 / 业务槽位查询（消除各实体手搓裸 `slotKey`）

### 现状与实证
- `api/library/entity.js` 目前仅保证随机 Base58 主键 `id` 的唯一性，不支持业务自然键（如 `skuCode`、`erpShopId`、`offerId`、`code`）的原生唯一约束与 O(1) 反查。
- 导致 `catalog/api/apps/content/logic/` 下 **8 个实体模块**（`material.js`、`detailpage.js`、`heroimage.js`、`shop.js`、`rpa.js`、`sourcepage.js`、`qacriteria.js`、`style.js`）各自手搓 `slotKey` + 裸 `redis.get / set / del` 及悬空指针自愈；`template.js` 为批量拉取列表也绕过 `entity.list` 直接 `sMembers(INDEX)` + `mGet`。

### 期望原语
1. `createEntity` 配置支持声明式 `uniqueKeys` / `lookupKeys`（例如 `uniqueKeys: ['skuCode', 'erpShopId']`、`lookupKeys: ['styleCode']`），在 `create` / `update` / `delete` / `restore` 中自动原子维护并在 `$owner` 作用域内隔离。
2. 提供 `entity.getBy(field, value)` 与批量读取 `entity.getMany(ids)`，替代业务层直接拼接 `${SVC}:${ENTITY}:${id}` 裸做 `mGet`。

---

## 缺口 3：`api/library/lock.js` 分布式互斥锁与幂等去重原语（消除裸 `redis.set NX EX`）

### 现状与实证
- `api/library/` 已有 `optimistic.js`（乐观锁），但尚无基于 Redis 的轻量互斥锁/短时幂等去重原语。
- `catalog` 在并发写保护与哨兵事件去重中（`slotedit.js`、`connector.js`、`erpsync-sentinel-consumer.js`、`enrichment-sentinel-consumer.js`）散落多处裸 `redis.set(key, '1', { NX: true, EX: ttl })` + `redis.del(key)`（裸 `del` 在超时续跑场景下还有误删他人锁的经典隐患）。

### 期望原语
- 提供 `api/library/lock.js`：
  - `withLock(redis, key, ttlMs, fn)`（随机 owner token + Lua compare-and-del 安全释放，避免锁超时误删）；
  - `claimOnce(redis, key, ttlSec)`（短时幂等消费门禁，内置服务前缀命名规范）。

---

## 缺口 4：`@solo/fulfillment` 父子履约终局联动 + Worker 级出站安全封装

### 现状与实证
1. **父子履约缺少终局推送原语**：`catalog` 中父级极速套图履约（`quick_suite`）需编排多张子履约（`runner_harness` / `gemini_web`）。由于框架暂无「子实例进入终态自动回调父实例事件」的原语，业务层被迫在 `visual-suite-operator.js` 中用 `while (true)` 每 2 秒轮询 `getSubFulfillment` 最长 16 分钟。
2. **异步启动缺少「入队即由 `_tasks` 驱动」的标准范式说明**：虽然 `fulfillment` 已有 `transitions[].actions`（经 Router `_tasks` 异步执行），但在 `create` 阶段如何原子完成「落库 + 异步驱动执行」避免 `setImmediate` 进程内野任务，建议在协议文档中沉淀标准模式（并在实例 `stateTtls` 配合下保证服务重启可自动续跑）。
3. **`library/outbound.js` 在独立 worker 子进程中的轻量复用**：`connector` 的出站 worker（如 `fulfillment-callback.js`、`erp-sync-ingest.js`）需要同时满足「一般外部 URL 严格拦截私网/SSRF + 受信任的同组织跨箱回调域名（如 `meli.w3os.net` 解析至局域网 IP）显式白名单放行」。建议 `library/outbound.js` / `library/ssrf.js` 导出不依赖主进程服务上下文的轻量 `safeFetch` 选项 `trustedHosts`（允许对显式白名单主机豁免私网 IP 拦截，同时保留协议/重定向/大小与超时护栏）。

---

## 建议优先级

| 优先级 | 缺口 | 收益 |
|---|---|---|
| **P0** | 缺口 1（Router 透传 `userName` / 主体类别或 `user.principal.resolve`） | 根除业务跨服务裸读 `user:*` 与 `system.*` 权限误判风险 |
| **P1** | 缺口 3（`library/lock.js`）与缺口 4（`ssrf/outbound` `trustedHosts` + 父子履约终局联动） | 消除裸锁误删风险、统一出站 SSRF/白名单防护、消除父子长轮询 |
| **P2** | 缺口 2（`library/entity` 二级唯一键与 `getMany`） | 统一清掉 8+ 业务实体手搓的 `slotKey` 裸 Redis 索引 |
