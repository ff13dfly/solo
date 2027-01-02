# SOLO · 项目向导（新 session 必读）

> **本文件是唯一"经核实"的入口地图。** 自动加载进每个 session，刻意保持简短、与代码一致。
> 内容详尽但带有产品愿景色彩的 `docs/reference/overview.md`、`api/README.md` 顶部已加 ⚠️ 标签——读它们时注意区分"已实现"与"设想"。
> **冲突时以本文件 + 代码为准。** 校对基准：2026-12-31（`v1.4.10`），由 `deploy/check-doc-drift.js`(CI)守护服务清单一致性。

---

## 1. SOLO 是什么（一句话）

**纯框架 / 基础设施层**：Node.js + Express 5 + Redis 的 AI-native 微服务底座。提供统一网关、实体工厂、权限、审计、工作流编排、AI 能力收敛。

⚠️ **没有业务层。** `docs/` 里大量出现的 commodity / sale / crm / erp / authority / supply / b2b… 是**举例和产品愿景**，**代码里不存在**，缺失它们**不是 gap**。判断"某功能算不算缺失"时，只看下面"真实服务清单"。

---

## 2. 真实服务清单（= `deploy/services.json`，CI 守护）

| 服务 | 端口 | 层 | 职责 |
|------|------|----|------|
| **router** | 8600 | 网关 | 唯一入口：鉴权、路由、Ed25519 签名转发、`_tasks` 分发、`checkAccess` 方法级权限 |
| **gateway** | 8020 | core | 外部通道适配层（**出站**：邮件/短信等） |
| **ingress** | 8070 | core | 外部 webhook **入站**适配器（API key 鉴权 + 去重，发 `EVENT:WEBHOOK:*`；与 gateway 镜像，见 `core/ingress/README.md`） |
| **mcp** | 8091 | core | MCP (Model Context Protocol) 适配器；`POST /mcp` 把 ACTIVE 的 orchestrator workflow 映射成 MCP tools（`tools/list`/`tools/call`），外部 MCP 客户端自带 bot session token，adapter 经 `relay.callAs()` 透传、不做自有鉴权（2026-07-03，workflow-first 范围，见 `docs/planning/v1-implementation-plan.md` P4） |
| **planner** | 8030 | apps | 日程 + 待办 |
| **notification** | 8040 | core | 通知投递 worker（已带退避重试 + 死信队列） |
| **fulfillment** | 8050 | apps | 声明式状态机履约引擎（JsonLogic） |
| **approval** | 8060 | apps | SAP 审批协议（request→verify→confirm→reject）；**已有消费者**：orchestrator 高风险审批门（relay `approval.gate.*`）+ collection 退款门（`approval.record.get`，需 3 个独立签名审批人） |
| **administrator** | 8680 | core | 系统后台 / 单管理员模型 |
| **user** | 8710 | core | 账号(SHA-256 挑战-响应,非 Ed25519)、Session、Permit 存储 |
| **agent** | 8730 | core | AI 大模型中枢（Gemini/Qwen/OpenAI/Bitexing/Ollama/SoloPeer），能力路由与分层计量 |
| **nexus** | 8740 | core | Sentinel（事件订阅式 AI 反应体）注册 + 事件路由（事件总线发端） |
| **storage** | 8750 | apps | CAS 文件存储（SHA-256） |
| **orchestrator** | 8820 | core | 工作流模板 CRUD + 执行；**审核链已建**：create→PENDING_REVIEW（C1 闸门，自审禁止）+ footprint 预审（H6）+ 按风险路由 approval（低风险快速单签 / 高风险多签门）。内部差距见 AUDIT.md |

> 端口 = `deploy/services.json`（**单一真源** / 运行权威；bundle 经 gen-entry 播 `global.__SOLO_PORTS__`）。各服务 `config.js` 的 `portFor(name, fallback)` 兜底默认现已由 `deploy/check-doc-drift.js`(CI) 强制 === services.json（monolith / 单服务 from-source 启动时兜底是载荷性的，故须一致）。解析序：`process.env.PORT` > `global.__SOLO_PORTS__` > config 兜底。

