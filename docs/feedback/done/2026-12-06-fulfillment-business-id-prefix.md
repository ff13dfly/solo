# SOLO 上游反馈：`@solo/fulfillment` 支持业务级单号前缀（`FL-<BIZ>-YYYYMMDD-NNNN`）

- **来源项目**：`finance`（多系统共性痛点，涵盖 `finance` / `catalog` / `procurement` / `steward`）
- **SOLO 版本**：`v1.3.8`
- **日期**：2026-12-06

---

## 问题描述

当前 `@solo/fulfillment` 在 `api/apps/fulfillment/logic/instance.js:2217` 将履约单号硬编码为：

```js
let instanceId = `FL-${date}-${baseSuffix}`;
```

在多 SOLO 系统并行运行（各系统独立 Redis 实例、各自维护 `FULFILLMENT:SEQ:${date}`）的生产环境下，这带来两个明显痛点：

1. **无法从单号识别归属系统与业务线**：所有系统的履约单均长成 `FL-20261206-0001`，在钉钉告警、排障日志、工单对话中离开上下文后，完全看不出是开票、账单采集、货品同步还是采购履约。
2. **跨系统同日重号撞车**：同一天每个系统都会产出 `FL-20261206-0001`，在统一的 Steward `STEWARD:BRIDGE` 桥接台账（实盘已累计 506 条含 `FL-` 引用的桥接单）和跨系统排障时极易混淆。

---

## 现网存量与兼容性评估（2026-12-06 实盘）

| 位置 | 存量 | 说明 |
|---|---|---|
| `finance`（BC002）`FULFILLMENT:INSTANCE:*` | 108 条 | `invoice` 62、`sales` 23、`probe` 15、`inventory` 3、`deduction` 3、`tax_fetch_issued` 1（其中 106 条已终态） |
| `finance`（BC002）`COMPANY:INVOICECLEAN:*` | 431 条 | 清洗单外键引用 `fulfillmentId` |
| `steward`（BC001）`STEWARD:BRIDGE:*` | 506 条 | 跨系统桥接单引用 `upstream.instanceId` / `meta.fulfillmentId` |

**结论：不迁移存量历史单号**。老单已被多处跨库外键、索引及 `history[].transition_id`（`FL-xxx-T0`）引用，强行洗历史 ID 反而破坏审计溯源；只需保持对历史 `FL-YYYYMMDD-NNNN` 的读写兼容，新单启用带业务短码的前缀即可。

---

## 建议上游演进方案

### 1. 三级前缀优先级（100% 向后兼容）

在 `fulfillment.instance.create` 生成 `instanceId` 时，按以下优先级解析前缀：

1. **创建入参 `idPrefix`**（最高优先级）：适合同一个 Profile 承载多种业务动作的场景（例如 `finance` 的 `store_finance_automation` 下按 `actionId` 区分开票 `INV` 与账单 `FIN`）。
2. **`profile.idPrefix`**（次优先级）：适合一条业务线对应一个独立 Profile 的场景（如采购、ERP 同步）。
3. **环境变量 `FULFILLMENT_ID_PREFIX`**（兜底）：默认 `'FL'`；未配置时行为与现网完全一致。

### 2. 格式归一化与参数校验

- 统一保留 `FL-` 开头（保证所有单号一眼可识别为履约单，且 `KEYS FULFILLMENT:INSTANCE:FL-*` 等运维/诊断脚本继续命中）。
- 若传入纯业务短码（如 `INV`），自动归一化为 `FL-INV`；若已带 `FL-` 前缀（如 `FL-INV`）则直接使用。
- 严格校验归一化后的前缀匹配 `/^FL(-[A-Z0-9]{2,6})?$/`，不合法时返回 `-32602 INVALID_PARAMS`。

### 3. 序列号分桶与派生字段

- `seqKey` 建议按前缀分桶：`FULFILLMENT:SEQ:${prefix}:${date}`（例如 `FULFILLMENT:SEQ:FL-INV:20261206`），既避免不同业务线互相抢号，也能从序号直观看出某业务线当日已跑单量（默认 `FL` 时可保持 `FULFILLMENT:SEQ:${date}` 兼容）。
- `instanceId` 格式：`${prefix}-${date}-${baseSuffix}`（冲突重试沿用 `${prefix}-${date}-${baseSuffix}${randTail}`）。
- `transition_id` 自然派生为 `${instanceId}-T0`（如 `FL-INV-20261206-0001-T0`），下游 `expectedTransitionId` 与 `_tasks` 幂等键无需额外改动。

