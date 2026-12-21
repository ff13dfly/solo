# SOLO 上游 Feedback：面向常驻执行账号的节流滑动续期（`slidingSession`）与只读会话状态查询（`user.session.status`）

- **提出方**：`steward`（千手 RPA 集群，当前 `.solo-version = v1.4.1`）
- **日期**：2026-12-21
- **优先级**：🔴 P0（高发生产事故根治：每满 7 天整批常驻小主机按登录时刻准点集体掉线，阻断税局自动开票、1688/抖店/双 ERP 与跨境全线履约）
- **来源事故单**：`steward/docs/feedback/2026-12-21-plugin-7d-session-expiry-mass-disconnect.md`
- **严守边界声明**：本需求严格遵循 SOLO 原生演进原则——业务仓（`steward`）**不**将低权限 `plugin_*` 账号提权为 `operator`，**不**跨服务直连 SOLO 底层 Redis `session:*` 键，**不**在 11 台 Windows 无人值守小主机明文落盘密码；申请在 SOLO 框架 `core/user` 与 `router` 原生补齐两项最小原语，由 `steward` 升级 `.solo-version` 后规范消费。

---

## 一、现状源码核实与根因定位（基于 SOLO `v1.4.1`）

2026-12-21 15:29 ~ 16:06 BJT，办公机房 5 台常驻小主机（`小主机-01 / 02 / 03 / 06 / 08`，对应账号 `plugin_44 ~ plugin_48`，共 20+ 个隔离浏览器槽位与桌面手）在各自满 7 天（168 小时）节点准点集体 `-32001` 断连（12-20 `小主机-07` `plugin_39` 3 槽 4 秒内同时静默亦为同因）。逐行对照 SOLO `v1.4.1` 源码确认四处确切机制：

1. **会话签发固定 7 天 TTL**：
   - `api/core/user/logic/user.js:284-301`：`user.login.verify` 签发会话固定写入 `SESSION_TTL = 86400 * 7`（`604,800s`），并将 `ttl: SESSION_TTL` 存入 `sessionData`。
2. **Router 滑动续期硬编码仅限 `admin` / `operator`**：
   - `api/router/handlers/auth.js:119-129`：
     ```js
     const tier = sessionUser.power || sessionUser.role;
     if (redisClient.isOpen && !sessionUser.lockedAt && (tier === adminRole || tier === operatorRole)) {
         const ttl = sessionUser.ttl || 1800;
         redisClient.expire(`${config.redis.sessionPrefix}${token}`, ttl)
             .catch(err => console.error('[Auth] Session extend failed:', err.message));
     }
     ```
   - `steward` 的小主机节点账号（`plugin_44 ~ plugin_62`）严格遵循最小权限原则，均为普通角色（`role: 'user'` / `power: 'normal'`），仅授予 `hive.node.*`、`hive.job.*` 与最小 `steward.*` 权限，因此 **Router 永远不会替它们续期**；即便每 15~30 秒持续心跳，满 168 小时 Redis Key 依然准点过期归零。
3. **`user.bot.*` 同样不适用常驻插件**：
   - `api/core/user/logic/bot.js:10`：`BOT_TOKEN_TTL_SEC = 24 * 60 * 60`（固定 24 小时且无滑动续期），且桌面手/浏览器插件侧需要按设备账号登录态执行标准 `user.login.verify` 鉴权与节点归属隔离。
4. **缺少跨服务合法查询会话健康度的只读原语**：
   - `hive` 服务的 `diagnoseHost` 与外围哨兵 `bence-probe` 在排查节点失联或做 `< 24h` 过期预警时，无法通过标准 `relay.call('user.session.*')` 获取目标账号的活跃会话数与剩余 TTL；在严禁直读 `session:*` 裸 Redis 键的前提下，无法在独立浏览器插件（无桌面手宿主场景）完全无心跳时提前识别「即将到期」与「已到期」。

---

## 二、建议在 SOLO 框架补齐的两项原生原语

### 提案 A：`core/user` + `router` 支持账号级「节流滑动续期」（`slidingSession`）

#### 目标
允许管理员为 7×24 无人值守的受控执行账号（如 `plugin_*` / 常驻探针/采集账号）显式开启 `slidingSession: true`，**在不提升任何 `power` / `permit` 权限的前提下**，使持续活跃的心跳会话可平滑续期、永久告别 7 天准点团灭；同时保持全量既有吊销与安全语义零退化。

