# user 服务任务配方

> 由 fleet-standard `guide` 方法下发（经 Router：`system.guide { service: "user" }`）。
> 与服务代码同目录、同 commit 更新。方法签名与参数约束以 `methods` 自省为准，
> 本文只讲自省说不出的**任务流程与语义**。

## 这是什么

系统的账号与身份中枢：内部用户账号（SHA-256 挑战-响应登录）、Session、
权限（permit / role 模板）、以及**外部主体 passport 身份线**（设备令牌 → 升级到邮箱/手机锚）。
只管"人/主体"，不含业务逻辑。

> **注册 + 登录的完整配方（含 salt/hash 派生坑 + 可拷贝代码）不在这里**——见匿名
> `system.guide`（无参）返回的 **§2b**。本文只讲**登录之后**的能力。

## 配方一：认识自己（别用 user.profile 查自己）

- 登录回执 `user.login.verify` 已直接带回 `permit` **和** `categories`——读自己的权限/等级
  用登录回执即可，**不必额外调 `user.profile`**。
- `user.profile` 受 **Router permit + handler 双重门控**：仅在调用者 permit 包含 `user.profile` 时才可到达服务；handler 内允许读自己（`req.user === uid`）、admin 读任意人，或内部 `system.*` 服务 bot（非 `integrator`）跨服务读取脱敏档案（自动剥离 `permit` 与 `devices`）。
- 系统有**两条互相独立**的权限轴（代码里 `user.role.assign` 注释明确，最容易混）：
  - **RBAC 轴** = `user.role` + `user.permit`（`{ allow_all, services, constraints }`）——决定能调哪些方法、看哪些行。
  - **TIER 轴** = `categories.POWER`（admin/operator/normal）——决定 portal 访问与 session 策略。
  - `user.role.assign` 只动 RBAC，**绝不碰** `categories.POWER`；改等级走 `user.account.update` 的 `categories`。

## 配方一之二：从零建一个能用的 operator 账号（三步缺一不可）

新项目的第一个运营账号要跨三道坎，**每道坎失败时的信号都指向错误的方向**，所以按顺序做完再验：

1. **建账号**：`user.register { name, salt, hash, email?, phone? }`——`salt`/`hash` **必填且由客户端算**
   （派生方式见匿名 `system.guide` §2b）。服务端拿不到也**无法找回明文密码**；后续若需改密或管理员强制重置，必须由客户端重新派生新 `salt`+`hash` 并调用 `user.password.reset { uid, salt, hash }`（原子替换凭据、清空设备指纹并吊销该账号全部活跃会话）。
   v1.1.17 起注册漏传 `salt`/`hash` 直接 `-32602`；**此前是随机生成一个谁都不知道的凭证 + 返回 `success:true`**，
   账号无法直接登录，且只在第一次登录时以「密码错」的形态暴露。
2. **给等级**：`user.account.update { uid, categories: { POWER: 'operator' } }`——
   operator portal 的登录闸读的是 **`categories.POWER`**（不是 `ROLE`，也不是 permit）。
   漏了这步：密码正确、登录 RPC 成功，但前端当场登出并提示等级不符。
3. **给权限**：`user.role.assign` 或 `user.permit.update`——新账号 permit 是空的
   （`{ allow_all:false, services:{} }`），漏了这步能进 portal，但**每个业务方法都 `-32005`**。
   v1.1.17 前的 portal 会把这种失败渲染成「还没有数据」并引导你去点「+ 新建」（那个动作再撞一次
   `-32005`），排查方向会被带向数据写入链路。

**验完再交付**：拿新账号真登一次 + 打开一个业务列表页。前两步的失败都发生在登录，第三步的失败
只在数据页可见——只验登录不算验完。

## 配方二：给用户配权限（RBAC，admin/permit-gated）

模板优先，别手搓 permit 对象：

