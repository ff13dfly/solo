/**
 * Hermetic test for autocheck static rule:
 * Large-payload (>=100KB) or retention-configured entities whose *.list method
 * omits `cursor` pagination emit a non-blocking ⚠️ [分页] warning.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const softDeleteCheck = require('../static/soft-delete-check');

function makeTempService({ logicCode, entitiesObj, introspectionArr }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-autocheck-cursor-'));
    fs.mkdirSync(path.join(dir, 'logic'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'handlers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'logic', 'run.js'), logicCode, 'utf8');
    fs.writeFileSync(path.join(dir, 'handlers', 'entities.js'), `module.exports = ${JSON.stringify(entitiesObj, null, 2)};\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'handlers', 'introspection.js'), `module.exports = ${JSON.stringify(introspectionArr, null, 2)};\n`, 'utf8');
    return dir;
}

describe('autocheck soft-delete-check — large-payload / retention cursor pagination warning', () => {
    const dirs = [];
    afterAll(() => {
        for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    });

    test('warns when an entity with retention or >=100KB payload lacks cursor param on *.list', () => {
        const dir = makeTempService({
            logicCode: `
                const createEntity = require('../../../library/entity');
                module.exports = (redis) => createEntity(redis, {
                    serviceName: 'steward',
                    entityName: 'run',
                    retention: { ttlDays: 30 },
                });
            `,
            entitiesObj: { run: { softDelete: false } },
            introspectionArr: [
                {
                    name: 'steward.run.create',
                    params: [{ name: 'trace', type: 'string', maxLength: 400000 }],
                },
                {
                    name: 'steward.run.list',
                    description: 'List runs',
                    params: [
                        { name: 'limit', type: 'number' },
                        { name: 'offset', type: 'number' },
                    ],
                },
            ],
        });
        dirs.push(dir);

        const results = { passed: [], warnings: [], errors: [] };
        softDeleteCheck.check(dir, results);

        expect(results.errors).toEqual([]);
        expect(results.warnings.some((w) => w.includes('[分页]') && w.includes('steward.run.list'))).toBe(true);
    });

    test('no warning when *.list declares cursor param', () => {
        const dir = makeTempService({
            logicCode: `
                const createEntity = require('../../../library/entity');
                module.exports = (redis) => createEntity(redis, {
                    serviceName: 'steward',
                    entityName: 'run',
                    retention: { ttlDays: 30 },
                });
            `,
            entitiesObj: { run: { softDelete: false } },
            introspectionArr: [
                {
                    name: 'steward.run.create',
                    params: [{ name: 'trace', type: 'string', maxLength: 400000 }],
                },
                {
                    name: 'steward.run.list',
                    description: 'List runs',
                    params: [
                        { name: 'limit', type: 'number' },
                        { name: 'cursor', type: 'string', maxLength: 64 },
                    ],
                },
            ],
        });
        dirs.push(dir);

        const results = { passed: [], warnings: [], errors: [] };
        softDeleteCheck.check(dir, results);

        expect(results.errors).toEqual([]);
        expect(results.warnings.some((w) => w.includes('[分页]'))).toBe(false);
    });

    test('run-2 B-P1-3: non-EntityFactory service (like storage.asset) does not false-positive; commented retention ignored; EntityFactory alias caught', () => {
        // 1. Custom non-EntityFactory logic (like storage/logic/asset.js) MUST NOT trigger [分页] warning
        const customDir = makeTempService({
            logicCode: `module.exports = (redis) => ({ async list() { return { items: [] }; } });`,
            entitiesObj: { asset: { softDelete: false } },
            introspectionArr: [
                { name: 'storage.asset.upload', params: [{ name: 'file', type: 'string', maxLength: 5242880 }] },
                { name: 'storage.asset.list', description: 'List assets', params: [{ name: 'limit', type: 'number' }] },
            ],
        });
        dirs.push(customDir);
        const rCustom = { passed: [], warnings: [], errors: [] };
        softDeleteCheck.check(customDir, rCustom);
        expect(rCustom.warnings.some((w) => w.includes('[分页]'))).toBe(false);

        // 2. EntityFactory alias + param-less *.list IS caught, while commented retention is ignored
        const aliasDir = makeTempService({
            logicCode: `
                const EntityFactory = require('../../../library/entity');
                module.exports = (redis) => {
                    // retention: { ttlDays: 99 }
                    const small = EntityFactory(redis, { serviceName: 'gw', entityName: 'small' });
                    const big = EntityFactory(redis, { serviceName: 'gw', entityName: 'delivery', retention: { ttlDays: 30 } });
                    return { small, big };
                };
            `,
            entitiesObj: { small: { softDelete: false }, delivery: { softDelete: false } },
            introspectionArr: [
                { name: 'gw.small.list', description: 'List small' },
                { name: 'gw.delivery.list', description: 'List deliveries' },
            ],
        });
        dirs.push(aliasDir);
        const rAlias = { passed: [], warnings: [], errors: [] };
        softDeleteCheck.check(aliasDir, rAlias);
        expect(rAlias.warnings.some((w) => w.includes('gw.delivery.list'))).toBe(true);
        expect(rAlias.warnings.some((w) => w.includes('gw.small.list'))).toBe(false);
    });
});
