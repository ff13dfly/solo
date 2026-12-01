# Clients

该目录（`client/`）存放面向**终端用户、外部客户/供应商或宿主执行环境**的客户端资产，与 [`portal/`](../portal/README.md)（面向内部运营与系统管理员的管理台）相对。

## 1. SOLO 仓库内置目录

| 子目录 | 分发形态与所有权 | 说明 |
|--------|------------------|------|
| [`mobile/`](./mobile/README.md) | `[Solo]` 预构建分发（`client/publish/mobile.v{ver}.tar.gz`） | 移动端优先的 AI 对话 / 意图聚焦（Focus）PWA 入口 |
| [`extension-kit/`](./extension-kit/README.md) | `[Solo]` 源码整目录覆盖下发 | Chrome MV3 浏览器扩展的框架侧底座（零依赖 ESM：RPC、挑战重登、持久化队列、分片传图与样板 `sample/`） |
| [`desktop/`](./desktop/README.md) | 独立构建（不随脚手架下发） | 基于 Tauri + React 的桌面端应用实验舱 |
| `plugin/` | `[Project]` 示例插件 | 供 `client/desktop` 加载的视图插件示例（与浏览器扩展无关） |

---

## 2. 派生项目 `client/` 边界与 Web 开发推荐方案

派生项目通过 `init.sh` / `upgrade.sh` 获得的完整客户端目录约定，以及**推荐但不强制（Recommended, Non-Mandatory）**的自建 Web 应用技术栈（React 19 + TypeScript 5.9 + Vite 7 + Tailwind CSS v4 + `client/shared/` 薄共享层 + 5 条实战避坑约定），统一维护在脚手架模板中：

- 见 [`deploy/scaffold/README.client.md`](../deploy/scaffold/README.client.md)（初始化时自动渲染为下游项目的 `client/README.md`）。
