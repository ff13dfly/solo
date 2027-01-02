# storage 服务任务配方

> 由 fleet-standard `guide` 方法下发（经 Router：`system.guide { service: "storage" }`）。
> 与服务代码同目录、同 commit 更新。方法签名与参数约束以 `methods` 自省为准，
> 本文只讲自省说不出的**任务流程与语义**。

## 这是什么

CAS（内容寻址）文件存储：文件按 SHA-256 去重，同一内容永远得到同一个 asset。
上传返回 `assetId`，其他服务的实体用 `assetIds` 数组（或 `{storage}Id` 外键）挂引用。

## 配方一：上传文件（外部代理灌图的标准路径）

1. `storage.asset.upload { file, filename?, mimeType?, visibility?, ttlSec?, delegateDelete?, onBehalfOf? }`
   - `file`：**base64 字符串**，上限 `maxLength: 5242880`（≈5MB base64，原文件 ~3.7MB）。
     超限请改走下方**配方一之三（`presign → PUT → commit` 直传，上限 128MB）**，别硬塞 JSON-RPC。
   - `visibility`：`public | internal | private`，不传默认 `internal`。
     要给前端 `<img>` 无签名直引的传 `public`。**语义边界见下方"visibility 与 STORAGE_ACCESS 保护的是什么"。**
   - `ttlSec`：可选临时资产存活秒数（到期由内置或手动 `storage.asset.reap` 自动清理元数据与无引用底层字节）；`delegateDelete` 可指定允许代删的主体 UID；`onBehalfOf` 仅供 admin / `system.*` bot 代真实用户落属主。
   - 需要已认证会话（记录 owner），匿名上传已关闭。
2. 返回 `{ id, sha256, size, url, ... }` — `id` 即 assetId，拿去挂业务实体。

**幂等性与去重边界（重要）**：底层字节天然按 `sha256` CAS 去重；当**同一 `owner` + 同一 `visibility` + 未设 `ttlSec`** 重复上传同一内容时，直接复用并返回**同一个 `assetId`**（批量灌数据中断后可直接重跑）；若跨用户、不同 `visibility` 或带 `ttlSec`，则共享底层字节但分配独立 `assetId` 元数据记录（引用计数保护删除）。

## 配方一之三：大文件直传（3.7MB ~ 128MB）—— `presign → HTTP PUT → commit`

当文件超过 JSON-RPC Base64 上限（~3.7MB）、但仍由本系统 `storage` 托管字节（默认上限 `STORAGE_MAX_DIRECT_BYTES=134217728` = 128MB）时，走三步直传：

1. 客户端本地计算原文件字节的 64 位 hex `sha256` 与精确 `size`，调 `storage.asset.presign { sha256, size, filename?, mimeType?, visibility?, ttlSec?, delegateDelete?, onBehalfOf? }`。
   - 若服务端 CAS 已存在同内容字节，返回 `alreadyExists: true, uploadUrl: null, ticket`——**跳过第 2 步**直接调 `commit` 秒传！
2. 若 `alreadyExists: false`，直接对返回的 `uploadUrl` 发起标准 `HTTP PUT`（请求头 `Content-Type` 必须与返回的 `contentType` 完全一致，原样发送二进制字节流，不经过 Router）。
3. 调 `storage.asset.commit { ticket }`：服务端核对底层对象真实字节长度与 `sha256` 一致后落库，返回与 `upload` 相同结构的 `{ id, sha256, size, url, ... }`。

## 配方一之二：超大或自托管文件 —— 外部 URL 占位资产（`storage.asset.external`）

若文件本身已托管在你的独立文件服务 / 外部 CDN（无需把字节搬进 storage）：

1. 你的服务自己保存文件并对外提供一个 http(s) URL（分片、断点续传、CDN 都由你决定 ——
   框架刻意不做这套，因为各家需求形态差太远）。
2. `storage.asset.external { url, filename, mimeType, size, visibility }`
   → 返回 `{ id, kind:'external', externalUrl, url, ... }`，`id` 同样是 assetId，
   业务实体照旧用 `assetIds` 挂引用，**下游取数的写法完全不变**。
3. `storage.asset.get/resolve/multi` 对它照常工作，`url` 就是你给的那个地址。

**storage 对这类资产不再保证什么（先看清楚再用）**：

| 事项 | 普通 upload | external 占位 |
|---|---|---|
| 字节存在 storage | ✅ | ❌ 你自己存 |
| **请求时返回数据** | ✅ 对象存储直接给字节 | ❌ **只给指针** —— storage 不代理转发，客户端拿到 URL 后自己去你的服务取 |
| sha256 内容去重 | ✅ 同文件复用同一资产 | ❌ 无 sha256，两次登记 = 两个资产 |
| `size` 可信 | ✅ 实测字节数 | ❌ 你申报的，`sizeVerified:false`，**别拿它计费或做配额** |
| 缩略图 / 图片处理 | ✅ | ❌ 无字节可派生 |
| **字节面访问控制** | storage + `STORAGE_ACCESS` 两层 | ❌ **完全由你负责** —— `visibility` 只挡「谁能拿到这个指针」，URL 一旦发出去，storage 不在字节路径上，管不了 |
| 删除 | 引用计数到 0 才清字节 | 只删记录；**你那份文件要自己删** |