> ⚠️ `api/apps/` 下还有 `collection`/`market` 两个目录，结构齐全（index.js/logic/tests），但**仅供内部测试用**（如验证 approval 审批线的真实消费者场景）——不在 `deploy/services.json` 里，**不随脚手架 `init.sh`/升级流程下发**给消费项目。判断"真实服务"只看上表 14 个，别把这两个当框架的一部分。

---

## 3. 路径真相（文档常写错，以此为准）

| 东西 | ✅ 真实路径 | ❌ 文档里的错误写法 |
|------|------------|---------------------|
| 共享契约库 | `api/library/` | ~~`api/core/lib`~~ |
| 协议文档(中文) | `docs/protocol/zh/` | ~~`docs/zh/protocol`~~ |
| 新服务模板 | `api/sample/` | — |
| 本地全栈启动 | `api/monolith-entry.js` 或 `bash deploy/dev.sh`（Redis 起在 **6699**） | — |
| orchestrator 实现差距 | `api/core/orchestrator/AUDIT.md` | — |
| 自治 AI 雏形 | `api/autonomous/workflow-auditor/`（仿真/评估，未接真实流程） | — |

---

## 4. 当前开发重点（推进顺序，已与用户对齐 2026-06-11）

> 版本边界见 [`VERSION.md`](./docs/planning/VERSION.md)（v1.1 = AI 自动化平台：nexus + fulfillment + 治理线，受信外部 agent 投稿档，治理线已全部落地）；滚动待办见 [`BACKLOG.md`](./docs/planning/BACKLOG.md)（详情台账在 `docs/planning/`）；历史发版逐版本内容看 `git tag` + `git log`。
> `v1-implementation-plan.md` 主线清单（P0-P2 + P4-MCP）**全部实现**。剩余项（P3 全部、P4 多机部署硬化）已确认暂缓存档；P4 剩余四项（passport TOTP/SSE/外部 agent SDK/metrics 正式档）+ P5 六项 minor 为低优先级可选项，见缝插针，不占排期。
> **当前 = 阶段一（trunk + tags，只加不破，继续推 v1.x）**；发版/分支纪律见 [`docs/runbook/release-and-branching.md`](./docs/runbook/release-and-branching.md)。新发现默认进 v2，除非「只加不破」可平滑进 v1.x。
> **minor 步进的判据 = 多了一个新的交付物，不只是修补**（v1.2.0 = 新增 `client/extension-kit/` 浏览器插件半边），**或下游必须跟着动**（v1.3.0 = storage 默认落盘目录移进项目，已有文件的项目升级前要迁移）；只加不破的修补继续走 patch。

1. **P0 CI**（✅ 已落地并 commit）：`.github/workflows/ci.yml`（static + jest 绿色子集）+ `api/jest.ci.config.js`。
2. **治理线**：`api/library/permit.js`(footprint 预审 H6) → orchestrator C1 审核闸门，消费 approval。
3. **approval 深挖**（轮到时）：m-of-n 多签 + expiry + 规则引擎。
4. ~~**actor-claim**：走**最小可行档**（预审 + 透传 + 审计），暂不上服务凭证签名~~ —— **✅ 已落地（2026-07-02）**：事件信封 actor/source 透传进 run 实体（审计）+ workflow opt-in `require_actor_permit`（runner actor 足迹预审，fail-closed）+ `$context.trigger_actor`；默认关 = 零破坏。服务凭证签名档仍暂缓（AUDIT C4）。

> orchestrator 内部差距见 `AUDIT.md`（CRITICAL/HIGH **0 个开放待办**——已修 C1/C2/C5 + H2/H3/H4/H6 + C4 最小档，残项 C4 签名档/H1/H5 均 deferred-by-design；MEDIUM 仅 M2 留 v2）。

---

## 5. 核心约定（动代码前必知）

### ⛔ Router 修改保护

**`api/router/` 下的任何文件，未经明确授权禁止修改。**

Router 是系统唯一入口，承载 auth / routing / permission / event 等核心逻辑，改错影响全局。

**操作规则（适用于所有 AI 工具 / 开发者）：**
1. 遇到需要联动 router 的需求，**优先在服务侧、`api/library/`、`deploy/` 脚本寻找非 router 解法**。
2. 如果确实必须改 router，必须先说明：改哪个文件、改什么、为什么——**等用户明确回复同意后**再动手。
3. 用户主动指示"改 router 的 XX"才算授权；自行推断"router 也需要改"不算授权。

