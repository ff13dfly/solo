#!/usr/bin/env node
/**
 * check-doc-drift.js — 防止"向导文档"与真实代码漂移的 CI 守护。
 *
 * 背景：docs/reference/overview.md、api/README.md 等文档把大量"产品愿景里的业务服务"
 * (commodity/sale/crm/erp…) 写成像是已存在，新 session/新成员会被误导、空跑很多轮。
 * CLAUDE.md §2 的"真实服务清单"是经核实的入口地图，它必须与 deploy/services.json
 * 严格一致——本脚本就守这一条不变式。
 *
 * 校验项：
 *   1. deploy/services.json 能解析，且每个服务的 path 文件真实存在。
 *   2. CLAUDE.md §2 表格里的服务名集合 == services.json 的服务名集合（双向）。
 *
 * 退出码非 0 即 CI 失败。其余文档(overview 等)只贴 ⚠️ 标签、不强校验——它们
 * 是 aspirational 的，强行对齐会丢失愿景信息。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const errors = [];

// ── 1. services.json 解析 + path 存在性 ───────────────────────────────
const servicesPath = path.join(ROOT, 'deploy/services.json');
let services;
try {
    services = JSON.parse(fs.readFileSync(servicesPath, 'utf8'));
} catch (e) {
    console.error(`❌ 无法解析 deploy/services.json: ${e.message}`);
    process.exit(1);
}
const serviceNames = new Set(services.map(s => s.name));
const servicePort = new Map(services.map(s => [s.name, s.port]));
for (const s of services) {
    if (!fs.existsSync(path.join(ROOT, 'api', s.path))) {
        errors.push(`services.json 的服务 "${s.name}" 指向 api/${s.path}，但该文件不存在`);
    }
}

// ── 2. CLAUDE.md §2 服务清单 + 端口 == services.json ──────────────────
const claudeMd = fs.readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8');
// §2 表格行形如：| **router** | 8600 | 网关 | ... |  （第 1 列服务名，第 2 列端口）
const sectionMatch = claudeMd.match(/## 2\. 真实服务清单[\s\S]*?(?=\n## )/);
const docNames = new Set();
const docPorts = new Map();   // name → 文档里写的端口
if (!sectionMatch) {
    errors.push('CLAUDE.md 找不到 "## 2. 真实服务清单" 小节——向导地图结构被改动，请同步本脚本');
} else {
    const re = /^\|\s*\*\*([a-z][a-z0-9-]*)\*\*\s*\|\s*(\d+)\s*\|/gm;
    let m;
    while ((m = re.exec(sectionMatch[0])) !== null) {
        docNames.add(m[1]);
        docPorts.set(m[1], Number(m[2]));
    }
}

for (const name of serviceNames) {
    if (!docNames.has(name)) errors.push(`服务 "${name}" 在 services.json 中，但 CLAUDE.md §2 表格缺失`);
}
for (const name of docNames) {
    if (!serviceNames.has(name)) errors.push(`CLAUDE.md §2 列了服务 "${name}"，但 services.json 中没有`);
}
// 端口一致性：§2 表格写的端口必须与 services.json 相同（防端口漂移，本轮 api/README 就栽过）
for (const [name, port] of docPorts) {
    const real = servicePort.get(name);
    if (real !== undefined && real !== port) {
        errors.push(`CLAUDE.md §2 中服务 "${name}" 端口写作 ${port}，但 services.json 是 ${real}`);
    }
}

// ── 2.5. config.js 的 portFor 兜底 == services.json 端口（端口单一真源，coherence-debt §5）─────
// services.json 是端口的运行权威（bundle 经 gen-entry 播 global.__SOLO_PORTS__）。但各服务 config.js
// 的 portFor(name, fallback) 兜底在 monolith / 单服务 from-source 启动时是**载荷性**的（那时 __SOLO_PORTS__
// 未播种，fallback 就是实际 listen 端口）。历史上靠手工 + CLAUDE.md §2 一句注释保持一致 —— 这里机器强制其
// === services.json，杜绝"端口第二真源"漂移（改一处忘另一处）。
for (const s of services) {
    const cfgPath = path.join(ROOT, 'api', path.dirname(s.path), 'config.js');
    if (!fs.existsSync(cfgPath)) {
        errors.push(`服务 "${s.name}" 缺 config.js（期望 api/${path.dirname(s.path)}/config.js）——端口兜底无处校验，请同步本脚本`);
        continue;
    }
    const cfgSrc = fs.readFileSync(cfgPath, 'utf8');
    const pm = cfgSrc.match(new RegExp(`portFor\\(\\s*['"]${s.name}['"]\\s*,\\s*(\\d+)\\s*\\)`));
    if (!pm) {
        errors.push(`服务 "${s.name}" 的 config.js 未见 portFor('${s.name}', <port>) 兜底调用——端口单一真源守门失效，请同步本脚本`);
        continue;
    }
    if (Number(pm[1]) !== s.port) {
        errors.push(`端口漂移：${s.name} 的 config.js portFor 兜底写作 ${pm[1]}，但 services.json 是 ${s.port}（coherence-debt §5：端口应以 services.json 为单一真源）`);
    }
}

// ── 3. 红线：每个服务 introspection 声明 ↔ index.js 注册 必须同步 ─────────
// CLAUDE.md §5 把"声明 + 注册必须同步"列为唯一硬约束，但此前无任何机器强制。
// 少一边都是红线：声明未注册 = AI/Portal 看得见却调不通；注册未声明 = 能调用却
// 不被发现。infra 方法（ping/methods/entities）豁免——它们普遍注册，是否进
// introspection 只是惯例差异。这就是"代码即提示词"可信的前提。
const INFRA = new Set(['ping', 'methods', 'entities']);
const REG_RE = /'(ping|methods|entities|[a-z][a-z0-9]*\.[a-z0-9.]+)'\s*:/g;
let devServices = [];
try { devServices = JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy/services.dev.json'), 'utf8')); } catch { /* dev fixtures optional */ }
const introTargets = [...services, ...devServices, { name: 'sample', path: 'sample/index.js' }];
for (const s of introTargets) {
    const introPath = path.join(ROOT, 'api', path.dirname(s.path), 'handlers', 'introspection.js');
    const indexPath = path.join(ROOT, 'api', s.path);
    if (!fs.existsSync(introPath)) continue;   // 无 introspection 的服务（如 router 网关）跳过
    let declaredArr;
    try { declaredArr = require(introPath).map(m => m.name); }
    catch (e) { errors.push(`${s.name}: 无法加载 handlers/introspection.js（${e.message}）`); continue; }
    const declared = new Set(declaredArr);
    const src = fs.readFileSync(indexPath, 'utf8');
    const registered = new Set();
    let mm;
    while ((mm = REG_RE.exec(src)) !== null) registered.add(mm[1]);
    REG_RE.lastIndex = 0;
    for (const name of declaredArr) {
        if (!INFRA.has(name) && !registered.has(name)) {
            errors.push(`红线 [${s.name}]：introspection 声明了 "${name}"，但 index.js 未注册 handler（AI 可见却调不通）`);
        }
    }
    for (const name of registered) {
        if (!INFRA.has(name) && !declared.has(name)) {
            errors.push(`红线 [${s.name}]：index.js 注册了 "${name}"，但 introspection 未声明（可调用却 AI/Portal 不可见）`);
        }
    }
}

