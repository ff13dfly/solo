/**
 * 模块: 软删除一致性检查 (Soft-Delete Consistency Check)
 * 检测目标：确保 logic 层中的 softDelete 配置与 handlers/entities.js 中的声明一致
 * 
 * 规则：
 * 1. 扫描 logic/*.js，提取 Entity Factory 的 softDelete 配置。
 * 2. 检查 handlers/entities.js 中对应实体是否显式声明了 softDelete: true/false。
 * 3. 如果 logic 开启了软删除但 entities 未声明 -> ERROR (Missing Metadata)
 * 4. 如果 entities 声明了软删除但 logic 未开启 -> CRITICAL ERROR (False Promise)
 * 5. 软删实体 + 大载荷字段（introspection 参数 maxLength >= 100KB）-> WARNING (载荷泄漏)
 * 6. EntityFactory 托管的大载荷实体（maxLength >= 100KB）或配了 retention 的增长型实体，
 *    其 *.list 方法未声明 cursor 分页参数 -> WARNING（防万级全表 offset 扫描阻塞事件循环）
 *
 * 规则 5 的来历：docs/feedback/done/soft-delete-keeps-large-payloads.md（steward，2026-09-20）。
 * softDelete 只改 status，载荷一字不动——实测：85 条已软删记录占 10.39MB（81%），
 * 硬删后整库 44.64MB → 24.03MB。框架/文档/autocheck 三处原本只盯索引一致性，
 * 载荷这一维一个字都没有。这条规则不改行为，只把它变成写代码时就要
 * 显式回答的一个问题（而不是删了一个月后盘点才发现）。
 */

// 大载荷阈值：100KB。来源同上篇反馈的建议 ⑤。定在这个量级而不更低，
// 是为保住【零误报成本】——真需要软删大字段的，注释一句即可；
// 调到几十 KB 会把正常的文本字段扫进来，规则一旦吵就会被忽略。
const LARGE_PAYLOAD_BYTES = 100000;

const fs = require('fs');
const path = require('path');

