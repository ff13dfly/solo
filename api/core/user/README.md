# User 用户认证服务

服务名：`user` | 端口：`8710`

---

## 服务定位

Solo 系统的账号与身份管理中枢。负责用户注册/登录（SHA-256 挑战-响应）、Session 维护、权限存储与更新。不处理业务逻辑，只管"人"。

---

## 登录协议

采用 **SHA-256 挑战-响应**（对称哈希，**不是** Ed25519/公钥签名），两步完成：
1. `user.login.request({ name })`：服务端签发一次性挑战 `challenge`（存 `challenge:{normalizedName}:{challenge}`，120s TTL，支持同账号并发登录），回带注册时的 `salt` 与 `iterations`。
2. `user.login.verify({ name, challenge, response, deviceId? })`：首次尝试即单次销毁该 `challenge`；客户端算 `response = SHA256(challenge + hash)`（`hash = SHA256(password + salt)`，即注册时存入服务端的 `user.hash`）；服务端比对 `SHA256(challenge + user.hash)`，相等则签发 Session Token（并回带 `uid`、`permit`、`categories`）。

> - `user.hash` 在服务端**不透明**：注册时客户端算好原样存，服务端只做哈希比对、不重新派生密码。
> - **Ed25519 在本系统仅用于 Router→微服务的传输层签名**（`X-Router-Token`），与人登录无关。
> - 管理员是**另一套**：`admin.login.*` + PBKDF2，打 administrator 服务，勿混。
> - 参考客户端：`client/mobile/src/lib/api.ts`。

---

## 核心功能

### 账号与会话管理
- 注册（`user.register`）、密码重置（`user.password.reset`）、自助登出（`user.session.logout`）、软删除/恢复（`user.account.remove`/`restore`）、永久销毁（`user.account.destroy`）
- `user.account.update`：更新用户资料、分类绑定及管理员受控的 `slidingSession` / `maxSessionAgeSec` 策略
- `user.session.status` / `user.principal.resolve`：脱敏的在线会话状态与三类主体（human / bot / passport）批量解析

### 权限、角色与多主体管理
- `user.permit.{get,update,batch}`：按用户读取/更新权限（含 `allow_all`、`services`、`constraints`）
- `user.role.{set,list,get,assign}`：RBAC 角色模板定义与物化
- `user.bot.*` / `user.token.{refresh,revoke}`：无密码服务/集成商 Bot（`botClass: internal | integrator`）与全主体会话吊销
- `user.passport.*`：外部主体身份线（设备 TOFU / OTP 自助签发 / 锚点升级，强制 `$owner` 行隔离）
- `user.key.*`：每用户密码派生加密的 Ed25519 审批签名密钥对
- 权限结构见 `CLAUDE.md` 与 `docs/protocol/zh/authority.md`

### 分类管理
- `user.category.*`：用户维度的分类（默认种子 `POWER` 区分 `normal` / `operator` 门户层级）

---

## 存储说明

- 用户主体：`user:{uid}` JSON String + `user:ids` Set + `user:name:{normalizedName}` → `uid`
- Bot / 角色 / 护照 / 签名密钥：`user:bot:{uid}`、`USER:ROLE:{role}`、`USER:PASSPORT:{anchor}`、`USER:SIGNKEY:{uid}`（详见 [`data.md`](./data.md)）
- Session：`session:{token}` JSON String + `USER:SESSIONS:{uid}` Set（活跃会话反向索引，用于吊销）
- 登录挑战：`challenge:{normalizedName}:{challenge}` 短 TTL（120s，首次 `verify` 即单次销毁）