- **声明 + 注册必须同步**：`handlers/introspection.js` 声明的方法 ↔ `index.js` 的 handlers 注册，少一边就是红线。
- **fleet-standard 系统方法共 5 个**：`ping`/`methods`/`entities`/`events`/`guide`（2026-07-23）。`guide` 返回服务目录 `GUIDE.md`（任务配方，与代码同 commit 更新；`api/library/guide.js`），**只注册不进 introspection 声明**；外部 AI 代理第一跳 = 匿名 `system.guide`（router 下发认证流程 + 信封 + 错误码），`system.guide {service}` 生产需认证。背景见 `docs/feedback/done/ai-agent-self-describing-api.md`。
- **命名**：方法 `{service}.{entity}.{action}`；外键 `{targetService}Id`；实体嵌套 ≤ 3 层。
- **服务间禁止直接互调**：必须经 Router，或返回 `_tasks` 由 Router 异步分发。
- **方法级权限已由 Router `checkAccess` 解决**：微服务收到请求时这关已过，无需重复做方法级校验（数据级 `constraints` 仍要下游自校）。
- **实体走 Entity Factory**(`api/library/entity.js`)：自带 CRUD + 索引 + MULTI/EXEC + WAL；`sensitiveFields` 要在 `entities.js` 显式声明。
- **不要 `Date.now()` 散落**：用 `api/library/clock.js`（可注入、测试可冻结）。

### 🔐 强制代码与安全审计门禁（规则本体在 `.agents/rules/security-cadence.md`）

SOLO 已进入多业务系统稳定承载期。自 `v1.3.7` 起，安全与代码审计由早期的「特定文件触发提醒」升级为**每次代码改动与每次发版（含 patch 版 `v1.3.x`）的强制前置门禁**：

- **每次改动必审**：凡改动 `api/router/`、`api/library/`、`api/core/*`、`api/apps/*`、`deploy/scaffold/*`、`portal/*` 或 `client/*` 的代码，收尾或发版前**必须执行对抗性代码与安全深审**（不再限于特定文件或 minor 版本）。
- **六大结构性判据（Cloudflare `security-audit` + SOLO `run-2` 标准）**：
  1. 既往安全防线回归核验（`CLOSED` / `PARTIAL` / `BYPASS_FOUND`）；
  2. 同效异路横向对表（立即路径 vs 延迟/异步/`peerRelay`/Bot 委派路径的鉴权、`$owner` 隔离与参数透传对称性）；
  3. 黑名单闸口绕过排查（强制白名单收敛）；
  4. 登出 / 取消 / 挂起 / 失败回滚时的全量令牌与待执行队列销毁对表（零孤儿回调）；
  5. 归属锁与跨箱/令牌 TTL 生命周期对偶性；
  6. 后台轮询风暴、停机恢复追赶风暴（Catch-up Storm）与算法复杂度边界审计。
- **执行与闭环要求**：分域派发只读 `research` 子代理并行深审 + 主会话逐条源码核实；确认的缺陷严格遵循「先写单测跑红 → 最小修复 → 跑绿回归」，**审计未清零禁止打 tag 发版**（细则见 `.agents/rules/security-cadence.md`，历次报告见 `docs/security/`）。

---

## 6. 跑测试