#### 接口与数据结构建议
1. **账号元数据字段（`core/user`）**：
   - 在 `user` 实体上支持可选布尔字段 `slidingSession`（默认 `false`，普通人类用户行为 100% 不变）；
   - 允许通过既有管理员 RPC `user.account.create` / `user.account.update`（及/或同级管理口，仅 `admin` 可改）开关 `slidingSession`；
   - 可选支持 `maxSessionAgeSec`（默认 `null` 表示不设硬上限，或支持按需配置如 90/180 天最大轮换周期，满足合规要求）。
2. **会话载荷（`user.login.verify`）**：
   - 登录签发 `sessionData` 时，若该账号 `slidingSession === true`，写入：
     - `slidingSession: true`
     - `createdAt: Date.now()`（若尚未记录）
     - `renewThresholdSec`: 默认 `Math.floor(ttl * 3 / 7)`（即 7 天会话在剩余 `< 3 天` 时才触发续期，或可配置）。
3. **Router 节流续期（`api/router/handlers/auth.js`）**：
   - 判定条件扩展为：
     ```js
     const allowSliding = (tier === adminRole || tier === operatorRole) || sessionUser.slidingSession === true;
     ```
   - **关键优化：节流写 `EXPIRE`，消除高频心跳写放大**：
     - 现有 `admin`/`operator` 每次请求都执行 `redisClient.expire(...)`；对 30+ 个小主机槽位每 15~30 秒一次的心跳，若每次都写 Redis 会产生不必要的 AOF/RDB 写入与网络往返；
     - 建议对 `slidingSession === true`（乃至所有 `ttl >= 3600` 的会话）采用**进程内节流 + 剩余 TTL 阈值判断**：
       - 在 Router 进程内用轻量 `Map`/有界 LRU 记录 `tokenHash -> lastCheckedAt`（每 10~30 分钟最多检查 1 次）；
       - 检查时先 `redisClient.ttl(sessionKey)`，仅当 `remainingTtl > 0 && remainingTtl < renewThresholdSec`（例如剩余 `< 3 天`）且未超出 `maxSessionAgeSec` 时，才执行 `redisClient.expire(sessionKey, ttl)` 将 TTL 延回 7 天。
     - **量化效果**：单个 7×24 常驻账号每 **4 天**仅向 Redis 多写 **1 次 `EXPIRE`**（几乎零额外写入），却能确保任何持续在线的执行节点永远不会满 7 天断连。
4. **安全与吊销红线（必须保持不变）**：
   - `sessionUser.lockedAt` 为真时**严禁续期**；
   - 管理员调用 `user.session.logout`、`user.password.reset`、`user.account.disable` / 软删除时，立即删除全部 `session:*` 键，实时踢下线；
   - 节点真离线超过 7 天（如机器断电/闲置超过 168 小时），Redis 键自然过期失效，不会无限存活；
   - 账号 `power` / `role` / `permit` 保持最小权限不变，**绝不**因开启 `slidingSession` 获得任何 `operator` 或跨服务权限。

---

### 提案 B：`core/user` 新增只读原语 `user.session.status`

#### 目标
为业务服务（如 `steward` 的 `hive.host.list` / `diagnoseHost`）与监控哨兵（`bence-probe`）提供标准、脱敏、只读的账号会话健康度查询通道，彻底杜绝跨服务直读 `session:*` 裸 Redis 键的旁路诱惑。

#### RPC 契约建议（符合 SOLO `autocheck` 命名规范）
- **方法名**：`user.session.status`（3 段全小写点分，须同步注册至 `api/core/user/index.js` 与 `handlers/introspection.js`）
- **鉴权要求**：`admin` / `operator`（或内部信任服务经 `relay.call` 调用）
- **入参**：
  ```json
  {
    "uids": ["u_xxx", "u_yyy"],
    "names": ["plugin_47", "plugin_59"]
  }
  ```
  - `uids` 与 `names` 二选一（均限制上限，如单次最多 `100` 个，防全表扫描放大）。
- **出参**：
  ```json
  {
    "items": [
      {
        "uid": "u_xxx",
        "name": "plugin_47",
        "slidingSession": true,
        "activeCount": 1,
        "maxTtlSec": 594579,
        "minTtlSec": 594579
      },
      {
        "uid": "u_zzz",
        "name": "plugin_44",
        "slidingSession": true,
        "activeCount": 0,
        "maxTtlSec": null,
        "minTtlSec": null
      }
    ]
  }
  ```
