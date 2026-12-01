# {{PROJECT_NAME}} — Clients

`client/` 存放面向**终端用户**的外部应用，与 `portal/`（内部运营工具）相对。

---

## 目录结构

```
client/
├── publish/               预构建 bundle（mobile 由 run.sh 自动 serve）
│   └── mobile.v{{SOLO_VERSION}}.tar.gz
├── mobile/                移动端 / PWA 源码（Solo 源码树中开发）
├── extension-kit/         ⚙️ [Solo] 浏览器插件 kit + sample —— upgrade.sh 整目录覆盖，别改
├── extension/             🧩 [Project] 你自己的浏览器扩展（manifest / popup / 站点 adapter）
├── shared/                🧱 [Project · 可选] 多 Web 端共用的零业务耦合底座（rpcClient / UI 原子组件）
├── <web-app>/             🌐 [Project · 可选] 项目自建的 Web 工作台或门户（如 web/、workbench/、pulse/）
├── plugin/                🖥 桌面客户端的视图插件 —— 与浏览器扩展**无关**
└── README.md
```

> **`extension-kit/` 与 `extension/` 的分工，等同于 `api/library/`+`api/sample/` 与 `api/apps/`。**
> 传输、重试、持久化队列、图片规格化、会话——这些每家都一样的东西在 `extension-kit/`，随升级到达；
> manifest、DOM 选择器、字段映射这些站点知识在 `extension/`，永不被覆盖。
> 起步：把 `client/extension-kit/sample/` 的文件抄进 `client/extension/`，再跑
> `bash client/extension-kit/sync.sh client/extension/`（kit 必须复制进扩展根内部——
> Chrome 扩展的根是封闭的树，越界 import 会让 service worker **起得来但完全不工作且不报错**）。
> 之后 `upgrade.sh` 只刷新 `client/extension/kit/`，你的其余文件永不被动。
> 改错边界的代价见 `client/extension-kit/README.md` §2。

> 🔴 **`plugin/` 不是浏览器扩展。** 它是**桌面客户端**（Tauri）按需 `import()` 的 React 视图插件，
> manifest 形如 `{id, name, icon, entry: "View.tsx"}`，与 MV3 的 `manifest_version: 3` 是两套东西。
> 早期文档没写清楚，已有派生项目把 MV3 扩展放进了 `plugin/`——那是**将错就错**，新项目请用 `extension/`。

> **desktop 不在脚手架范围内。** 桌面端应用独立开发、独立发布，不通过 `run.sh` 管理。

---

## mobile — 移动端 / PWA

`client/mobile` 以**预构建 bundle** 分发，`run.sh` 启动时自动解压并 serve。

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `CLIENT_MOBILE_PORT` | 3010 | serve 端口，在 `.env` 中配置 |

### Bundle 管理

`init.sh` 默认从 Solo **当下源码**构建并下发当前版本 bundle（版本钉 `.solo-version`），无需手动准备：

- `FRONTEND_BUILD=auto`（默认）当前版本 tarball 缺失就自动构建
- `FRONTEND_BUILD=force` 强制重新构建
- `FRONTEND_BUILD=skip` 不构建，只发已存在的当前版本 tarball

后续手动升级：

```bash
# 在 Solo 源码仓重新构建（自动清掉同名旧版本 tarball）——本项目不带这个脚本
cd <solo 仓> && bash deploy/build-frontend.sh

# 复制到本项目 + 对齐 .solo-version，重启
cp client/publish/mobile.v{version}.tar.gz /path/to/{{PROJECT_NAME}}/client/publish/
echo "v{version}" > /path/to/{{PROJECT_NAME}}/.solo-version
bash deploy/run.sh
```

### 独立开发

```bash
cd client/mobile
npm install
npm run dev     # 本地开发
npm run build   # 构建
```

**约定**：
- API 请求走 `window.__SOLO_ROUTER__`（由 `run.sh` 注入 `config.js`）
- `index.html` 须在主 bundle 前加载 `/config.js`：
  ```html
  <script src="/config.js"></script>
  ```

---

## plugin — 插件

插件完全独立开发，不通过 `run.sh` 管理。每个插件一个子目录，独立 `package.json`、独立发布渠道。

```
client/plugin/
└── <plugin-name>/
    ├── package.json
    └── src/
```

---

## Web 应用自建推荐方案（Recommended · 非强制）

> SOLO **不强制绑定**客户端 UI 框架（`autocheck` 仅约束后端 `api/apps/`；SSR 官网可用 Next.js/Astro，极简工具可直接用原生 ESM）。
> 若新建常规业务工作台或外部客户 Web 端，推荐优先采用下方经多个生产项目（`steward` / `catalog` / `runner` 等）收敛验证的默认组合：