// ── 4. 脚手架 README 模板不得硬编码前端 bundle 版本号 ────────────────────
// 前端 tarball 版本钉在 .solo-version 上，由 init.sh 用 {{SOLO_VERSION}} 占位符注入。
// README 里写死 vX.Y.Z.tar.gz 会随版本升级 stale（实际就停在 v1.0.0 而仓库已 v1.1.0）——
// 这与本脚本守的服务清单漂移是同一类问题，同样强制：模板里只能用占位符。
const README_TEMPLATES = [
    'deploy/scaffold/README.portal.md',
    'deploy/scaffold/README.client.md',
];
const HARDCODED_BUNDLE_VERSION = /\.v\d+\.\d+\.\d+\.tar\.gz/;
for (const rel of README_TEMPLATES) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) continue;
    fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
        if (HARDCODED_BUNDLE_VERSION.test(line)) {
            errors.push(`${rel}:${i + 1} 硬编码了前端 bundle 版本（${line.trim()}）——改用 "v{{SOLO_VERSION}}"，由 init.sh 按 .solo-version 注入`);
        }
    });
}

// ── 5. 脚手架契约文档包（docs/）：必须存在，且 workflow / fulfillment 示例对引擎合法 ──
// init.sh 把 docs/{README.md,authoring/{modeling,service,events,workflows,fulfillment}.md,authoring/{workflow,fulfillment}-examples/*.json}
// 下发给每个新项目，让下游 AI/人只凭脚手架就能写出 wire 兼容的服务/事件/workflow/fulfillment。这里守三件事：
//   (a) 文档包还在（README 索引 + 五份编写指南 + 至少一个示例）——别在重构脚手架时漏带；
//   (b) 每个示例对照 orchestrator create()/runner 与 fulfillment lintProfile 的硬规则仍然合法——示例若教错，
//       下游照抄就炸。
const WF_KIT = path.join(ROOT, 'deploy/scaffold/docs/authoring');
const WF_EXAMPLES = path.join(WF_KIT, 'workflow-examples');
const FF_EXAMPLES = path.join(WF_KIT, 'fulfillment-examples');
let wfExampleCount = 0;
let ffExampleCount = 0;
// (a) whole-pack presence: README index + the five engine-aligned authoring guides.
for (const _rel of ['docs/README.md', 'docs/authoring/modeling.md', 'docs/authoring/service.md', 'docs/authoring/events.md', 'docs/authoring/workflows.md', 'docs/authoring/fulfillment.md']) {
    if (!fs.existsSync(path.join(ROOT, 'deploy/scaffold', _rel))) {
        errors.push(`deploy/scaffold/${_rel} 缺失——脚手架契约文档包未下发（init.sh 第 6a 步会复制 docs/）`);
    }
}
if (!fs.existsSync(WF_EXAMPLES)) {
    errors.push('deploy/scaffold/docs/authoring/workflow-examples/ 缺失——至少要带一个可跑示例');
} else {
    const files = fs.readdirSync(WF_EXAMPLES).filter(f => f.endsWith('.json'));
    if (files.length === 0) errors.push('deploy/scaffold/docs/authoring/workflow-examples/ 下没有任何 .json 示例');
    const VAR_ROOTS = new Set(['input', 'config', 'step', 'context']);  // runner.js resolveVariable 只认这四个根
    for (const f of files) {
        const rel = `deploy/scaffold/docs/authoring/workflow-examples/${f}`;
        let wf;
        try { wf = JSON.parse(fs.readFileSync(path.join(WF_EXAMPLES, f), 'utf8')); }
        catch (e) { errors.push(`${rel} 不是合法 JSON：${e.message}`); continue; }
        wfExampleCount++;
        // create() 必填：category / name / desc / steps[]
        for (const k of ['category', 'name', 'desc']) {
            if (!wf[k]) errors.push(`${rel} 缺顶层必填字段 "${k}"（create() 会拒）`);
        }
        if (!Array.isArray(wf.steps) || wf.steps.length === 0) {
            errors.push(`${rel} 的 steps 必须是非空数组`);
            continue;
        }
        for (const st of wf.steps) {
            for (const k of ['id', 'service', 'method']) {
                if (!st[k]) errors.push(`${rel} 某 step 缺 "${k}"（create() 会拒）`);
            }
            if (!st.params || typeof st.params !== 'object') {
                errors.push(`${rel} step "${st.id || '?'}" 的 params 必须是对象`);
            }
            // 头号坑：condition 必须是 JsonLogic 对象，字符串会被 runner 判假
            if ('condition' in st && (typeof st.condition !== 'object' || Array.isArray(st.condition))) {
                errors.push(`${rel} step "${st.id}" 的 condition 必须是 JsonLogic 对象，不能是字符串/数组`);
            }
            // $ 变量根必须 ∈ {input,config,step,context}（防示例教用 $resolved/$consensus）
            for (const v of (JSON.stringify(st.params).match(/"\$[a-zA-Z_]+/g) || [])) {
                const root = v.slice(2);
                if (!VAR_ROOTS.has(root)) {
                    errors.push(`${rel} step "${st.id}" 用了未知变量根 "$${root}"——runner 只认 $input/$config/$step/$context`);
                }
            }
        }
    }
}
if (!fs.existsSync(FF_EXAMPLES)) {
    errors.push('deploy/scaffold/docs/authoring/fulfillment-examples/ 缺失——至少要带一个可跑履约示例');
} else {
    const { lintProfile } = require(path.join(ROOT, 'api/apps/fulfillment/logic/lint.js'));
    const ffFiles = fs.readdirSync(FF_EXAMPLES).filter((f) => f.endsWith('.json'));
    if (ffFiles.length === 0) errors.push('deploy/scaffold/docs/authoring/fulfillment-examples/ 下没有任何 .json 示例');
    for (const f of ffFiles) {
        const rel = `deploy/scaffold/docs/authoring/fulfillment-examples/${f}`;
        let prof;
        try { prof = JSON.parse(fs.readFileSync(path.join(FF_EXAMPLES, f), 'utf8')); }
        catch (e) { errors.push(`${rel} 不是合法 JSON：${e.message}`); continue; }
        ffExampleCount++;
        if (!prof.id || !prof.name) {
            errors.push(`${rel} 缺顶层必填字段 "id" 或 "name"`);
        }
        const lintRes = lintProfile(prof, {}, { checkMethodExistence: false });
        for (const le of lintRes.errors) {
            errors.push(`${rel} 未通过 fulfillment 静态 lint：${le}`);
        }
    }
}

// ── 6. 脚手架下游 skill：solo-service 守门技能必须就位且完整 ──────────────
// init.sh 第 6b 步把 .claude/skills/solo-service/SKILL.md 下发给每个新项目——它是"被执行的契约"：
// 指向 docs/authoring + api/sample，并以 autocheck --static 收口。守三件事，别在重构脚手架时把它掏空：
//   (a) 文件还在且有 frontmatter（name: solo-service + description，否则 Claude Code 不会发现它）；
//   (b) 仍指向 autocheck 门禁（这条没了，skill 就退化成一篇散文，约束失效）；
//   (c) 仍指向 docs/authoring（参考源，下游照着写的依据）。
const SKILL = path.join(ROOT, 'deploy/scaffold/.claude/skills/solo-service/SKILL.md');
if (!fs.existsSync(SKILL)) {
    errors.push('deploy/scaffold/.claude/skills/solo-service/SKILL.md 缺失——下游守门 skill 未下发（init.sh 第 6b 步会复制它）');
} else {
    const s = fs.readFileSync(SKILL, 'utf8');
    if (!/^---[\s\S]*?\nname:\s*solo-service[\s\S]*?\ndescription:\s*\S[\s\S]*?\n---/m.test(s)) {
        errors.push('SKILL.md 的 frontmatter 不完整——必须有 `name: solo-service` + 非空 `description:`（否则 Claude Code 不会发现/触发它）');
    }
    if (!/autocheck/.test(s)) {
        errors.push('SKILL.md 不再提及 autocheck 门禁——skill 退化为散文，约束失效（应保留 `node api/autocheck/checker.js … --static` 这道关）');
    }
    if (!/docs\/authoring/.test(s)) {
        errors.push('SKILL.md 不再指向 docs/authoring——下游失去照着写的参考源');
    }
}

// ── 7. e2e harness 的服务目录 == services.json ────────────────────────
// 为什么守这条：services.json 是服务清单的单一真源，但 e2e/harness/catalog.js 自己
// 抄了一份（端口以它为权威，setup.js 按它设每服务 PORT env）。两边靠人手同步，
// 漏了不会报错——只是那个服务在 full 档里**从不被拉起**，于是它的 e2e 覆盖静默为零。
// 实例：mcp（services.json 自 v1.1.x 就有，2026-08-20 审计时发现 catalog 里一直缺）。
//   (a) services.json 的每个服务都必须在 SERVICES 里，且 path/port 一致；
//   (b) 除 router 外都必须进 PROFILES.full，否则列了也起不来。
// catalog 允许**多出** collection/market —— 它们是仅供内部测试的服务，不在 services.json。
{
    let catalog;
    try {
        catalog = require(path.join(ROOT, 'e2e/harness/catalog.js'));
    } catch (e) {
        errors.push(`e2e/harness/catalog.js 读取失败：${e.message}`);
        catalog = null;
    }
    if (catalog) {
        // catalog 在 require 时对每个 port 加了 E2E_PORT_OFFSET，比对前还原。
        const OFF = catalog.PORT_OFFSET || 0;
        const cat = catalog.SERVICES || {};
        const full = new Set(catalog.PROFILES?.full || []);
        for (const svc of services) {
            const c = cat[svc.name];
            if (!c) {
                errors.push(`e2e/harness/catalog.js 的 SERVICES 缺 "${svc.name}"——services.json 有它，e2e full 档却永远不会拉起它（该服务的 e2e 覆盖为零）`);
                continue;
            }
            if ((c.port - OFF) !== svc.port) {
                errors.push(`e2e catalog 的 "${svc.name}" 端口 ${c.port - OFF} ≠ services.json 的 ${svc.port}`);
            }
            if (c.path !== svc.path) {
                errors.push(`e2e catalog 的 "${svc.name}" path "${c.path}" ≠ services.json 的 "${svc.path}"`);
            }
            if (svc.name !== 'router' && !full.has(svc.name)) {
                errors.push(`e2e catalog 的 PROFILES.full 缺 "${svc.name}"——列进 SERVICES 但没进 full 档，等于不跑`);
            }
        }
    }
}

// ── 8. 红线（CLAUDE.md §8）：前端严禁使用浏览器原生弹窗 alert / confirm / prompt ──
{
    const NATIVE_DIALOG_RE = /\bwindow\.(?:alert|confirm|prompt)\s*\(|(?:^|[^\w$.])(?:alert|prompt)\s*\(|(?:^|[^\w$.])(?<!await\s+)confirm\s*\(\s*(?!\{)/;
    const walkFrontend = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name.startsWith('.')) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                walkFrontend(full);
            } else if (/\.(?:js|jsx|ts|tsx)$/.test(ent.name) && !/\.(?:test|spec)\./.test(ent.name)) {
                const lines = fs.readFileSync(full, 'utf8').split('\n');
                lines.forEach((line, idx) => {
                    const stripped = line.replace(/\/\/.*$/, '').replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '');
                    if (NATIVE_DIALOG_RE.test(stripped)) {
                        const rel = path.relative(ROOT, full);
                        errors.push(`红线 [CLAUDE.md §8] ${rel}:${idx + 1} 检测到原生弹窗调用 (${line.trim()})——请改用应用内 Modal / Toast`);
                    }
                });
            }
        }
    };
    walkFrontend(path.join(ROOT, 'portal'));
    walkFrontend(path.join(ROOT, 'client'));
}

// ── 9. 主仓与脚手架镜像文件必须字节一致（防 deploy/scaffold 双份维护静默漂移） ────
const SCAFFOLD_MIRROR_PAIRS = [
    ['deploy/bot-permits.js', 'deploy/scaffold/bot-permits.js'],
    ['deploy/precheck.sh', 'deploy/scaffold/precheck.sh'],
    ['deploy/seed-bots.js', 'deploy/scaffold/seed-bots.js'],
    ['deploy/wal-rotate.sh', 'deploy/scaffold/wal-rotate.sh'],
    ['e2e/lib/client.js', 'deploy/scaffold/e2e/lib/client.js'],
    ['e2e/lib/context.js', 'deploy/scaffold/e2e/lib/context.js'],
    ['e2e/lib/crypto.js', 'deploy/scaffold/e2e/lib/crypto.js'],
    ['e2e/lib/redis.js', 'deploy/scaffold/e2e/lib/redis.js'],
    ['e2e/lib/verify.js', 'deploy/scaffold/e2e/lib/verify.js'],
    ['e2e/lib/wal.js', 'deploy/scaffold/e2e/lib/wal.js'],
];
for (const [srcRel, dstRel] of SCAFFOLD_MIRROR_PAIRS) {
    const srcAbs = path.join(ROOT, srcRel);
    const dstAbs = path.join(ROOT, dstRel);
    if (!fs.existsSync(srcAbs) || !fs.existsSync(dstAbs)) {
        errors.push(`脚手架镜像对缺失：${srcRel} ↔ ${dstRel}`);
        continue;
    }
    if (!fs.readFileSync(srcAbs).equals(fs.readFileSync(dstAbs))) {
        errors.push(`脚手架漂移：${dstRel} 与主仓 ${srcRel} 内容不一致（请执行 cp ${srcRel} ${dstRel} 同步）`);
    }
}

// ── 10. api/library/*.js ↔ api/library/README.md 必须双向 100% 同步 ────────────
// 防止新增共享原语漏登目录导致下游 AI 以为不存在而重复造轮子，或删模块后留死条目。
{
    const libDir = path.join(ROOT, 'api/library');
    const libReadmePath = path.join(libDir, 'README.md');
    const actualModules = new Set(
        fs.readdirSync(libDir).filter((f) => f.endsWith('.js')),
    );
    const readmeSrc = fs.readFileSync(libReadmePath, 'utf8');
    const catalogSection = readmeSrc.match(/## Library Catalog[\s\S]*?(?=\n## )/);
    if (!catalogSection) {
        errors.push('api/library/README.md 找不到 "## Library Catalog" 小节');
    } else {
        const documentedModules = new Set();
        for (const m of catalogSection[0].matchAll(/^\|\s*`([a-z0-9-]+\.js)`\s*\|/gm)) {
            documentedModules.add(m[1]);
        }
        for (const f of actualModules) {
            if (!documentedModules.has(f)) {
                errors.push(`api/library/${f} 未在 api/library/README.md 的 Library Catalog 表中登记`);
            }
        }
        for (const f of documentedModules) {
            if (!actualModules.has(f)) {
                errors.push(`api/library/README.md 的 Library Catalog 登记了不存在的 "${f}"`);
            }
        }
    }
}

// ── 11. 生产代码 process.env.<VAR> ↔ docs/reference/env-catalog.md 双向同步 ──
// 防止新增隐式安全/运行时开关却无任何文档索引，或删掉已废弃变量后在总表残留死条目。
{
    const envCatalogPath = path.join(ROOT, 'docs/reference/env-catalog.md');
    if (!fs.existsSync(envCatalogPath)) {
        errors.push('docs/reference/env-catalog.md 缺失——生产环境变量总表不存在');
    } else {
        const catalogText = fs.readFileSync(envCatalogPath, 'utf8');
        const documentedVars = new Set(
            [...catalogText.matchAll(/^\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/gm)].map((m) => m[1]),
        );
        // Zero-dependency JS lexical comment stripper handling single/double strings,
        // template literals (with nested `${...}` expressions), and regex literals (`/['"`]/`).
        const REGEX_PRECEDING_KEYWORDS = new Set([
            'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'yield', 'await', 'else',
        ]);
        const stripJsCommentsLexical = (s) => {
            let out = '';
            let i = 0;
            const n = s.length;
            let canStartRegex = true;
            let lastWord = '';
            const templateBraceStack = [];

            const markExprEnd = () => { canStartRegex = false; lastWord = ''; };
            const markOp = () => { canStartRegex = true; lastWord = ''; };

            while (i < n) {
                const ch = s[i];
                const next = i + 1 < n ? s[i + 1] : '';

                // Whitespace
                if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
                    out += ch;
                    i += 1;
                    continue;
                }
                // Line comment
                if (ch === '/' && next === '/') {
                    i += 2;
                    while (i < n && s[i] !== '\n') i += 1;
                    continue;
                }
                // Block comment
                if (ch === '/' && next === '*') {
                    i += 2;
                    while (i < n && !(s[i] === '*' && s[i + 1] === '/')) {
                        if (s[i] === '\n') out += '\n';
                        i += 1;
                    }
                    i += 2;
                    out += ' ';
                    continue;
                }
                // Single or double quoted string
                if (ch === "'" || ch === '"') {
                    const quote = ch;
                    out += ch;
                    i += 1;
                    while (i < n) {
                        const c = s[i];
                        out += c;
                        i += 1;
                        if (c === '\\' && i < n) {
                            out += s[i];
                            i += 1;
                        } else if (c === quote || c === '\n') {
                            break;
                        }
                    }
                    markExprEnd();
                    continue;
                }
                // Template literal start or resume after `${ ... }`
                if (ch === '`' || (ch === '}' && templateBraceStack.length > 0 && templateBraceStack[templateBraceStack.length - 1] === 0)) {
                    if (ch === '}') templateBraceStack.pop();
                    out += ch;
                    i += 1;
                    while (i < n) {
                        const c = s[i];
                        if (c === '\\' && i + 1 < n) {
                            out += c + s[i + 1];
                            i += 2;
                            continue;
                        }
                        if (c === '$' && s[i + 1] === '{') {
                            out += '${';
                            i += 2;
                            templateBraceStack.push(0);
                            markOp();
                            break;
                        }
                        out += c;
                        i += 1;
                        if (c === '`') {
                            markExprEnd();
                            break;
                        }
                    }
                    continue;
                }
                // Regex literal
                if (ch === '/' && (canStartRegex || REGEX_PRECEDING_KEYWORDS.has(lastWord))) {
                    out += ch;
                    i += 1;
                    let inCharClass = false;
                    while (i < n) {
                        const c = s[i];
                        out += c;
                        i += 1;
                        if (c === '\\' && i < n) {
                            out += s[i];
                            i += 1;
                        } else if (c === '[') {
                            inCharClass = true;
                        } else if (c === ']') {
                            inCharClass = false;
                        } else if (c === '/' && !inCharClass) {
                            while (i < n && /[a-z]/i.test(s[i])) {
                                out += s[i];
                                i += 1;
                            }
                            break;
                        } else if (c === '\n') {
                            break;
                        }
                    }
                    markExprEnd();
                    continue;
                }
                // Braces inside `${ ... }`
                if (ch === '{') {
                    if (templateBraceStack.length > 0) {
                        templateBraceStack[templateBraceStack.length - 1] += 1;
                    }
                    out += ch;
                    i += 1;
                    markOp();
                    continue;
                }
                if (ch === '}') {
                    if (templateBraceStack.length > 0) {
                        templateBraceStack[templateBraceStack.length - 1] -= 1;
                    }
                    out += ch;
                    i += 1;
                    markOp();
                    continue;
                }
                // Identifiers / numbers
                if (/[A-Za-z0-9_$]/.test(ch)) {
                    let word = '';
                    while (i < n && /[A-Za-z0-9_$]/.test(s[i])) {
                        word += s[i];
                        i += 1;
                    }
                    out += word;
                    lastWord = word;
                    canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
                    continue;
                }
                // Closing parens/brackets end an expression; other punctuators allow regex
                out += ch;
                i += 1;
                if (ch === ')' || ch === ']') {
                    markExprEnd();
                } else {
                    markOp();
                }
            }
            return out;
        };
        const foundVars = new Map();
        const ENV_ACCESS_RE = /(?:process\.env(?:\.([A-Z][A-Z0-9_]*)|\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\])|\bintFromEnv\(\s*['"]([A-Z][A-Z0-9_]*)['"])/g;
        const scanFile = (absPath) => {
            const code = stripJsCommentsLexical(fs.readFileSync(absPath, 'utf8'));
            for (const m of code.matchAll(ENV_ACCESS_RE)) {
                const varName = m[1] || m[2] || m[3];
                if (varName && !foundVars.has(varName)) {
                    foundVars.set(varName, path.relative(ROOT, absPath));
                }
            }
        };
        const walkProd = (dir) => {
            if (!fs.existsSync(dir)) return;
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                if (['node_modules', 'publish', 'dist', 'tests', 'collection', 'market'].includes(ent.name)) continue;
                const full = path.join(dir, ent.name);
                if (ent.isDirectory()) walk(full);
                else if (ent.name.endsWith('.js') && !ent.name.endsWith('.test.js')) scanFile(full);
            }
            function walk(d) { walkProd(d); }
        };
        for (const sub of ['router', 'library', 'core', 'apps']) {
            walkProd(path.join(ROOT, 'api', sub));
        }
        if (fs.existsSync(path.join(ROOT, 'api/monolith-entry.js'))) {
            scanFile(path.join(ROOT, 'api/monolith-entry.js'));
        }
        if (fs.existsSync(path.join(ROOT, 'deploy/gen-entry.js'))) {
            scanFile(path.join(ROOT, 'deploy/gen-entry.js'));
        }
        for (const [varName, where] of foundVars) {
            if (!documentedVars.has(varName)) {
                errors.push(`未登记的生产环境变量 "${varName}"（首次见于 ${where}）——请同步补充至 docs/reference/env-catalog.md`);
            }
        }
        for (const docVar of documentedVars) {
            if (!foundVars.has(docVar)) {
                errors.push(`docs/reference/env-catalog.md 登记了生产代码中未出现的残留环境变量 "${docVar}"——请移除或核实`);
            }
        }
    }
}

// ── 报告 ──────────────────────────────────────────────────────────────
if (errors.length) {
    console.error('❌ 文档漂移检查未通过：\n' + errors.map(e => `   • ${e}`).join('\n'));
    console.error('\n修复：更新 CLAUDE.md §2 表格 / deploy/services.json，或同步 introspection 声明 ↔ index.js 注册。');
    process.exit(1);
}
console.log(`✅ 文档漂移检查通过：CLAUDE.md §2 ↔ services.json（${serviceNames.size} 服务 + 端口）+ config.js portFor 兜底 ↔ services.json 端口一致（端口单一真源）+ 各服务 introspection ↔ index 注册一致 + 脚手架 README 无硬编码 bundle 版本 + 契约文档包就位（docs/README + authoring/{modeling,service,events,workflows,fulfillment}.md + ${wfExampleCount} workflow 示例 + ${ffExampleCount} fulfillment 示例，引擎合法）+ 下游守门 skill 就位（solo-service，含 autocheck 门禁）+ e2e harness catalog ↔ services.json（服务清单不漏、端口/path 一致、全部进 full 档）+ 前端无原生弹窗调用（CLAUDE.md §8）。`);