1. 定义角色模板：`user.role.set { role, services, ownerField?, scope? }` — 命名的 permit 模板。
   - `scope:'external'` 的角色**必须**给 `ownerField`（行隔离 `$owner`），否则 `-32602`。
   - `set` 是整体覆盖 `constraints`——更新外部角色时要**重新带上** `ownerField`，否则会静默丢掉隔离。
   - **执行位置**：`$owner` 自 v1.1.16 起由 Entity Factory 在数据层自动执行（服务经
     `requestContext(req)` 注入即生效）；绕过工厂的自定义数据路径仍须服务自行过滤。
     v1.1.15 及更早只有"声明被强制"、没有执行——见 passport.md §3.6/§3.7。
   - 下发形态是 `$owner: { field, value }`，**判定归属的是 `value` 不是调用者 uid**（代理调用下
     两者会分叉）；**无请求上下文的直调（后台循环）不过滤**。验收别只看"我能看到自己的"——
     单租户下它与"根本没过滤"结果相同，要改一行 owner 为他人再看它是否消失（passport.md §3.6）。
2. 物化到内部用户：`user.role.assign { uid, role }` — 把模板 permit **拷贝**进 `user.permit`。
   是物化不是运行时解析：**改了 role 模板，得对每个用户重新 assign 才生效**。
3. 个别用户例外：`user.permit.update { uid, permit }` — `permit` 结构须 `{ allow_all:boolean, services:object }`，否则 `-32602`。

**幂等**：set / assign / update 都是覆盖写，重跑安全。查权限用 `user.permit.get { uid }`（会把 legacy 字符串 permit 归一成对象）。

## 配方三：外部主体身份线（passport：设备 → 升级）

面向"先匿名用、之后再绑邮箱/手机"的外部端。三段均 **public**，但受 `config.passport.issuance`
**fail-closed** 门控（缺省 `closed` = 全拒；要 `device` / `otp` / `pending` 模式才放行）：

1. 设备签发（TOFU，无 OTP）：`user.passport.device.issue { anchor, app }` → `{ deviceToken, deviceId }`。
   `anchor` 由设备自己生成；需 `issuance=device`。**只认首次**：该 anchor 已有护照就 `-32005`——
   丢了设备令牌 = 换一个新设备 anchor（否则任何人都能给别人的 anchor 追加自己的设备）。
2. 换会话：`user.passport.verify { anchor, deviceId, deviceToken }` → 受限 session（24h）。
   权限来自**实体绑定**的 bot/role，**绝不信客户端传的 role**；且必须行隔离（`$owner`），否则服务端拒发（`INTERNAL_ERROR`）。
3. 升级到邮箱/手机锚：先 `user.passport.otp.request { anchor:<新锚>, channel }` 拿 OTP，
   再 `user.passport.upgrade { anchor:<旧设备锚>, deviceId, deviceToken, newAnchor, otp }`
   —— 需**同时**握有设备证明 + 新锚 OTP。成功后旧锚置 `DISABLED`（记 `upgradedTo`），
   身份（role/bot/meta）迁到新锚并发新设备令牌。

**anchor 的保留命名空间**（所有签发路径 + `verify` 都拒，`-32602` / `-32003`）：以 `system.` 开头、
含 `:`、或等于某个内部账号的 uid。护照会话的 uid 就是 anchor，而 Router 按同一个 keyspace 解析 uid——
撞上就会被当成那个内部账号或 bot（2026-09-27 之前确实会）。正常的邮箱 / 手机号 / 设备 id 不受影响。

**被管理员 `disable` 的护照**，自助路径（`otp.verify` / `device.issue` / `upgrade` 到它）**不能**把它重新激活
（`-32003`）；只有管理员 `user.passport.register` 能。

**次序 / 幂等**：OTP 一次性消费，验证成功即删；错次累加到上限触发锁定；`user.passport.otp.request`
有每锚固定窗口限流，超了抛 `-32029`（带 `retry_after`）。`user.passport.upgrade` 前必须先
`user.passport.otp.request`。

## 配方四：切断一个已泄露的凭据（三类 principal 通用）

