# `local-oss` 实时缩略图（`x-oss-process`）缓存头、服务端缓存与 PNG 透明通道优化建议

- **来源项目**：`catalog`（`catalog.w3os.net` / `studio.w3os.net`）
- **提交日期**：2026-12-17
- **当前版本**：SOLO `v1.4.1`（`api/publish/solo.v1.4.1.js` `local-oss` 模块）
- **状态**：已修复（待随下一版本打包发布）

---

## 1. 背景与实测数据

`catalog` 资产中心全面切换至 2K 母版（`2048×2048` / `1752×2336`，单张 JPEG `500KB～1.1MB`，PNG `670KB～1.6MB`）后，货品详情页与 Studio v2 历史图网格单屏并发展示 20～50 张图，公网直拉原图明显卡顿。

在接入 SOLO `local-oss` 原生 `?x-oss-process=image/resize,w_400,m_lfit,q_80` 后，在 `catalog-mini`（Apple Silicon）实测单张缩放效果极佳：

| 样本类型 | 原图体积 | `w_400,m_lfit,q_78` 后体积 | 压缩比 | 服务端 `sharp` 耗时 |
| :--- | ---: | ---: | ---: | ---: |
| 2K JPEG (`2048×2048`) | `757,123 B` | `20,697 B` | **36.6×** | ~27 ms |
| 2K PNG (`2048×2048`) | `1,610,468 B` | `37,586 B` | **42.8×** | ~42 ms |

但在核对 `local-oss` 源码（`solo.v1.4.1.js` 第 `159523–159712` 行）时，发现以下 3 处结构性短板，影响生产二次加载性能与 PNG 覆盖率。

---

## 2. 问题拆解

### 问题 A：`GET` 响应缺少 `Cache-Control` / `ETag` 与 `304` 协商缓存
当前 `local-oss` `GET` 路径（`159685–159712` 行）仅设置了 `Content-Type` 与 `X-Content-Type-Options: nosniff`，未设置 `Cache-Control`、`ETag` 或 `Last-Modified`，也未处理 `If-None-Match`：
- 浏览器每次刷新页面或切回列表，都会对已访问过的同 URL 重新回源请求并重新触发 `sharp` 解码缩放；
- `storage` 落盘路径天然采用 SHA-256 CAS（`<2>/<2>/<2>/<sha256>.<ext>`），内容完全不可变，是最适合强缓存的静态资源。

### 问题 B：服务端每次请求重复读盘 + `sharp` 实时重算，无缩略图缓存
当多人或同页多组件同时请求同一张 2K 图的相同 `x-oss-process` 规格时，服务端每次都 `fs.readFileSync(abs)` 读出几 MB 原图并调用 `sharp` 重算一次，缺少按 `(key, processVal)` 维度的轻量磁盘/内存缓存（以及同 key 并发去重 single-flight）。

### 问题 C：`applyProcess` 硬编码 `.jpeg({ quality })`，不支持透明 PNG（变黑底）
当前 `applyProcess`（`159523–159540` 行）：
```js
return sharp(buf)
  .resize({ width, height, fit: fitMap[mode] || "inside", withoutEnlargement: mode === "lfit" })
  .jpeg({ quality })
  .toBuffer();
```
- 对带 Alpha 透明通道的 `.png`（如 Vision 抠图）直接转 JPEG 且未做 `.flatten` 或保留透明格式，透明区域会变成纯黑底；
- 这迫使业务前端在 `resolveProductThumb` 里只能一刀切跳过所有 `.png`，导致大量 1.5MB+ 的 2K 白底/实物 `.png` 无法使用缩略图加速。

---

## 3. 优化建议

1. **补齐 HTTP 缓存头与 `304`（高优先、零侵入）**：
   - 在 `GET` 响应中输出 `ETag`（当带 `processVal` 时可拼接短哈希，如 `"<md5>-<procHash>"`）及 `Last-Modified`，并支持 `If-None-Match` 返回 `304 Not Modified`；
   - 对公开可读对象（`visibility === 'public'` 或无 `Signature=` 的只读 CAS 资产）默认返回 `Cache-Control: public, max-age=31536000, immutable`（或由 `createLocalOssServer` 选项控制，默认开启，私有签名 URL 保持 `private, max-age=3600`）。
2. **增加轻量服务端缩略图缓存（中优先）**：
   - 对 `x-oss-process` 产物支持按 `(etag, processVal)` 落盘到 `<root>/.cache/thumb/`（带上限或按 mtime LRU 清理）或小容量内存 LRU + single-flight，消除多用户并发重复 `sharp` 运算；
   - `DELETE` 删除原对象时一并清理对应缓存。
3. **透明通道友好与 `format` 参数支持（中优先）**：
   - `applyProcess` 解析阿里云 OSS 兼容的 `/format,webp`、`/format,png`、`/format,jpg`（以及 `/quality,q_<N>` 链式写法）；
   - 未显式指定 `format` 时，若原图是 `image/png` 且检测到 `metadata.hasAlpha`，默认输出 `webp({ quality })`（体积小且保留透明通道，响应 `Content-Type: image/webp`）或 `png`，不再强制转 JPEG 导致黑底。

---

## 4. 预期收益