- **脱敏约束**：
  - 严禁返回 `token` 原文、token 前缀、密码哈希或任何敏感凭证；
  - 仅返回计数与剩余秒数（`TTL`），基于现有 `user` 侧会话索引键查询，复杂度与入参数量呈线性 `O(K)`，避免全库 `SCAN`。

---

## 三、向后兼容与业务侧联调衔接计划

1. **零破坏性变更**：
   - 既有账号默认 `slidingSession = false`，既有登录协议、Router 鉴权流程、Session 结构完全向后兼容；
   - `steward` 侧已在仓内先行落地端侧防误杀与免远控续登闭环（桌面手 `v0.1.48`/`v0.1.49` 上报 `authExpired` + 登录后自动刷新本机共享槽位 + `host-agent v0.2.7`/`v0.2.8` 回传与加密信封转发 + `hive` 新增 `AUTH_EXPIRED` 诊断与 `hive.host.relogin`），与本上游改造完全正交。
2. **`solo` 落地与发版验收清单**：
   - [ ] `core/user` 新增 `slidingSession` 字段、`user.account.*` 读写透传及 `user.login.verify` 写入 `sessionData`；
   - [ ] `router/handlers/auth.js` 实现节流式滑动续期（单测覆盖：普通用户不续期、`slidingSession: true` 剩余 `< threshold` 自动续期、未低于阈值不频繁写 `EXPIRE`、`lockedAt` / `logout` / `resetPassword` 立即失效）；
   - [ ] `core/user` 新增 `user.session.status`（含 `introspection.js` 注册、`autocheck` 零失败、上限校验与脱敏单测）；
   - [ ] `solo` 发布新版本（如 `v1.4.2`），`steward` 同步升级 `.solo-version` bundle；
   - [ ] `steward` 侧为全部常驻节点账号（`plugin_*`）批量开启 `slidingSession: true`，并在 `hive.host` 接入 `relay.call('user.session.status')` 补齐 `< 24h` 预警（`AUTH_EXPIRING_SOON`）与无桌面手场景的 `AUTH_EXPIRED` 核验。

---

## 处理结论（2026-12-21 · 已落地 `main`，待随下个版本发布）

- **提案 A（账号级节流滑动续期 `slidingSession` + `maxSessionAgeSec`）**：
  - `api/core/user/logic/user.js`：`user.account.update` 仅允许 `admin` 开关 `slidingSession`（strict boolean）与配置可选 `maxSessionAgeSec`（`null` 或 `[3600, 10y]` 正整数，拒改 `DELETED`/Bot 账号）；`user.login.verify` 按 `min(7d, maxSessionAgeSec)` 签发初始 TTL 与对应 `renewThresholdSec`。
  - `api/router/handlers/auth.js` & `api/router/config.js`：通过 Scheme F 热同步 `userData.slidingSession` / `maxSessionAgeSec`（管理员开/关对存量会话免重登即时生效）；鉴权侧硬执行 `maxSessionAgeSec`（含时钟回拨钳位）；采用进程内有界 `Map`（`sha256(token)`，冷却期按 `renewThresholdSec / 3` 安全钳位防饥饿）+ 原子 Redis Lua（一次校验无 `lockedAt` + `0 < TTL < threshold` + `EXPIRE`，彻底消除与 `admin.self.lock` 的竞态）。
  - `api/core/administrator/logic/identity.js`：`lockAdmin` 改为原子 `setEx(sessionKey, 60, ...)`。
- **提案 B（只读脱敏会话健康度查询 `user.session.status`）**：
  - 注册至 `api/core/user/{index.js,handlers/introspection.js,config.js}`，走 `assertAdminOrDelegated('user.session.status')`（委托非 admin 禁止探测受保护 `admin`/`operator` 账号）；支持 `uids`/`names` 合并去重（上限 `100`），通过有界 `sScanIterator`（单账号 500 / 单次请求 5000）+ `CHUNK=200` 分片管道 `TTL` + `O(1)` 聚合循环，零 token/salt/hash 泄露；返回 `status` 并将非 `ACTIVE` 账号统一记 `activeCount: 0`。
- **审计与回归**：完成双域并行 `run-2` 对抗性深审（0 P0 · 6 P1 · 7 P2 全部 Red→Green 清零），新增 `api/core/user/tests/sliding-session-and-status.test.js`（纳入 `api/jest.ci.config.js`）并扩充 `api/router/tests/auth.test.js`，14/14 套件（231/231 用例）+ 真实 Redis Lua 验证 + 全部静态门禁通过。