⚠️ **悬空指针**：你把自己那份文件删了，storage 里的记录还在、`resolve` 照样返回那个死链。
storage 无法感知，两边同步是你的责任（删文件时一并 `storage.asset.delete`）。

## 配方二：建"带图实体"的正确顺序

```
先 upload 拿 assetId → 再 create 业务实体挂 assetIds
```

反过来（先 create 占位再补图）会留下无图窗口期，且失败重跑时难以幂等。
业务实体自身的幂等键（如 sku）由业务服务负责，见该服务的 guide。

## 读取与解析

- `storage.asset.resolve { id, size? }` → `{ url }`：assetId 换公开访问 URL
  （可选缩略图尺寸）。渲染用它，别自己拼路径。
- `storage.asset.multi { ids }` → 批量 resolve（需认证）。
- `storage.asset.get { id }` → 原始元数据（无 url 装饰；legacy 记录可能只有
  `id` + `sha256`，其余字段别当必有）。

## visibility 与 STORAGE_ACCESS 保护的是什么（重要，别误读）

1. **RPC 授权面（谁能换到 URL）**：由资产的 `visibility` 决定——`public` 任何会话可读（匿名也可走 `GET /file/:id` 302 跳转）；`internal` 需已登录会话；`private` 仅 `owner`、admin 或内部非 `$owner` `system.*` 服务 bot 可读。
2. **字节下载面（拿到的 URL 长什么样）**：由 `visibility` 与部署级 `STORAGE_ACCESS` **共同决定**：
   - **`visibility` 为 `internal` 或 `private` 的资产**：无论 `STORAGE_ACCESS` 设什么，`resolve`/`list`/`multi` **一律签发限时 HMAC 预签名 URL**（默认 30 分钟过期），且内置 `local-oss` 对非 `public` 对象强制验签（无签名直连返 `403`；兼容路由 `/file/:id` 对非 `public` 资产同样要求 `token`+`expires` HMAC 签名）。
   - **`visibility` 为 `public` 的资产**：当 `STORAGE_ACCESS=public`（默认）时返回稳定无签名 URL（供前端 `<img>` / CDN 缓存直接加载）；当部署侧设 `STORAGE_ACCESS=private` 时，连 `public` 资产也一律强制收紧为限时签名 URL。
   - ⚠️ **能力 URL（Capability URL）边界**：限时签名 URL 在有效期内遵循"持有即授权"（同 S3 Presigned URL）——不要把含签名的临时下载链接贴进公开日志或长期落库（业务库永远只存 `assetId`，渲染时现调 `resolve`/`multi`）。

## 分页

- **`storage.asset.list`（无界集合）**：按上传时间倒序分页，优先传 `{ limit, offset, keyword? }`（默认 `limit: 20`，亦兼容旧 `page`/`pageSize`），返回 `{ items, total }`；服务端按当前调用者的可见性索引（`public` + 登录态 `internal` + 本人 `BY_OWNER`）做有界集合窗口查询，`keyword` 匹配 `id` / `originalName` / `sha256`。

## 对外 URL 指到哪（跨机部署必读）

**URL 不存库**：资产行里只有 `{key, sha256, …}`，URL 是 resolve 时按当前配置现拼的。
所以改下面任何一个基址配置，**历史资产全部立刻生效、零迁移**。

local provider 有两个"origin"，服务的自用与对外是分开的：

- `LOCAL_OSS_ENDPOINT` = **我自己**怎么访问对象存储（loopback 是对的；设它还会关掉进程内挂载）；
- `LOCAL_OSS_OUTWARD_ORIGIN` = **我告诉别人**怎么访问（反代的公网 scheme+host+挂载段）。
  设了它，交出去的 URL（private 签名 URL、public 的 `publicBase` 默认值）全部换到这个 host；
  自用访问不受影响。签名串里没有 host，换 host 不破坏验签。
- `LOCAL_OSS_PUBLIC_BASE` = 仅 `public` 模式的无签名 URL 整段基址（**含 bucket 段**）；
  `private` 模式完全不读它——只设它不设 outward，启动日志会告警。

**症状对照**：浏览器整列破图、失败地址是 `http://127.0.0.1:…/_oss/…` ——不是上传失败、
不是反代坏了，是没设 `LOCAL_OSS_OUTWARD_ORIGIN`。
出处：`docs/feedback/done/local-oss-outward-base-only-covers-public-access.md`。

## 坑与约定

- `createdAt` 是 ISO-8601 **字符串**，不是时间戳数字。
- `owner` 可能为 `null`（无主/历史资产），判断属主先判空。
- 删除是真删（metadata + 磁盘文件），没有软删回收站——删前确认。
- 批量操作串行或小并发，Router 有全局限流（错误码 -32029，退避重跑）。