`user.token.revoke { uid }`（admin，或获 `user.token.revoke` 显式授权的服务对非 admin 账号）删掉该 uid **全部** live session，返回 `{ uid, revoked }`。
三类 principal 都覆盖：内部账号、bot（`system.*`）、passport 锚。
普通用户自助登出走公开接口 `user.session.logout { all?: boolean, token?: string }`（仅销毁调用者本人的当前或全部会话）。只读排查在线状态与主体展示名可用 `user.session.status { uids?, names? }` 与 `user.principal.resolve { uids }`（均脱敏、不暴露 token）。

**删账号即吊销**，不用再单独调一次：`user.account.remove`（软删）与 `user.account.destroy`（硬删）
都会顺手 `killSessions`，返回里带 `revoked` 条数。停 bot 用 `user.bot.suspend`（可逆，同样杀活 session）。

**兜底：就算漏了上面这些，Router 也不会让它继续授权。** 每次请求解析身份时会重查账号记录：
`status` 不是 `ACTIVE`（软删/停用）或记录已不存在（硬删）一律降级成 guest——**追溯生效**，
对"修复前就已经发出去"的 token 同样有效，不依赖任何索引被正确维护过。

⚠️ `revoked: 0` 的含义是"该 uid 当前没有活着的 session"，**不再**意味着"这类账号不在覆盖范围内"
（2026-09-22 之前是后者：人类登录不写反向索引，revoke 对浏览器账号永远删 0 条还报成功。
见 `docs/feedback/done/account-deletion-does-not-revoke-live-sessions.md`）。
2026-09-27 再补一处：反向索引曾带 7 天 TTL，而 admin/operator 的 session 每次请求都被 Router 续期，
一直在用的 admin token 一周后就掉出索引、revoke 删 0 条。现在索引不带 TTL（签发时顺手清掉已失效成员），
升级后首次启动还会把此前发出、不在索引里的活 session 补进去。

## 坑与约定

- **软删**：`user.account.remove` 置 `status='DELETED'` 保留记录、排除出默认 list；`user.account.restore` 复活。
  永久删不可逆：先 `user.account.check` 再 `user.account.destroy`。`DELETED` 账号无法登录，
  **且已发出的 session 当场失效**（删时吊销 + Router 每请求校 status 双保险）。
- **时间**：`createdAt/updatedAt/last/deletedAt` 都是 **ISO-8601 字符串**（例外：`user.category.*` / item 以及 `user.key.generate` 的 `createdAt` 是毫秒时间戳数字）。
- **长驻会话与 Bot 分类**：内部长驻节点账号可由管理员通过 `user.account.update { uid, slidingSession: true, maxSessionAgeSec? }` 开启节流滑动续期（不提权）；无密码 `system.*` 机器人区分 `botClass: "internal"`（系统内聚服务）与 `"integrator"`（外部最小权限接入专席，Router 注入 `principalType: "integrator"` 防止越权冒充内部服务）。
- **登录 handle 存在 `name` 字段，没有 `username`**——profile 里找不到 `username`（旧自省曾骗人）。
  `name` 大小写与首尾空格不敏感（register / login.request / login.verify 同一套归一化）。
- **同一个号可以并发登录**：每次 `user.login.request` 发一个独立的 challenge（120 秒），各验各的。
  challenge **一次性、首次 verify 即烧掉**（答错也烧）——`INVALID_CHALLENGE`（`-32603`）就重新 request，
  别拿同一个 challenge 重试。v1.2.16 之前按名字只存一份，同号并发登录必有一个报这个错。
- **敏感字段** `salt`/`hash` 永不下发（profile / list 已剥离）；`user.hash` 服务端不透明，只做哈希比对。
- **签名审批**（approval 消费者）：`user.key.generate { password }` 先建密钥，再 `user.key.sign { digest, password }`
  自签——**严格 self-only**（admin 也不能替签），私钥用密码派生加密、密码从不落库；`sign` 有每 uid 限流。
- **限流**统一错误码 `-32029`，退避重跑。批量操作串行或小并发。
- 外键命名 `{targetService}Id`。`meta` / `categories` 走**浅合并**（`user.account.update`），不是整体替换。
- 本服务满足不了你的任务时，把缺口提到 `system.report`（用法见 Router guide §6），不要静默绕野路子。