### 1. 推荐默认技术栈

| 层级 | 推荐选型 | 说明 |
|------|----------|------|
| **视图与构建** | **React 19 + TypeScript 5.9 + Vite 7** | 构建脚本固定为 `tsc -b && vite build`，编译期即可拦截漏引组件、RPC 入参拼错与空值异常 |
| **样式与图标** | **Tailwind CSS v4 (`@tailwindcss/vite`)** + **`lucide-react`** | 零 PostCSS 样板配置，一行 `@import "tailwindcss";` 即用，AI 协同写码准确率高、产物体积小 |
| **RPC 传输层** | **原生 `fetch` + 零依赖 `rpcClient.ts` 工厂** | 无需引入 `axios` / `crypto-js`，150 行内即可闭环 JSON-RPC 2.0、Bearer 鉴权、`error.data` 解包与挑战登录 |
| **路由与状态** | 单职责工作台优先 **URL Query/Hash 同步**；多层级站点用 **`react-router-dom` v7**；高频轮询监控台按需加 **`@tanstack/react-query` v5** | 避免给简单专席工作台引入冗余全家桶 |
| **重型交互库** | **按子端按需安装**（图表 `echarts` 6、终端 `@xterm/xterm`、画布 `@xyflow/react`、表格 `xlsx`） | 绝不塞进公共底座，保持普通子端首屏轻量 |

### 2. 多工作台拆分与 `client/shared/` 薄共享层

当同一项目包含 **≥ 2 个 Web 子端**（按角色/场景拆分为独立小 SPA，如 `workbench/`、`monitor/`）时，推荐抽出 `client/shared/` 存放 `rpcClient.ts`、资产 URL 工具与基础 Toast/Modal（均属 `[Project]` 区，`upgrade.sh` 永不覆盖），并在子端 `vite.config.ts` 中固定去重 React 实例：

```ts
resolve: {
  alias: {
    '@shared': fileURLToPath(new URL('../shared', import.meta.url)),
    'react': fileURLToPath(new URL('./node_modules/react', import.meta.url)),
    'react-dom': fileURLToPath(new URL('./node_modules/react-dom', import.meta.url)),
  },
  dedupe: ['react', 'react-dom'],
},
server: { fs: { allow: ['..'] } }
```

### 3. 五条实战避坑约定

1. **登录摘要带纯 JS 兜底（兼容局域网明文 HTTP）**：浏览器仅在 `https://` 或 `localhost` 暴露 `window.crypto.subtle`；通过局域网 IP（`http://192.168.x.x`）或内网虚拟 IP 访问时 `crypto.subtle` 为 `undefined`。登录哈希助手应「优先调 `crypto.subtle`，缺失时自动回退纯 JS SHA-256 / PBKDF2」。
2. **统一三类主体握手且用户名小写化**：普通账号先做 `name = raw.trim().toLowerCase()` 再调 `user.login.request → user.login.verify`（附带持久化 `deviceId`）；`admin` 账号走 `admin.login.request`（PBKDF2 派生）；外部客户/供应商 C 端走 `user.passport.*`（OTP / 设备令牌，后端自动套用 `$owner` 行隔离）。
3. **会话键按 `{project}_{app}` 命名空间隔离，登出与 `-32001` 全量清场**：同域名或同端口段运行多端（或区分 `/app` 与 `/dev/app`）时，避免共用裸 `token` 键互相顶号；收到 `-32001` 或退出登录时统一清理本端关联缓存前缀。
4. **网关与静态资产地址自适应**：从 `<script src="/config.js"></script>` 读取 `window.__SOLO_ROUTER__`；若配置为 `http://localhost:8xxx/` 而当前页面由局域网 IP 打开，自动将 `localhost` 替换为 `window.location.hostname`；渲染 `storage.asset.*` 图片/附件前统一过 `resolveAssetUrl()`（同时拦截 `javascript:` / `data:` 伪协议）。
5. **非阻塞交互与后台轮询退避**：禁用原生 `window.alert / confirm / prompt`，统一用页内 Toast / Promise Modal；带定时刷新的看板或监控页须结合 `document.visibilityState`（或 `refetchIntervalInBackground: false`）在后台标签页自动暂停或降频，防止轮询风暴。

---

## 与后端通信

所有 Client 均通过 **Router** 的 JSON-RPC 2.0 接口与后端通信（严禁跨过 Router 直连微服务端口或底层存储）：

```
client → Router (/jsonrpc) → 微服务
```

认证：登录成功后由 `user`（内部账号 / Passport 外部主体）或 `administrator`（系统管理员）签发会话令牌，携带在 `Authorization: Bearer <token>` 请求头中。