### 4. 配套改动清单

- `api/apps/fulfillment/logic/instance.js`：`create` 解析三级 `idPrefix`、校验并拼接 `instanceId` 与 `seqKey`。
- `api/apps/fulfillment/logic/profile.js`：允许 Profile 声明可选字段 `idPrefix`（并走同一正则校验）。
- `api/apps/fulfillment/handlers/introspection.js`：`fulfillment.instance.create` 与 `fulfillment.profile.create/update` 自省表补齐可选参数 `idPrefix`。
- `api/apps/fulfillment/tests/logic.test.js`：补充 `idPrefix` 三级优先级、非法前缀拒收、向后兼容默认 `FL-` 及存量 ID 读写单测。
- `docs/protocol/zh/fulfillment.md`：补充 `idPrefix` 与 `FULFILLMENT_ID_PREFIX` 协议说明。

---

## 约定业务级短码表（本策各系统参考）

| 业务短码 | 完整前缀 | 所属系统 | 适用业务范围 | 单号示例 |
|---|---|---|---|---|
| `INV` | `FL-INV` | `finance` | 数电自动开票、发票回填、已开票采集（`invoice` / `tax_fetch_issued`） | `FL-INV-20261206-0001` |
| `FIN` | `FL-FIN` | `finance` | 店铺销售/账单/扣款/库存等财务采集（`sales` / `deduction` / `inventory`） | `FL-FIN-20261206-0001` |
| `TAX` | `FL-TAX` | `finance` | 涉税申报表采集、风险排查等税务履约 | `FL-TAX-20261206-0001` |
| `CAT` | `FL-CAT` | `catalog` | 商品上架、视觉生成、内容发布履约 | `FL-CAT-20261206-0001` |
| `ERP` | `FL-ERP` | `catalog` | 双 ERP（吉客云/聚水潭）增量同步履约 | `FL-ERP-20261206-0001` |
| `PRC` | `FL-PRC` | `procurement` | 采购下单、寻源协同、交期跟进履约 | `FL-PRC-20261206-0001` |
| `STW` | `FL-STW` | `steward` | Steward 内部跨站任务履约 | `FL-STW-20261206-0001` |
| `PRB` | `FL-PRB` | 各系统通用 | 系统自检与端到端桥接探针（如 `sys_bridge_e2e_probe`） | `FL-PRB-20261206-0001` |


---

## 处理结论

**2026-12-06 triage（solo 会话）：痛点与现网兼容评估全部属实，当日按 Red→Green 闭环修复落地。**

1. **三级 `idPrefix` 解析与统一归一化校验（100% 向后兼容）**：
   - 在 `api/apps/fulfillment/logic/lint.js` 新增共享纯函数 `normalizeIdPrefix()`（保留 `'FL'` 原样、将纯短码 `'INV'` 自动归一化为 `'FL-INV'`，严格校验 `/^FL(-[A-Z0-9]{2,6})?$/`，拦截小写、空白、冒号注入及超长前缀）。
   - `api/apps/fulfillment/logic/instance.js` 的 `create()` 按 **入参 `idPrefix` > `profile.idPrefix` > 环境变量 `FULFILLMENT_ID_PREFIX`（`config.defaultIdPrefix`）> `'FL'`** 解析；非法值立即返回 `-32602 INVALID_PARAMS`。
2. **日序号分桶与冲突重试一致**：
   - 默认 `'FL'` 保持历史 `FULFILLMENT:SEQ:${date}` 与 `FL-YYYYMMDD-NNNN` 零变化；自定义业务前缀使用独立分桶 `FULFILLMENT:SEQ:${prefix}:${date}`（48h TTL），`SET NX` 冲突重试分支同步保持 `${prefix}-${date}-${baseSuffix}${randTail}`，存量 `FL-YYYYMMDD-NNNN` 单据无需迁移即可无缝混读与流转。
3. **Profile 治理与自省契约对齐**：
   - `profile.create/update/submit` 与 `lintProfile` 均校验并归一化 `idPrefix`（支持 `profile.update` 传 `idPrefix: null` 清除，且作为命名元数据不破坏既有 `approvedDigest` 冻结在途单据）；`introspection.js`、`entities.js`、`GUIDE.md`、`docs/protocol/zh/fulfillment.md` 与脚手架编写指南同步更新。
