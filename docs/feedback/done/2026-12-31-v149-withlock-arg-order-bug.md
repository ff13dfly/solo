# SOLO v1.4.9 框架级 Bug：`fulfillment.instance.reindex` 与 `entity.migrateFieldIndexes` 调用 `withLock` 参数顺序错误，真实 Redis 必崩 `INVALID_LOCK_FN`

- **发现时间**：2026-12-31
- **来源项目**：`finance`（`BC002` 生产升级 `v1.4.8 -> v1.4.9` 实机触发）
- **影响版本**：`solo@v1.4.9`（提交 `e843118` / `e694e9d`）
- **严重级别**：**P0（阻断）** — 在任意真实 Redis 环境（`typeof redis.eval === 'function'`）下，调用 `fulfillment.instance.reindex` 或 `entity.migrateFieldIndexes()` **100% 抛出 `INVALID_LOCK_FN: lock: fn must be a function`**，无法初始化二级索引 `GLOBAL_READY` / `IDX:READY`。

---

## 一、复现现场

在 `BC002`（真实 Redis 7）将 `finance` 升级到 `v1.4.9` 后，执行 `fulfillment.instance.reindex`：

```text
RPC fulfillment.instance.reindex failed (INVALID_LOCK_FN): lock: fn must be a function
```

---

## 二、根因定位

`api/library/lock.js:238` 定义的 `withLock` 签名为 **`(redis, key, ttlMs, fn, opts = {})`**：

```js
// api/library/lock.js:238
async function withLock(redis, key, ttlMs, fn, opts = {}) {
    if (typeof fn !== 'function') {
        const err = new Error('lock: fn must be a function');
        err.code = 'INVALID_LOCK_FN';
        throw err;
    }
    ...
}
```

但 `e843118` 新增的两处索引重建锁封装均把第 3、4 参数写反成了 `(redis, key, fn, { ttlMs, waitMs: 0 })`：

1. **`api/apps/fulfillment/logic/instance-index.js:663`**：
   ```js
   // 错误写法：把 fn 传给了 ttlMs，把 opts 对象传给了 fn
   return withLock(redis, reindexLockKey(), fn, { ttlMs: REINDEX_LOCK_TTL_MS, waitMs: 0 });
   ```
2. **`api/library/entity-field-index.js:481`**：
   ```js
   // 同款错误写法
   return withLock(redis, migrateLockKey(), fn, { ttlMs: MIGRATE_LOCK_TTL_MS, waitMs: 0 });
   ```

### 为什么单测没有拦住？

`instance-index-and-projection.test.js` 与 `entity-field-index.test.js` 使用的内存 fake Redis 没有实现 `redis.eval`，导致 `if (typeof redis.eval === 'function')` 恒为 `false`，单测全部走的是进程内 `localReindexInFlight` / `localMigrateInFlight` 降级分支，从未真正覆盖 `withLock(...)` 分支。

---

## 三、修复建议（顺带 2 处细节对齐）

1. **修正两处 `withLock` 调用参数顺序**，并将锁争用错误 `LOCK_BUSY` 规范映射为 `jsonrpc.CONFLICT`（`waitMs` 在 `withLock` 中并非有效参数，`retries: 0` 才是无等待语义）：
   - `api/apps/fulfillment/logic/instance-index.js:663`：
     ```js
     try {
         return await withLock(redis, reindexLockKey(), REINDEX_LOCK_TTL_MS, fn, { retries: 0 });
     } catch (err) {
         if (err && err.code === 'LOCK_BUSY') {
             throw jsonrpc.CONFLICT('fulfillment.instance.reindex is already in progress');
         }
         throw err;
     }
     ```
   - `api/library/entity-field-index.js:481`：
     ```js
     try {
         return await withLock(redis, migrateLockKey(), MIGRATE_LOCK_TTL_MS, fn, { retries: 0 });
     } catch (err) {
         if (err && err.code === 'LOCK_BUSY') {
             throw jsonrpc.CONFLICT(`entity.migrateFieldIndexes (${prefix}) is already in progress`);
         }
         throw err;
     }
     ```
2. **校验 `normalizeLockKey`**：经核对 `api/library/lock.js:48`，`FULFILLMENT:IDX:LOCK:REINDEX` 与 `${prefix}IDX:LOCK:MIGRATE` 均通过 `normalizeLockKey` 校验（允许 `:`，不含空白/通配符/控制字符）。
3. **补齐带 `eval` 的真锁回归单测**：
   - 在 `api/apps/fulfillment/tests/instance-index-and-projection.test.js` 与 `api/library/tests/entity-field-index.test.js` 中增加至少 1 个带 `redis.eval`（支持 Lua release/extend 或最小 mock）的用例，同时覆盖：
     - 正常走 `withLock` 完成 `reindex` / `migrateFieldIndexes` 并释放锁；
     - 并发第二次调用触发 `LOCK_BUSY` 并正确映射为 `CONFLICT (-32009)`。
4. **发布 `v1.4.10`（或补丁版）**后，下游 `finance` / `steward` / `catalog` 即可一键升级并自动完成 `fulfillment.instance.reindex`。

---

## 处理结论（2026-12-31，solo 侧核实属实并修复，待随 `v1.4.10` 发布）

- **核实**：完全属实。`withLock` 签名为 `(redis, key, ttlMs, fn, opts)`，两处调用把 `fn` 传进了 `ttlMs` 位，`typeof fn !== 'function'` 守卫先触发 `INVALID_LOCK_FN`；全仓仅此两处误用（其余 `withLock` 调用均在 `lock.test.js`，顺序正确）。`waitMs` 确非 `withLock` 参数，`retries: 0` 才是不等待语义。
- **修复**：
  - `apps/fulfillment/logic/instance-index.js` / `library/entity-field-index.js`：改为 `withLock(redis, key, 120000, () => fn(), { retries: 0, autoExtend: true })`，`LOCK_BUSY` → `jsonrpc.CONFLICT (-32009)`，提示文案与进程内降级分支一致。
  - **额外补强（反馈未提）**：`library/lock.js` `withLock` 新增可选 `autoExtend`（每 `ttlMs/3` 续租、`unref`、`finally` 清除），防止大表重建超过 120s 锁 TTL 后第二个 `reindex` 并发进入、互相清桶。
- **测试**：两套 fake Redis 补最小 Lua `eval` 垫片后，现有全部 `reindex` / `migrateFieldIndexes` 用例改走真实 `withLock` 分支；新增释放锁 / 并发 `-32009` / 外部持锁不被误删 / 无 `eval` 降级回归，旧代码下复现 `INVALID_LOCK_FN` 跑红、修复后跑绿；`lock.test.js` 新增 `autoExtend` 续租用例。
- **`run-2` 复审**：无 P0；P1「`REBUILDING` 标记 300s 固定 TTL 早于自动续租的锁过期 → 长重建期间读路径读到半成品 ZSET」已修（标记按 TTL/3 续期、结束先停续期再删除，并补回归）；P2 `autoExtend` 小 TTL 续租间隔下限改为 25ms。发布于 `v1.4.10`。
