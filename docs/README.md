# SOLO 文档地图

> SOLO 是**纯框架**(无业务层)。判断某能力"算不算缺失",只看 [`CLAUDE.md §2 真实服务清单`](../CLAUDE.md)（14 服务）+ 代码——docs 里大量出现的 commodity / sale / crm / erp / supply 等是举例/愿景,**代码里不存在**。
>
> ⚠️ **区分"已实现"与"设想"**:`reference/overview.md` 与部分 `protocol/` 文档带产品愿景色彩。冲突时以 CLAUDE.md + 代码为准。

## 目录结构

| 目录 | 是什么 | 何时看 |
|------|--------|--------|
| **[`planning/`](./planning/)** | 活的状态台账(随开发滚动) | 想知道"走到哪、还欠啥" |
| **[`protocol/zh/`](./protocol/zh/)** | 正式协议规范(中文) | 实现 / 对接某子系统前 |
| **[`runbook/`](./runbook/)** | 操作手册 | 要把某流程跑起来 |
| **[`reference/`](./reference/)** | 系统总览 / 技术说明(相对静态,愿景重) | 第一次了解全局 |
| `private.md` | 个人笔记(非项目文档) | — |

### planning/ —— 状态台账（随开发滚动）

- [`VERSION.md`](./planning/VERSION.md) —— v1.1 封板验收边界(历史冻结规格)
- [`VERSION.v2.md`](./planning/VERSION.v2.md) —— v2 范围归集（跨网格联邦 Bridge + 部署模块化瘦身）
- [`BACKLOG.md`](./planning/BACKLOG.md) —— 框架级滚动待办(唯一集中入口)
- [`production-driven-roadmap.md`](./planning/production-driven-roadmap.md) —— `v1.4.10` 基线后的多栈生产演进路线图
- [`coherence-debt.md`](./planning/coherence-debt.md) / [`gateway-gaps.md`](./planning/gateway-gaps.md) / [`return-contract-debt.md`](./planning/return-contract-debt.md) / [`toFix.md`](./planning/toFix.md) —— 专项走查与待修 drill-down 台账
- [`security.md`](./planning/security.md) —— 安全待修 + 已修台账（威胁模型基线见根目录 [`THREAT-MODEL.md`](../THREAT-MODEL.md)）
- [`CHANGELOG.md`](./planning/CHANGELOG.md) —— 各发布版本变更(消费者升级前读;每个 tag 一条)

> 编排实现差距另见代码旁的 [`api/core/orchestrator/AUDIT.md`](../api/core/orchestrator/AUDIT.md)(就近维护,不集中到此)。

### protocol/zh/ —— 协议规范

索引见 [`protocol/zh/index.md`](./protocol/zh/index.md)。实现状态以代码为准,大致分两层:

- **支撑当前 14 服务 / 治理与跨栈履约线**(实现度高):context · event · fulfillment · governance · workflow · approval · passport · security · config · category · extraction · authority(结论:不建独立服务)
- **客户端局部实现 / 下游约定草案**(未在框架后端内置):memory(纯移动端客户端) · display(部分实现) · process · report · qr · vision · ai-test(详见 `protocol/zh/index.md` `🟡` 标记)

### runbook/ —— 操作手册

- [`bot-bootstrap.md`](./runbook/bot-bootstrap.md) —— 系统 bot 账号初始化（`node deploy/seed-bots.js`）
- [`nexus-agent-bootstrap.md`](./runbook/nexus-agent-bootstrap.md) —— 注册 AI Sentinel
- [`browser-extension-ai-extraction.md`](./runbook/browser-extension-ai-extraction.md) —— 浏览器插件 + Fulfillment + AI DOM 提取配方
- [`test-handoff.md`](./runbook/test-handoff.md) —— 跨机器测试协作单
- [`upgrade-patch.md`](./runbook/upgrade-patch.md) —— 消费项目同 minor 补丁升级（`upgrade.sh` 一条命令）
- [`upgrade-v1.0-to-v1.1.md`](./runbook/upgrade-v1.0-to-v1.1.md) —— 消费项目从 SOLO v1.0 升 v1.1(seed-registry / redis-stack / 破坏点)
- [`release-and-branching.md`](./runbook/release-and-branching.md) —— 发版 / 分支 / cherry-pick / 兼容纪律(有消费者后怎么不混乱)

### reference/ —— 总览与环境变量目录

- [`env-catalog.md`](./reference/env-catalog.md) —— 全框架生产环境变量权威目录（CI `check-doc-drift.js` 双向守门）
- [`overview.md`](./reference/overview.md) —— 系统总览(⚠️ 含早期架构背景)
- [`tech-spec.md`](./reference/tech-spec.md) —— 技术说明
