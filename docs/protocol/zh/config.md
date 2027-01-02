# 配置管理协议

**状态**：已实现（`v1.3.3`）  
**适用范围**：Router 全局配置、微服务运行时配置、服务索引结构可观测性、全局自动化总闸

---

## 概述

Solo 的配置分三层：

| 层级 | 作用域 | 已实现 |
|------|--------|--------|
| **Router 配置** | 限流、任务白名单、权限黑名单、自动化总闸等全局策略 | ✅ |
| **微服务配置** | 各服务的运行时参数覆盖（`api/library/config.js` + `setting.config.*`） | ✅ |
| **服务结构元信息** | RediSearch 索引结构元信息（`api/library/indexer.js` + `setting.index.schema`） | ✅ |

各层使用不同的 Redis 数据结构，原因见下方说明。

---

## 一、Router 全局配置

### 数据结构

存储为 **JSON String**（适合复杂嵌套对象，整体替换语义）：

```
SYSTEM:CONFIG:RATE_LIMITS       → String（JSON）
SYSTEM:CONFIG:TASK_WHITELIST    → String（JSON）
SYSTEM:CONFIG:PERMIT_BLACKLIST  → String（JSON Array）
```

### 配置项说明

#### 限流规则（RATE_LIMITS）

```json
{
  "default": { "window": 60, "max": 60, "by": "ip" },
  "prefixes": {
    "agent.":          { "window": 60, "max": 10, "by": "user" },
    "admin.":          { "window": 60, "max": 30, "by": "user" },
    "system.service.": { "window": 60, "max": 20, "by": "ip" }
  }
}
```

- `window`：时间窗口（秒）
- `max`：窗口内最大请求数
- `by`：计数粒度，`"ip"` 或 `"user"`

解析优先级：方法级 > 前缀级 > 全局默认

#### 任务白名单（TASK_WHITELIST）

```json
{
  "user": {
    "allowFrom": ["authority"],
    "allowMethods": ["user.permit.update"]
  }
}
```

控制哪些服务可以通过 `_tasks` 机制触发哪些后台方法。

#### 权限黑名单（PERMIT_BLACKLIST）

```json
["system.service.add", "admin.log.clear"]
```

黑名单内的方法不出现在角色权限分配界面，全局生效。

### RPC 接口

所有接口需要 Admin 权限：

| 方法 | 参数 | 说明 |
|------|------|------|
| `setting.limit.get` | 无 | 获取限流规则 |
| `setting.limit.update` | `{ rules: object }` | 更新限流规则 |
| `setting.task.get` | 无 | 获取任务白名单 |
| `setting.task.update` | `{ whitelist: object }` | 更新任务白名单 |
| `setting.blacklist.get` | 无 | 获取权限黑名单 |
| `setting.blacklist.update` | `{ blacklist: string[] }` | 更新权限黑名单 |

---

## 二、微服务运行时配置

### 数据结构

存储为 **Hash**（适合独立字段覆盖，支持单字段原子读写）：

```
config:{serviceName}  →  Hash { "dot.path.key": "value", ... }
```

示例：
```
HSET config:storage thumbnails.enabled false
HSET config:storage maxCacheSize 500
```

命名规范：
- key 全小写，层级用点号分隔
- 与 `config.js` 中的字段路径一一对应

### 优先级链

```
Redis HGET config:{service} {key}
  ↓ 为 null 时
process.env[ENV_KEY]
  ↓ 未设置时
config.js 默认值
```

### 类型转换

Redis 只存字符串，读取时按 `config.js` 默认值的类型自动 cast：

| 默认值类型 | 转换规则 |
|-----------|---------|
| boolean | `"true"` → `true`，其余 → `false` |
| number | `Number(val)` |
| string | 直接使用 |

### 标准读取方式

各微服务通过 `api/library/config.js` 导出的 `createConfig(redisClient, serviceName, localConfig)` 读取动态配置：

```js
const { createConfig } = require('../../library/config');
const cfg = createConfig(redisClient, 'storage', config);
// 每次调用 cfg.get(key) 直接读 Redis Hash config:<service>，无本地缓存层
const quality = await cfg.get('thumbnails.quality');
```

### 哪些配置适合动态覆盖

**适合**（业务请求中每次经 `cfg.get()` 读取，修改后即时生效，无需重启）：
- 功能开关与业务阈值（如 `thumbnails.quality`、超时时长、重试参数等）

**不适合**（仅进程启动期读取一次的静态配置，必须改 `.env` 并重启进程）：
- 端口号（`PORT`）、绑定网卡（`BIND_ADDR`）
- Redis 连接地址（`REDIS_URL`）
- 密钥路径与 `ROUTER_PUBLIC_KEY`

### 变更生效方式

- 通过 `cfg.get()` 按请求读取的动态键：`setting.config.set` 写入 Redis `config:{service}` 后**下一次请求立即生效，无需重启**。
- 启动期一次性绑定到实例的静态项（端口、连接池等）：仍需修改 `.env` 后重启进程。

### RPC 接口

由 administrator 服务统一处理，Admin 权限：