```bash
cd api
# 🔴 别用 6379——本机那个常驻实例不是空的，也不归 solo（2026-08-20 实测 15.8 万个 key：
#    COMMODITY:PRODUCT / COMMODITY:QR 为主，还夹着 STORAGE:ASSET、AUTHORITY:EMPLOYEE）。
#    测试会往库里写、套件间还会清 key，跑在它上面既可能毁掉别人的数据，也已经反过来
#    污染过它——库里那些 SALE_TEST:ORDER / WALTEST:ITEM 就是历次照本节跑测试留下的残留。
#    **测试永远另起一个专用实例**，端口现挑（判据：lsof 一扫没人监听）、跑完关掉。
# ⚠️ 必须用 redis-stack-server（带 RedisJSON）——普通 redis-server 会让 walarchiver/
#    orchestrator/storage/nexus 等依赖 RedisJSON 的套在 JSON.SET/stream 上挂死（非报错，是无限等）。
TESTPORT=6399   # 刻意落在项目段 6379–6389 之外：这是临时刮擦库，不该吃掉「下一个项目」的号
lsof -nP -iTCP:$TESTPORT -sTCP:LISTEN || \
  redis-stack-server --port $TESTPORT --daemonize yes --save "" --dbfilename solo-test-$TESTPORT.rdb
# ⚠️ 必须带 REDIS_URL——ci.yml 的 jest job 设了它，本地裸跑没有；agent 等服务 config
#    兜底是 6699（dev 栈端口），漏设则相关套件对空端口无限重连（无报错、CPU 趋零的挂死，
#    2026-07-23 实踩：35 分钟无进展）。
REDIS_URL=redis://localhost:$TESTPORT npx jest -c jest.ci.config.js --ci --runInBand
redis-cli -p $TESTPORT shutdown nosave   # 跑完关掉，别在机器上再留一个常驻测试库
```

> 白名单子集当前 **173 套**（列表即计数，`node -p "require('./jest.ci.config.js').testMatch.length"`；其中 162 套纯内存 hermetic、9 套依赖上面起的专用 `redis-stack-server`、2 套含无密钥自动 skip 的可选 LIVE LLM 段）。此前唯一偶发波动的是 `core/agent` 的 **LIVE 云端模型活体测试**——真打外部 API 时逐次波动、与改动无关。`--runInBand` 是必需的，防 MockRouter 并发 flaky。**这些数字会随新套件入列增长，以实跑输出为准。**

⚠️ 仓库里很多 `*.test.js` 不是 hermetic 的：`core/agent/**` 要外部 LLM API；e2e/rbac/integration 要全栈；部分是 `process.exit` 脚本。CI 用 `jest.ci.config.js` 的**白名单**只跑已验证通过的子集（剩余硬化项见 `BACKLOG.md §5`）。

**jest 之外还有三道门，改到对应面时本地先跑**（2026-09-04 起进 CI，BACKLOG §5.7）：

```bash
# 升级路径（动了 deploy/scaffold/* 或 deploy/build.sh 必跑；建一次性消费者→三区哨兵→upgrade ×3→49 断言，1–3 分钟）
bash deploy/check-upgrade-path.sh
# 并发 / TOCTOU 仿真场景（动了 storage/user/administrator/orchestrator/router 的写路径）；指向上面那个专用测试库
TEST_REDIS_URL=redis://localhost:$TESTPORT/15 node api/autocheck/simulation/run.js
# WAL / 索引守恒（动了 entity.js 写路径、walarchiver、logger 落盘布局）；lite 档即可
(cd e2e && REDIS_URL=redis://localhost:$TESTPORT npx jest suites/105-wal-conservation.e2e.test.js --runInBand)
```

### 6.1 锁文件门禁：隔离目录跑真 `npm ci`（2026-08-25 定，v1.2.4）

**动过任何 `package.json`（尤其新增/删除 workspace：`api/core/*`、`api/apps/*`、`api/router`、`api/sample`）之后，发版前必须验这一道。**

```bash
# 🔴 绝不在仓库里跑 npm ci —— 它第一件事就是清空 node_modules。
#    要验的是「锁文件本身能不能装」，不是把工作树重装一遍。
S=$(mktemp -d)
cd /Users/fuu/Desktop/AI/solo/api
cp package.json package-lock.json "$S/"
# 只拷 package.json，不拷源码：npm ci 校验 workspace 清单靠的就是这些文件
for f in $(find . -name package.json -not -path "*/node_modules/*" -mindepth 2 -maxdepth 3); do
  mkdir -p "$S/$(dirname $f)"; cp "$f" "$S/$f"
done
cd "$S" && npm ci --ignore-scripts --no-audit --no-fund   # 期望：added <N> packages
rm -rf "$S"
```

根 `package-lock.json` 同理（把 `api/**/package.json` 一起拷进去），**两个 lock 都要验**。
坏了的修法：`npm install --package-lock-only`（重生成 lock，不动 `node_modules`），再验一遍。

