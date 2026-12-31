/**
 * Entity Lifecycle Retention & Two-Stage Cold/Hot Compaction (`api/library/entity-compact.js`)
 *
 * Extracted from `api/library/entity.js` to keep core CRUD factory lean while preserving
 * identical `entity.compact(opts)` semantics:
 *   - Durable monthly JSONL cold archival + `fsyncSync` BEFORE any Redis eviction or payload slimming;
 *   - Budgeted `sScan` / keyset cursor pagination (`timeBudgetMs`, `maxScan`, `cursor`);
 *   - Two-stage hot-window payload slimming (`slimAfterDays`, `slimFields`, `slimMaxBytes`)
 *     preserving original `updatedAt` and verifying live field equality via CAS before slimming.
 */

const fs = require('fs');
const path = require('path');
const jsonrpc = require('./jsonrpc');
const { optimisticUpdate, optimisticJsonUpdate } = require('./optimistic');
const clock = require('./clock');

const DEFAULT_SLIM_MAX_BYTES = 65536;
const MAX_COMPACT_BATCH_SIZE = 2000;
const FORBIDDEN_PATH_SEGS = new Set(['__proto__', 'prototype', 'constructor']);

class SlimSkipSignal extends Error {
    constructor() {
        super('SLIM_SKIP');
        this.isSlimSkip = true;
    }
}