- 浏览器二次访问/刷新 0ms 本地强缓存命中，0 回源、0 `sharp` CPU 消耗；
- 多人并发刷货品库/历史画廊时 `catalog-mini` 磁盘 I/O 与 CPU 峰值显著下降；
- 业务侧可放开 `.png` 缩略图压缩，消除 1.6MB 2K PNG 在网格中的长尾卡顿。


---

## 处理结论（2026-12-17）

经对照源码 `api/apps/storage/oss/local-oss-server.js`、`api/apps/storage/config.js`、`api/apps/storage/index.js`、`deploy/local-oss.js` 逐项核实，三项问题均**100% 属实**，已全部落地修复并通过 `run-2` 对抗性安全深审（先红后绿回归）：

1. **HTTP 缓存头与 `304` 协商缓存（问题 A）**：
   - `GET` 与 `HEAD` 统一输出 `ETag`（带 `x-oss-process` 时拼接规范化参数短哈希 `"<md5>-<procHash>"`；无 `.meta` 旧文件降级为弱 ETag `W/"<size>-<mtime>"`）、`Last-Modified`、`Content-Length` 与 `Cache-Control`；
   - 无签名公开对象默认返回 `Cache-Control: public, max-age=31536000, immutable`（可通过 `LOCAL_OSS_PUBLIC_CACHE_CONTROL` 自定义或设为 `false` 关闭）；签名 URL / 非公开对象始终返回 `private, max-age=<min(3600, 剩余签名TTL)>`；
   - 在完成鉴权与 `visibility` 校验后处理 `If-None-Match`（RFC 9110 弱比较，命中直接返回 `304`，零原图读盘与 `sharp` 开销；非处理请求亦支持 `If-Modified-Since`）；处理失败降级回原图时强制输出 `Cache-Control: no-store`，防止异常响应被长缓存污染。
2. **服务端缩略图磁盘缓存 + Single-Flight + 有界 LRU（问题 B）**：
   - `x-oss-process` 产物按 `<root>/.cache/thumb/<keyHash>/<variantHash>.bin`（纯 hex 路径 + `STC1:<ext>\n` 自校验头 + 原子写）缓存落盘，同 key/规格并发请求走 `inflightThumbs` single-flight 去重，`sharp` 运算受并发信号量（默认 4）与 `limitInputPixels`（默认 64MP）限流保护；
   - 支持有界磁盘容量与条目上限 LRU 淘汰（默认 `256MB` / `4000` 条，支持 `LOCAL_OSS_THUMB_CACHE`、`LOCAL_OSS_THUMB_CACHE_MAX_MB`、`LOCAL_OSS_THUMB_CACHE_MAX_ENTRIES`、`LOCAL_OSS_MAX_IMAGE_DIM`）；
   - `PUT` 覆盖、`DELETE` 单删与 `POST ?delete` 批量删均同步清理对应缩略图缓存并递增 `mutationSeq` 防并发回写复活。
3. **透明通道友好与链式参数支持（问题 C）**：
   - `parseProcessSpec` 升级支持阿里云 OSS 链式语法：`/resize,w_<N>,h_<N>,m_<mode>,q_<Q>,limit_<0|1>`、`/quality,q_<Q>`、`/format,<webp|png|jpg|jpeg>`、`/auto-orient,<0|1>`，并规范化 canonical 键提升缓存命中率；
   - 未显式指定 `format` 且 `metadata.hasAlpha === true` 时默认输出 `webp({ quality })`（`Content-Type: image/webp`，保留透明通道不黑底）；不透明图片默认仍输出 `image/jpeg`；显式指定 `/format,jpg` 且含透明通道时自动白底 `.flatten()`；显式 `/format,png` 保留无损透明 PNG。
4. **`run-2` 对抗性安全深审一并收敛**：
   - **P0-1**：`safeResolve` 与 `listObjects` 对 `.meta` / `.cache` 采用大小写不敏感与尾随点/空格归一化拦截，堵死 macOS APFS / Windows NTFS 下 `.META` / `.CACHE` 侧车目录读取绕过；
   - **P1-1**：`applyProcess` 拒收 SVG/XML 魔数并仅放行光栅格式白名单（`jpeg`/`png`/`webp`/`gif`/`avif`/`heif`/`tiff`），防止伪装 `image/png` 或 `application/octet-stream` 的 SVG 经 `librsvg` 光栅化；
   - **P1-5**：非 Bearer 预签名 `PUT` 忽略未签名的 `X-Oss-Meta-Visibility` 头并默认落盘 `visibility: 'private'`（待 `storage.asset.commit` 提权），且 `.meta` 先于对象字节原子落盘；
   - **P1-6 / P1-7 / P2**：统一 `LOCAL_OSS_PUBLIC_READ` 布尔解析、拦截双斜杠 URL、错误处理器隐藏内部路径、`FIT_MAP`/`FORMAT_MIME` 防原型属性查找（`m_constructor`）、`HEAD` 与 `GET` 语义对齐。

### 回归验证
- 新增纯内存契约与安全套件 `api/apps/storage/tests/local-oss-cache-alpha.test.js`（13 项，已加入 `api/jest.ci.config.js`）；`storage` 全部 8 套 100 项测试全部通过；
- `bash deploy/precheck.sh`、`node deploy/check-doc-drift.js`、`node deploy/check-error-codes.js` 全绿。