**为什么值得单列一道门**（v1.2.4 实测）：`api/package-lock.json` 从首次公开发布起就缺
`core/mcp`、留着已删的 `core/phaser`，于是 `npm ci` 报
`Missing: mcp@0.1.0 from lock file` 并**整个拒绝安装**。后果两层：干净环境下 `init.sh`
建不出项目；**`ci.yml` 里 4 个 job 第一步就是 `npm ci`，GitHub Actions 一直全红**——
§4 说的「P0 CI 已落地」名存实亡了一个多月，jest 与 static gate 在 CI 上从没真跑过。

三个让它藏这么久的原因，值得记住：

1. **根 `dependencies` 是对得上的**，坏的只是 workspace 清单——只比对依赖列表看不出来。
2. **本地全绿**：`node_modules` 是历史累积的，早装好了；坏的只有「从 lock 重建」这条路。
   同理，本机能跑不等于依赖声明是对的（`init.sh` 那处 `@solana/web3.js` 残留就是靠
   `node_modules` 里一份孤儿苟活的，`npm prune` 一清就现形）。
3. **CI 红了没人看**——本地手跑门禁反而掩盖了它。**推完之后顺手扫一眼 Actions**：
   `curl -s "https://api.github.com/repos/ff13dfly/solo/actions/runs?per_page=3"`。

---

## 7. Router → 微服务通信约定（踩坑防坑）

Router 转发请求时，在 `X-Router-Token` 里打包一个**压缩后的**身份载荷，用 Ed25519 私钥签名。微服务 `library/auth.js` 中间件经 `parseRouterToken` 解码后注入以下字段，绝不把整个 payload 当 `req.user`：

```js
// ✅ 正确 — 微服务 auth middleware 已统一封装（library/auth.js + library/router-auth.js）
req.user          = payload.user;          // UID 字符串（如 'uid-abc123'），匿名公开直通时为 null
req.userName      = payload.userName;      // 清洗控制字符后的显示名字符串（未知或匿名时为 ''）
req.principalType = payload.principalType; // 'human' | 'system' | 'integrator' | 'passport' | 'guest' | null
req.permit        = payload.permit;        // 压缩权限：'admin' | 'user'（字符串）
req.context       = payload.context;       // 调用上下文：Router _tasks 派发时为 'task'，常规请求为 null
req.constraints   = payload.constraints;   // 数据权限约束对象（含 $owner 行隔离）
req.meta          = payload.meta;          // 路由追踪与履约归因元数据（trace / depth / fulfillmentId / profileId）
req.signal        = abortController.signal;// 客户端中途断连触发的 AbortSignal（供只读长循环 abort.js 使用）

// ❌ 错误 — 曾经的写法，已全部修复（2026-06-01）
// req.user = payload;   // 把完整 payload 对象赋给 req.user
```

**为什么压缩**：Router 用私钥对每个 token 签名，token 放在 HTTP header 里，体积要小。
`payload.permit` 只有 `'admin'` / `'user'` 两个字符串，**不下发完整的 permit 对象**（方法列表留在 user service，按需拉取）。

**直接影响**：
- `isAdmin(req)` 用 `req.permit === 'admin'`（library/permit.js 已实现）
- `submittedBy` / `callerUid` 等字段存 `req.user`（UID 字符串），不存整个对象
- 自审禁止比较 `submittedBy === callerUid` 是**字符串比较**，不是对象引用比较
- 共用库 `api/library/router-auth.js` 的 `parseRouterToken` 已封装正确的解析逻辑，新服务直接用

## 8. UI 开发规范

### 禁止：系统弹窗

前端任何地方都**不要**用 `window.alert()` / `window.confirm()` / `window.prompt()`。

**为什么**：系统弹窗阻塞主线程、绕过设计系统、在自定义暗色 UI 中突兀、无法被样式化/动画化/标准工具测试。

**改用**：
- 危险/不可逆操作 → 在当前视图或模态内渲染内联警告块（state 控制显隐）
- 轻量反馈 → `useUI().toast`
- 硬确认门 → 专门的确认模态：`<Modal>` + `<Button variant="danger">`

如果一个操作危险到需要确认，用户应在 UI 内部确认——而不是在一个他无法与钓鱼弹窗区分的浏览器原生对话框里。