| 方法 | 参数 | 说明 |
|------|------|------|
| `setting.config.get` | `{ service: string }` | 获取某服务的所有覆盖项 |
| `setting.config.set` | `{ service, key, value: string }` | 设置单个配置项（wire 上 `value` 统一传字符串，`cfg.get()` 读取时按默认值类型自动转换） |
| `setting.config.del` | `{ service, key }` | 删除覆盖（回退到默认值） |
| `setting.config.list` | 无 | 列出所有有覆盖项的服务 |
| `setting.config.schema` | `{ service: string }` | 获取某服务的可配置 key 列表及默认值 |

### 配置 Schema（可观测性）

portal/system 需要知道某服务支持哪些 key，才能渲染结构化表单而非自由输入框。约定服务启动时将自身支持的可配置 key 写入 Redis。

**数据结构**：

```
SYSTEM:CONFIG:SCHEMA:{serviceName}  →  String（JSON）
```

**写入时机**：bootstrap 阶段，每次启动覆盖更新。

**格式**：

```json
{
  "service": "storage",
  "publishedAt": "2026-04-02T08:00:00.000Z",
  "keys": [
    { "key": "thumbnails.enabled", "default": true,   "type": "boolean" },
    { "key": "thumbnails.quality", "default": 82,     "type": "number"  },
    { "key": "bodyLimit",          "default": "10mb",  "type": "string"  }
  ]
}
```

- `keys`：服务明确声明支持动态覆盖的 key，由服务在调用 `cfg.publish(keys)` 时传入
- `default`：来自 `config.js` 的默认值，类型由此推导，portal 可用于显示当前实际值
- 不纳入 schema 的 key（port、redisUrl、密钥等）即使写入 Redis 也不生效，服务不会读取

**实现方式**：`createConfig` 提供 `publish(keys)` 方法，服务在 bootstrap 末尾调用：

```js
const cfg = createConfig(redis, 'storage', config);
await cfg.publish(['thumbnails.enabled', 'thumbnails.quality', 'bodyLimit']);
```

`publish` 内部自动从 `localConfig` 解析每个 key 的默认值和类型，写入 `SYSTEM:CONFIG:SCHEMA:{service}`。

---

## 三、服务索引结构元信息（可观测性）

### 背景

RediSearch 索引结构定义在服务配置或运行时更新中。为了让 `portal/system` 能查询各服务的索引结构，`api/library/indexer.js` 与 `administrator` 约定统一存储键：

```
SYSTEM:INDEX_SCHEMA:{serviceName}  →  String（JSON，未自定义覆盖时为 null）
```

### 格式与读写生命周期

```json
{
  "item": {
    "name": "idx:sample_item",
    "prefix": "SAMPLE:ITEM:",
    "language": "chinese",
    "schema": ["$.name", "AS", "name", "TEXT"]
  }
}
```

- 服务启动调用 `indexer.ensureAll()` 时通过 `loadSchemas` 读取 `SYSTEM:INDEX_SCHEMA:{serviceName}`（若无覆盖则使用代码内 `config.indexes`）；调用 `indexer.updateSchemas()` 时通过 `saveSchemas` 持久化写入该键。

### RPC 接口（已实现）

| 方法 | 参数 | 说明 |
|------|------|------|
| `setting.index.schema` | `{ service: string }`（必填） | 获取指定服务的 RediSearch 索引结构元信息（无覆盖时返回 `{ service, schemas: null }`） |
| `setting.automation.status` | 无 | 查询 `orchestrator` 与 `nexus` 自动化引擎暂停/运行状态 |
| `setting.automation.pause / resume` | 无（`params: []`） | 一键暂停或恢复全栈自动化引擎 |

---

## 四、三层配置的对比

| | Router 全局配置 | 微服务动态配置 | 服务索引结构元信息 |
|---|---|---|---|
| Redis 类型 | String（JSON） | Hash（`config:{service}`） | String（JSON） |
| 变更粒度 | 整体替换 | 单字段 | 整体替换 |
| 典型用途 | 复杂嵌套策略 | 标量参数开关 | 索引结构覆盖与可观测 |
| 写入时机 | 管理员操作（写即 bust 60s 缓存） | 管理员操作 | 运行时 `updateSchemas` |
| 生效方式 | 即时 | `cfg.get()` 动态键即时（静态项需重启） | `rebuild` 后生效 |
| 管理入口 | `setting.{limit,task,blacklist,automation}.*` | `setting.config.*` RPC | `setting.index.schema` RPC |

微服务配置附带 schema 可观测性：`SYSTEM:CONFIG:SCHEMA:{service}` 记录该服务声明支持的 key 列表，由 `cfg.publish()` 在 bootstrap 写入，供 portal 渲染结构化编辑界面。

---

## 五、落地状态

1. ✅ `api/library/config.js` — `createConfig` 标准读取与 schema `publish` 工具函数
2. ✅ `setting.config.{get,set,del,list,schema}` RPC — `administrator` 服务已实现
3. ✅ `setting.index.schema` RPC + `api/library/indexer.js` `SYSTEM:INDEX_SCHEMA:{service}` — 已实现
4. ✅ `setting.display.{list,get,set,delete}` 与 `setting.automation.{status,pause,resume}` — `administrator` 服务已实现
5. ✅ `portal/system` 配置管理 UI — 读取 schema 渲染结构化表单，支持在线编辑
