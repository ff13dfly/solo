---
description: Mandatory pre-change & pre-release adversarial security and code audit rule for SOLO (v1.3.7+ stable stage).
---

# 代码与安全性强制审计规则 (Mandatory Adversarial Code & Security Audit Rule)

## 1. 核心定位（稳定期刚性门禁）
SOLO 底座已进入多生产系统（`finance`、`catalog`、`steward`、`procurement` 等）稳定承载阶段。为杜绝任何增量改动或补丁引入信任边界退化、状态机竞态或隐蔽旁路，自 `v1.3.7` 起，审计机制由早期的「特定目录触发 / 定期抽检」正式升级为**每次代码改动与每次发版（含 patch 版 `v1.x.y`）的强制前置门禁**。

## 2. 强制触发条件（Every Code Change & Every Release）
1. **每次代码改动必审**：
   - 凡修改 `api/router/`、`api/library/`、`api/core/*`、`api/apps/*`、`deploy/scaffold/*`、`portal/*` 或 `client/*` 的运行时、脚手架或协议逻辑，在收尾提交或合并发版前**必须执行针对性对抗性代码与安全深审**（禁止跳过，无论改动大小或版本号是否为 patch）。
2. **每次发版（打 `vX.Y.Z` tag）前必过审计闭环**：
   - 任何版本在更新 `package.json` 与打 git tag 之前，必须确认上一发布点（`git describe --tags --abbrev=0`）至当前 `HEAD` 之间的全部变更已完成对抗性审计，所有确认的 `P0` / `P1` / `P2` 问题均已按「先写单测跑红 → 最小修复 → 跑绿回归」闭环清零。

## 3. 结构化对抗性深审标准（Cloudflare `security-audit` + SOLO `run-2` 六大判据）
每次审计采用**分域只读 `research` 子代理并行狩猎 + 主会话逐条对照源码核实**，逐项核查以下六大结构性判据：
1. **既往修复逐条复核矩阵（`CLOSED` / `PARTIAL` / `BYPASS_FOUND`）**：核验改动是否破坏或绕过了历史安全防线（Ed25519 Z-Handshake、`$owner` 行级隔离、Inverted Gate、SSRF 双栈与重定向重验、预签名与 CSP/nosniff、乐观并发锁 `expectedTransitionId`、密钥日志脱敏）。
2. **同效异路横向对表（Same-Effect Cross-Path）**：将访问同一受保护资源或产生相同副作用的所有入口（如立即执行 vs 延迟 `flush` 执行、直接 RPC vs `_tasks` 异步派发 vs 跨箱 `peerRelay`、管理员路径 vs 服务 Bot 委派路径）拉表比对鉴权、`$owner` 隔离、参数清洗与幂等保护。
3. **黑名单闸口绕过（Blacklist Gate Bypass）**：排查「黑名单剔除敏感字段」或「仅部分字段变更才触发重审/校验」的逻辑，强制收敛为严格白名单与正则锚定。
4. **登出 / 切号 / 取消 / 挂起时的全量状态销毁对表（Session, Token & Pending Action Teardown）**：核查会话注销、实例取消/挂起、派单失败回滚时，关联的一次性令牌（如 `CBTOKEN`）、待执行队列（如 `FULFILLMENT:DELAYED`）、缓存与会话凭证是否对称清理、零孤儿残留。
5. **服务端归属锁与客户端/跨箱生命周期对偶性（Ownership Lock & Lifecycle Symmetry）**：核查跨箱委托、幂等键、回调令牌 TTL 起算时刻与重试/恢复生命周期是否对称，防止合法续跑死锁或重放串单。
6. **高频轮询、复杂度爆炸与宿主副作用对表（Polling Storm, Algorithmic DoS & Side-Effect Audit）**：核查后台 `setInterval`（如 `scheduler`、`delayTimer`、`reaper`）是否存在重入叠加、停机恢复后的连环补发风暴（Catch-up Storm）、未设上限的全量扫描或极端输入导致的死循环阻塞。

## 4. 门禁与沉淀闭环
1. 审计结果按 `🔴 P0` / `🟠 P1` / `🟡 P2` 分级核实（剔除无真实边界影响的伪阳性），发版级审计报告归档至 `docs/security/`（或问题单归档至 `docs/feedback/done/`）。
2. 修复任何确认缺陷必须严格执行 **Red → Green** 单测闭环，并在发版前全绿通过：
   - `bash deploy/precheck.sh`（及变更服务的 `node api/autocheck/checker.js <service_path> --static`）
   - `node deploy/check-doc-drift.js` 与 `node deploy/check-error-codes.js`
   - `bash deploy/check-upgrade-path.sh`