function stripJsComments(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function extractFactoryBlocks(code) {
    const blocks = [];
    const callRe = /\b(?:createEntityFactor(?:y)?|createEntity|EntityFactory)\s*\(/g;
    let m;
    while ((m = callRe.exec(code)) !== null) {
        let depth = 1;
        let idx = m.index + m[0].length;
        while (idx < code.length && depth > 0) {
            const ch = code[idx];
            if (ch === '(') depth += 1;
            else if (ch === ')') depth -= 1;
            idx += 1;
        }
        blocks.push(code.slice(m.index, idx));
    }
    return blocks;
}

function check(servicePath, results) {
    const logicDir = path.join(servicePath, 'logic');
    const entitiesPath = path.join(servicePath, 'handlers/entities.js');

    if (!fs.existsSync(logicDir)) {
        return;
    }

    // 1. 加载实体定义（缺失时仍允许规则 6 扫描 EntityFactory + introspection）
    let entities = {};
    if (fs.existsSync(entitiesPath)) {
        try {
            delete require.cache[require.resolve(entitiesPath)];
            entities = require(entitiesPath) || {};
        } catch (err) {
            // entities-definition.js 会处理语法错误，这里跳过
            entities = {};
        }
    }

    // 2. 扫描 logic 文件（按每次 EntityFactory 调用独立提取，支持单文件多实体与注释剥离）
    const files = fs.readdirSync(logicDir).filter(f => f.endsWith('.js'));
    const logicConfig = {}; // { entityName: { softDelete: boolean, hasRetention: boolean, file: string } }

    files.forEach(file => {
        const raw = fs.readFileSync(path.join(logicDir, file), 'utf-8');
        const stripped = stripJsComments(raw);
        const blocks = extractFactoryBlocks(stripped);

        blocks.forEach(block => {
            const entityMatch = block.match(/entityName\s*:\s*['"]([^'"]+)['"]/);
            if (!entityMatch) return;
            const name = entityMatch[1];
            const softDeleteMatch = block.match(/softDelete\s*:\s*(true|false)/);
            const isSoftDelete = softDeleteMatch ? softDeleteMatch[1] === 'true' : false;
            const retMatch = block.match(/\bretention\s*:\s*([^,}\n]+)/);
            const retVal = retMatch ? retMatch[1].trim() : '';
            const hasRetention = Boolean(retVal && !['null', 'false', 'undefined'].includes(retVal));
            logicConfig[name] = { softDelete: isSoftDelete, hasRetention, file };
        });
    });

    // 3. 执行交叉比对
    Object.keys(logicConfig).forEach(name => {
        const logic = logicConfig[name];
        const entityDef = entities[name];

        if (!entityDef) return; // 实体未在定义中（可能是内部实体）

        const metaSoftDelete = entityDef.softDelete === true;

        if (logic.softDelete && !metaSoftDelete) {
            results.errors.push(`❌ [一致性] 实体 "${name}" (logic/${logic.file}) 开启了软删除，但 handlers/entities.js 中未声明 "softDelete: true" (将导致 Portal 隐藏回收站)`);
        } else if (!logic.softDelete && metaSoftDelete) {
            results.errors.push(`❌ [一致性] 实体 "${name}" 在 handlers/entities.js 中声明了软删除，但 logic/${logic.file} 实际为物理删除 (严重：会导致 UI 误导并丢数据)`);
        } else if (logic.softDelete && metaSoftDelete) {
            results.passed.push(`✅ [一致性] 实体 "${name}" 的软删除配置在 Logic 与 Metadata 间同步`);
        }
    });

    // 4. 规则 5：软删实体带大载荷字段 -> WARNING
    //    判据落在 introspection 的参数 maxLength 上，不是 entities.js：
    //    entities.js 的字段 schema 只有 type/description/required/format，没有长度维；
    //    实际的上限声明在方法参数里（steward 那个 400000 就是）。
    //    方法名按 {service}.{entity}.{action} 拆出实体段（CLAUDE.md §5 命名约定）。
    const softDeleted = new Set();
    const retentionEntities = new Set();
    Object.keys(logicConfig).forEach((n) => {
        if (logicConfig[n].softDelete) softDeleted.add(n);
        if (logicConfig[n].hasRetention) retentionEntities.add(n);
    });
    Object.keys(entities).forEach((n) => { if (entities[n] && entities[n].softDelete === true) softDeleted.add(n); });

    const introPath = path.join(servicePath, 'handlers/introspection.js');
    let methods = null;
    if (fs.existsSync(introPath)) {
        try {
            delete require.cache[require.resolve(introPath)];
            methods = require(introPath);
        } catch (err) {
            methods = null;   // 语法错由 introspection.js 规则报，这里跳过
        }
    }

    if (softDeleted.size > 0 && Array.isArray(methods)) {
        const hits = [];   // 按 实体+字段 去重：同一字段常在 create/update 重复出现
        const seen = new Set();
        methods.forEach((m) => {
            if (!m || !m.name || !Array.isArray(m.params)) return;
            const seg = m.name.split('.');
            if (seg.length < 3) return;                 // ping/methods/entities 等系统方法
            const entity = seg[1];
            if (!softDeleted.has(entity)) return;
            m.params.forEach((p) => {
                if (!p || typeof p.maxLength !== 'number') return;
                if (p.maxLength < LARGE_PAYLOAD_BYTES) return;
                const k = entity + '.' + p.name;
                if (seen.has(k)) return;
                seen.add(k);
                hits.push({ entity, field: p.name, max: p.maxLength });
            });
        });

        hits.forEach((h) => {
            results.warnings.push(
                `⚠️ [载荷] 实体 "${h.entity}" 开了软删，但字段 "${h.field}" 上限 ${h.max} 字节` +
                `（≥${LARGE_PAYLOAD_BYTES}）——softDelete 只改 status，这份载荷删后照样占内存、照样进备份包。` +
                `请确认清理路径：真要可恢复就保持现状并注明，否则该走 entity.destroy() 硬删` +
                `（见 docs/authoring/service.md 软删一节第 (c) 条）`
            );
        });

        if (hits.length === 0) {
            results.passed.push(`✅ [载荷] 软删实体未发现 ≥${LARGE_PAYLOAD_BYTES} 字节的载荷字段`);
        }
    }

    // 5. 规则 6：EntityFactory 托管的大载荷实体（任一参数 maxLength >= 100KB）或配置了 retention 的增长型实体，
    //    其 *.list 方法未声明 cursor 分页参数 -> 非阻断 WARNING（防万级全表 offset 扫描阻塞事件循环）。
    //    仅覆盖 logicConfig 中真实使用 library/entity 的实体，避免误报自定义 ZSET/OSS 实体（如 storage.asset）。
    const factoryEntities = new Set(Object.keys(logicConfig));
    if (Array.isArray(methods) && factoryEntities.size > 0) {
        const matchEntity = (seg) => {
            if (seg.length === 3 && factoryEntities.has(seg[1])) return seg[1];
            if (seg.length === 4) {
                const joinedUnder = `${seg[1]}_${seg[2]}`;
                if (factoryEntities.has(joinedUnder)) return joinedUnder;
                const joinedDot = `${seg[1]}.${seg[2]}`;
                if (factoryEntities.has(joinedDot)) return joinedDot;
                if (factoryEntities.has(seg[1])) return seg[1];
            }
            return null;
        };

        const heavyEntities = new Set(retentionEntities);
        methods.forEach((m) => {
            if (!m || !m.name || !Array.isArray(m.params)) return;
            const seg = m.name.split('.');
            if (seg.length < 3 || seg.length > 4) return;
            const entity = matchEntity(seg);
            if (!entity) return;
            if (m.params.some((p) => p && typeof p.maxLength === 'number' && p.maxLength >= LARGE_PAYLOAD_BYTES)) {
                heavyEntities.add(entity);
            }
        });

        if (heavyEntities.size > 0) {
            methods.forEach((m) => {
                if (!m || !m.name) return;
                const seg = m.name.split('.');
                if (seg.length < 3 || seg.length > 4 || seg[seg.length - 1] !== 'list') return;
                const entity = matchEntity(seg);
                if (!entity || !heavyEntities.has(entity)) return;
                if (typeof m.description === 'string' && m.description.includes('有意不分页')) return;
                const params = Array.isArray(m.params) ? m.params : [];
                const hasCursor = params.some((p) => p && p.name === 'cursor');
                if (!hasCursor) {
                    results.warnings.push(
                        `⚠️ [分页] 实体 "${entity}" 含大载荷字段（≥${LARGE_PAYLOAD_BYTES}B）或配置了 retention，` +
                        `但 "${m.name}" 未声明 cursor 分页参数——全表 offset 扫描在万级数据下易阻塞事件循环，` +
                        `建议声明 cursor 参数并迁移至 entity.list({ cursor, limit })（见 docs/authoring/service.md §6.5）`
                    );
                }
            });
        }
    }
}

module.exports = { check };