function parseStrictNumber(raw, label, { allowZero = true, integer = false } = {}) {
    if (typeof raw === 'boolean' || (typeof raw === 'string' && raw.trim() === '')) {
        throw jsonrpc.INVALID_PARAM(`${label} must be a valid number`);
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || (allowZero ? n < 0 : n <= 0)) {
        throw jsonrpc.INVALID_PARAM(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} ${integer ? 'integer' : 'number'}`);
    }
    return n;
}

function createEntityCompactor({
    redis,
    serviceName,
    entityName,
    retention,
    useJson,
    canAtomicWal,
    staticProtectedFields,
    ownerScope,
    getDataKey,
    getIndexKey,
    getCursorIndexKey,
    readManyData,
    sanitize,
    walMulti,
    walFile,
    entityLog,
    isPlainObject,
    canonicalDeepEqual,
    yieldEventLoop,
    fieldIndex = null,
}) {
    return async function compact({
        dryRun = false,
        batchSize = 500,
        archiveDir = null,
        ttlDays = undefined,
        terminalStates = undefined,
        stateField = undefined,
        coldArchive = undefined,
        timeBudgetMs = null,
        maxScan = null,
        cursor = null,
        slimAfterDays = undefined,
        slimFields = undefined,
        slimMaxBytes = undefined,
    } = {}) {
        const owner = ownerScope();
        if (owner) {
            throw jsonrpc.FORBIDDEN('compact() is a maintenance operation and cannot be invoked by row-scoped ($owner) callers');
        }
        if (archiveDir !== null && archiveDir !== undefined) {
            if (typeof archiveDir !== 'string' || !archiveDir.trim() || archiveDir.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(archiveDir)) {
                throw jsonrpc.INVALID_PARAM('Invalid archiveDir: path traversal ("..") and null bytes are forbidden');
            }
        }
        const retCfg = retention || {};
        const rawTtlDays = (ttlDays !== undefined && ttlDays !== null) ? ttlDays : (retCfg.ttlDays !== undefined && retCfg.ttlDays !== null ? retCfg.ttlDays : 30);
        const effectiveTtlDays = parseStrictNumber(rawTtlDays, 'retention ttlDays', { allowZero: true });
        const effectiveStates = new Set(
            Array.isArray(terminalStates)
                ? terminalStates
                : (Array.isArray(retCfg.terminalStates)
                    ? retCfg.terminalStates
                    : ['DONE', 'EXPIRED', 'CANCELLED', 'COMPLETED', 'FAILED', 'DELETED'])
        );
        const effectiveStateField = stateField || retCfg.stateField || 'status';
        const shouldColdArchive = (coldArchive !== undefined && coldArchive !== null) ? Boolean(coldArchive) : (retCfg.coldArchive !== false);

        let effectiveTimeBudgetMs = null;
        if (timeBudgetMs !== null && timeBudgetMs !== undefined) {
            effectiveTimeBudgetMs = parseStrictNumber(timeBudgetMs, 'compact timeBudgetMs', { allowZero: false });
        }
        let effectiveMaxScan = null;
        if (maxScan !== null && maxScan !== undefined) {
            effectiveMaxScan = parseStrictNumber(maxScan, 'compact maxScan', { allowZero: false, integer: true });
        }
        const rawBatchSize = (batchSize !== undefined && batchSize !== null) ? batchSize : 500;
        const step = Math.min(
            parseStrictNumber(rawBatchSize, 'compact batchSize', { allowZero: false, integer: true }),
            MAX_COMPACT_BATCH_SIZE
        );

        const rawSlimAfter = (slimAfterDays !== undefined && slimAfterDays !== null) ? slimAfterDays : retCfg.slimAfterDays;
        let effectiveSlimAfterDays = null;
        if (rawSlimAfter !== undefined && rawSlimAfter !== null) {
            effectiveSlimAfterDays = parseStrictNumber(rawSlimAfter, 'retention slimAfterDays', { allowZero: true });
        }
        const rawSlimMaxBytes = (slimMaxBytes !== undefined && slimMaxBytes !== null)
            ? slimMaxBytes
            : (retCfg.slimMaxBytes !== undefined && retCfg.slimMaxBytes !== null ? retCfg.slimMaxBytes : DEFAULT_SLIM_MAX_BYTES);
        const effectiveSlimMaxBytes = parseStrictNumber(rawSlimMaxBytes, 'retention slimMaxBytes', { allowZero: true, integer: true });
        const rawSlimFields = Array.isArray(slimFields)
            ? slimFields
            : (Array.isArray(retCfg.slimFields) ? retCfg.slimFields : []);
        const slimProtected = new Set([
            'id', 'status', 'createdAt', 'updatedAt', effectiveStateField,
            ...staticProtectedFields,
            ...(fieldIndex && Array.isArray(fieldIndex.rootFields) ? fieldIndex.rootFields : []),
        ]);
        const effectiveSlimFields = rawSlimFields.filter((f) => (
            typeof f === 'string' &&
            f.trim() !== '' &&
            !f.includes('.') &&
            !FORBIDDEN_PATH_SEGS.has(f) &&
            !slimProtected.has(f)
        ));
        const slimEnabled = effectiveSlimAfterDays !== null && effectiveSlimFields.length > 0;

        const indexKey = getIndexKey();
        const cursorIndexKey = getCursorIndexKey();
        const runStartedAt = clock.now();
        const now = runStartedAt;
        const cutoffMs = now - effectiveTtlDays * 86400 * 1000;
        const slimCutoffMs = slimEnabled ? (now - effectiveSlimAfterDays * 86400 * 1000) : null;
        const d = new Date(now);
        const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        const baseLogDir = archiveDir || process.env.LOG_DIR || path.join(process.cwd(), 'logs');
        const coldDir = path.join(baseLogDir, 'archive');
        const archiveFilePath = shouldColdArchive
            ? path.join(coldDir, `${serviceName.toLowerCase()}-${entityName.toLowerCase()}-${ym}.jsonl`)
            : null;

        let scanned = 0;
        let archived = 0;
        let slimmed = 0;
        let skippedActive = 0;
        let wroteArchive = false;

        const findSlimCandidates = (row) => {
            const hits = [];
            for (const field of effectiveSlimFields) {
                if (!Object.prototype.hasOwnProperty.call(row, field)) continue;
                const val = row[field];
                if (val === null || val === undefined) continue;
                if (isPlainObject(val) && val._compacted === true) continue;
                const serialized = JSON.stringify(val);
                if (serialized === undefined) continue;
                const byteLen = Buffer.byteLength(serialized, 'utf8');
                if (byteLen > effectiveSlimMaxBytes) {
                    hits.push({ field, originalBytes: byteLen });
                }
            }
            return hits;
        };

        const appendArchiveLines = (entries) => {
            if (!shouldColdArchive || !archiveFilePath || entries.length === 0) return;
            fs.mkdirSync(coldDir, { recursive: true });
            const lines = entries.map(({ row, action }) => JSON.stringify({
                archivedAt: now,
                service: serviceName,
                entity: entityName,
                ...(action ? { action } : {}),
                record: sanitize(row),
            })).join('\n') + '\n';
            const fd = fs.openSync(archiveFilePath, 'a');
            try {
                fs.writeFileSync(fd, lines, 'utf8');
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            wroteArchive = true;
        };

        const rowTimestampOrNull = (row) => {
            const upd = clock.toMsOr(row.updatedAt, null);
            if (upd !== null) return upd;
            return clock.toMsOr(row.createdAt, null);
        };

        const processSlice = async (slice) => {
            if (!slice || slice.length === 0) return;
            const validEntries = [];
            for (const id of slice) {
                try {
                    validEntries.push({ id, key: getDataKey(id) });
                } catch (_) {
                    try { entityLog.warn(`[entity:compact] skipping malformed id in ${indexKey}: ${String(id).slice(0, 64)}`); } catch (__) {}
                }
            }
            if (validEntries.length === 0) return;
            const rows = await readManyData(validEntries.map((e) => e.key));
            const toEvict = [];
            const toSlim = [];

            for (let i = 0; i < validEntries.length; i++) {
                const { id, key } = validEntries[i];
                const row = rows[i];
                if (!row) continue;
                scanned++;

                const stateVal = row[effectiveStateField];
                const rowTs = rowTimestampOrNull(row);
                // Fail-closed: never evict or slim a record with missing/unparseable timestamps.
                if (!effectiveStates.has(stateVal) || rowTs === null) {
                    skippedActive++;
                    continue;
                }
                if (rowTs <= cutoffMs) {
                    toEvict.push({ id, key, row });
                    continue;
                }
                if (slimEnabled && rowTs <= slimCutoffMs) {
                    const hits = findSlimCandidates(row);
                    if (hits.length > 0) {
                        toSlim.push({ id, key, row, hits });
                        continue;
                    }
                }
                skippedActive++;
            }

            if (toEvict.length === 0 && toSlim.length === 0) return;

            if (dryRun) {
                archived += toEvict.length;
                slimmed += toSlim.length;
                return;
            }

            // 1. Durable cold archive write + fsync BEFORE any Redis deletion for toEvict
            if (shouldColdArchive && archiveFilePath && toEvict.length > 0) {
                appendArchiveLines(toEvict.map(({ row }) => ({ row })));
            }

            // 2. Atomic eviction of > ttlDays terminal records (data + SET + ZSET)
            if (toEvict.length > 0) {
                if (typeof redis.multi === 'function') {
                    const multi = redis.multi();
                    for (const { id, key, row } of toEvict) {
                        multi.del(key);
                        multi.sRem(indexKey, id);
                        multi.zRem(cursorIndexKey, id);
                        if (fieldIndex && fieldIndex.enabled) fieldIndex.removeFromMulti(multi, id, row);
                        if (canAtomicWal) walMulti(multi, 'compact', key, row, null);
                    }
                    await multi.exec();
                    if (!canAtomicWal) {
                        for (const { key, row } of toEvict) walFile('compact', key, row, null);
                    }
                } else {
                    for (const { id, key, row } of toEvict) {
                        await redis.del(key);
                        await redis.sRem(indexKey, id);
                        if (typeof redis.zRem === 'function') await redis.zRem(cursorIndexKey, id);
                        if (fieldIndex && fieldIndex.enabled) await fieldIndex.removeDirect(id, row);
                        walFile('compact', key, row, null);
                    }
                }
                archived += toEvict.length;
            }

            // 3. CAS payload slimming for slimAfterDays..ttlDays terminal records.
            // Preserves original updatedAt so final ttlDays eviction window does not drift.
            // Verifies live slimmed fields match the archived snapshot before committing so a
            // concurrent payload update can never be slimmed without first being archived.
            for (const { key, row: archivedRow, hits: initialHits } of toSlim) {
                const expectedFields = new Set(initialHits.map((h) => h.field));
                let archivedThisRow = false;
                let beforeSnap = null;
                const mutateSlim = (current) => {
                    if (!current) throw new SlimSkipSignal();
                    const curState = current[effectiveStateField];
                    const curTs = rowTimestampOrNull(current);
                    if (!effectiveStates.has(curState) || curTs === null || curTs > slimCutoffMs || curTs <= cutoffMs) {
                        throw new SlimSkipSignal();
                    }
                    const hits = findSlimCandidates(current);
                    if (hits.length === 0) throw new SlimSkipSignal();
                    for (const { field } of hits) {
                        if (!expectedFields.has(field) || !canonicalDeepEqual(current[field], archivedRow[field], 0)) {
                            throw new SlimSkipSignal();
                        }
                    }
                    if (shouldColdArchive && archiveFilePath && !archivedThisRow) {
                        appendArchiveLines([{ row: current, action: 'slim' }]);
                        archivedThisRow = true;
                    }
                    beforeSnap = current;
                    const next = { ...current };
                    for (const { field, originalBytes } of hits) {
                        next[field] = {
                            _compacted: true,
                            compactedAt: now,
                            originalBytes,
                        };
                    }
                    return next;
                };

                try {
                    const updater = useJson ? optimisticJsonUpdate : optimisticUpdate;
                    const updatedRow = await updater(
                        redis,
                        key,
                        mutateSlim,
                        canAtomicWal
                            ? { onMulti: (multi, { before: b, next }) => walMulti(multi, 'slim', key, b, next) }
                            : {}
                    );
                    if (updatedRow !== null) {
                        if (!canAtomicWal) walFile('slim', key, beforeSnap, updatedRow);
                        slimmed++;
                    }
                } catch (e) {
                    if (e && e.isSlimSkip) continue;
                    throw e;
                }
            }
        };

        const budgetedMode = (cursor !== null && cursor !== undefined) || effectiveTimeBudgetMs !== null || effectiveMaxScan !== null;
        let hasMore = false;
        let nextCursor = null;

        if (budgetedMode && typeof redis.sScan === 'function') {
            let scanCursor = (cursor === null || cursor === undefined || cursor === '') ? '0' : String(cursor);
            if (!/^\d{1,20}$/.test(scanCursor) || BigInt(scanCursor) > 18446744073709551615n) {
                throw jsonrpc.INVALID_PARAM(`Invalid compact cursor: ${cursor}`);
            }
            const seenInRun = new Set();
            const seenCursors = new Set([scanCursor]);
            let processedIds = 0;

            while (true) {
                const remainingBudget = effectiveMaxScan !== null ? Math.max(1, effectiveMaxScan - processedIds) : step;
                const scanCount = Math.min(step, remainingBudget);
                const reply = await redis.sScan(indexKey, scanCursor, { COUNT: scanCount });
                const rawMembers = Array.isArray(reply && reply.members) ? reply.members : [];
                const nextScanCursor = String(reply && reply.cursor !== undefined ? reply.cursor : '0');

                const freshSlice = [];
                for (const id of rawMembers) {
                    if (seenInRun.has(id)) continue;
                    seenInRun.add(id);
                    freshSlice.push(id);
                }
                processedIds += freshSlice.length;
                await processSlice(freshSlice);

                scanCursor = nextScanCursor;
                if (scanCursor === '0') {
                    hasMore = false;
                    nextCursor = null;
                    break;
                }
                if (seenCursors.has(scanCursor)) {
                    hasMore = true;
                    nextCursor = scanCursor;
                    break;
                }
                seenCursors.add(scanCursor);
                const hitMaxScan = effectiveMaxScan !== null && processedIds >= effectiveMaxScan;
                const hitTimeBudget = effectiveTimeBudgetMs !== null && (clock.now() - runStartedAt) >= effectiveTimeBudgetMs;
                if (hitMaxScan || hitTimeBudget) {
                    hasMore = true;
                    nextCursor = scanCursor;
                    break;
                }
                await yieldEventLoop();
            }
        } else {
            const ids = await redis.sMembers(indexKey); // SAFE: explicit off-peak maintenance method
            if (!ids || ids.length === 0) {
                return {
                    scanned: 0,
                    archived: 0,
                    evicted: 0,
                    slimmed: 0,
                    skippedActive: 0,
                    dryRun: !!dryRun,
                    hasMore: false,
                    nextCursor: null,
                    archiveFile: null,
                    archivedFile: null,
                };
            }
            const orderedIds = budgetedMode ? [...ids].sort() : ids;
            let startOffset = 0;
            if (budgetedMode && cursor !== null && cursor !== undefined && cursor !== '') {
                const cursorStr = String(cursor);
                if (cursorStr.startsWith('id:')) {
                    const lastId = cursorStr.slice(3);
                    startOffset = orderedIds.findIndex((x) => x > lastId);
                    if (startOffset === -1) startOffset = orderedIds.length;
                } else {
                    const parsedOffset = Number(cursorStr);
                    if (!Number.isInteger(parsedOffset) || parsedOffset < 0) {
                        throw jsonrpc.INVALID_PARAM(`Invalid compact cursor: ${cursor}`);
                    }
                    startOffset = parsedOffset;
                }
            }
            let processedIds = 0;
            for (let start = startOffset; start < orderedIds.length; start += step) {
                const end = effectiveMaxScan !== null
                    ? Math.min(orderedIds.length, start + step, startOffset + effectiveMaxScan)
                    : Math.min(orderedIds.length, start + step);
                const slice = orderedIds.slice(start, end);
                processedIds += slice.length;
                await processSlice(slice);

                const nextPos = end;
                if (nextPos >= orderedIds.length) {
                    hasMore = false;
                    nextCursor = null;
                    break;
                }
                const hitMaxScan = effectiveMaxScan !== null && processedIds >= effectiveMaxScan;
                const hitTimeBudget = effectiveTimeBudgetMs !== null && (clock.now() - runStartedAt) >= effectiveTimeBudgetMs;
                if (hitMaxScan || hitTimeBudget) {
                    hasMore = true;
                    nextCursor = `id:${slice[slice.length - 1]}`;
                    break;
                }
                await yieldEventLoop();
            }
        }

        const archivePathOut = wroteArchive && shouldColdArchive ? archiveFilePath : null;
        return {
            scanned,
            archived,
            evicted: dryRun ? 0 : archived,
            slimmed,
            skippedActive,
            dryRun: !!dryRun,
            hasMore,
            nextCursor,
            archiveFile: archivePathOut,
            archivedFile: archivePathOut,
        };
    };
}

module.exports = { createEntityCompactor, parseStrictNumber };
