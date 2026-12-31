/**
 * storage.asset authorization matrix — principal × visibility × method.
 *
 * @why The v1.4.3 feedback found `list()` was the ONE method missing `isSystemBot(ctx)`
 *      while get/resolve/delete/reap all had it: per-method tests each looked right on
 *      their own, nobody compared them. This suite pins two things for every principal
 *      class at once:
 *        1. an explicit expected-access table (read / delete / reap), and
 *        2. SYMMETRY — every read path (get, resolve, list on the indexed fast path,
 *           list on the pre-migration legacy path, keyword list) must agree with each
 *           other for the same principal and asset. A new path or a new principal class
 *           that only some methods understand fails here.
 */
jest.mock('worker_threads', () => {
    const { EventEmitter } = require('events');
    const crypto = require('crypto');
    class FakeWorker extends EventEmitter {
        postMessage({ taskId, type, payload }) {
            if (type === 'HASH') {
                const sha256 = crypto.createHash('sha256').update(payload.buffer).digest('hex');
                setImmediate(() => this.emit('message', { taskId, type: 'HASH_RESULT', payload: { sha256 } }));
            } else {
                setImmediate(() => this.emit('message', { taskId, type: 'ERROR', payload: `unsupported ${type}` }));
            }
        }
    }
    return { Worker: FakeWorker };
});

process.env.CLOCK_TEST_MODE = 'true'; // must precede the first require of library/clock

const createAssetLogic = require('../logic/asset');
const clock = require('../../../library/clock');
const { makeFakeRedis } = require('./utils/fake-redis');

const testConfig = {
    serviceName: 'storage-test',
    idLengths: { asset: 8 },
    redis: {
        assetPrefix: 'STORAGE:ASSET:',
        sha256Prefix: 'STORAGE:SHA256:',
        assetIdSortedSet: 'STORAGE:ASSETS:SORTED',
        assetByOwnerPrefix: 'STORAGE:ASSETS:BY_OWNER:',
        assetPublicSortedSet: 'STORAGE:ASSETS:PUBLIC',
        assetInternalSortedSet: 'STORAGE:ASSETS:INTERNAL',
        assetVisibilityIndexReadyKey: 'STORAGE:ASSETS:VISIBILITY_INDEX_READY',
        sha256RefcountPrefix: 'STORAGE:SHA256:REFCOUNT:',
    },
    storage: { thumbnails: { mode: 'off' }, defaultVisibility: 'internal' },
    thumbnails: { sizes: {} },
};

function makeFakeStore() {
    const objects = new Map();
    return {
        async put(key, buf) { objects.set(key, buf); },
        async get(key) { return { content: objects.get(key) }; },
        async exists(key) { return objects.has(key); },
        async deleteMany(keys) { keys.forEach((k) => objects.delete(k)); },
        resolveUrl: (key) => `http://oss.local/${key}`,
    };
}

const OWNER_UID = 'uid-alice';
const DELEGATE_UID = 'uid-dave';
const b64 = (s) => Buffer.from(s).toString('base64');

// ── Principal classes ──────────────────────────────────────────────────────────────────
// read: which visibilities this principal may read (asset owned by OWNER_UID).
// del:  may delete OWNER_UID's assets.   reap: may run the TTL sweeper.
const PRINCIPALS = {
    admin:               { ctx: { user: 'uid-root', permit: 'admin' },                                         read: ['private', 'internal', 'public'], del: true,  reap: true },
    systemBot:           { ctx: { user: 'system.steward', permit: 'user' },                                    read: ['private', 'internal', 'public'], del: true,  reap: true },
    owner:               { ctx: { user: OWNER_UID, permit: 'user' },                                           read: ['private', 'internal', 'public'], del: true,  reap: false },
    otherUser:           { ctx: { user: 'uid-bob', permit: 'user' },                                           read: ['internal', 'public'],            del: false, reap: false },
    bareSystemPrefix:    { ctx: { user: 'system.', permit: 'user' },                                           read: ['internal', 'public'],            del: false, reap: false },
    anonymous:           { ctx: { user: null, permit: null },                                                  read: ['public'],                        del: false, reap: false },
    guest:               { ctx: { user: 'guest', permit: 'user' },                                             read: ['public'],                        del: false, reap: false },
    scopedOwner:         { ctx: { user: 'integrator.x', permit: 'user', owner: { field: 'owner', value: OWNER_UID } },                 read: ['private', 'internal', 'public'], del: true,  reap: false },
    scopedMultiOwner:    { ctx: { user: 'integrator.x', permit: 'user', owner: { field: 'owner', values: ['uid-carol', OWNER_UID] } }, read: ['private', 'internal', 'public'], del: true,  reap: false },
    scopedOther:         { ctx: { user: 'integrator.x', permit: 'user', owner: { field: 'owner', value: 'uid-carol' } },               read: ['public'],                        del: false, reap: false },
    scopedEmptyOwner:    { ctx: { user: 'integrator.x', permit: 'user', owner: { field: 'owner', values: [] } },                       read: ['public'],                        del: false, reap: false },
    // $owner scoping must strip elevated roles: an admin/system session carrying a $owner
    // constraint is an external tenant, not a superuser.
    scopedAdmin:         { ctx: { user: 'uid-root', permit: 'admin', owner: { field: 'owner', value: 'uid-carol' } },                 read: ['public'],                        del: false, reap: false },
    scopedSystemBot:     { ctx: { user: 'system.steward', permit: 'user', owner: { field: 'owner', value: 'uid-carol' } },            read: ['public'],                        del: false, reap: false },
    // delegateDelete grants delete WITHOUT read (e.g. a cleanup worker for someone else's
    // private temp files) — the one sanctioned exception to "delete implies read".
    delegate:            { ctx: { user: DELEGATE_UID, permit: 'user' },                                        read: ['internal', 'public'],            del: true,  reap: false, delegated: true },
    scopedDelegate:      { ctx: { user: 'integrator.x', permit: 'user', owner: { field: 'owner', value: DELEGATE_UID } },              read: ['public'],                        del: true,  reap: false, delegated: true },
};
// NOTE: `systemBot` locks in that ANY unscoped `system.*` principal reads/deletes private
// assets (SYSTEM_BOT_RE). That is only safe while the Router never issues `system.*` names to
// human or self-registered principals — keep that invariant in core/user (reserved names).

const VISIBILITIES = ['private', 'internal', 'public'];

async function seed({ indexReady }) {
    const redis = makeFakeRedis();
    const asset = createAssetLogic(redis, testConfig, makeFakeStore());
    const ownerCtx = PRINCIPALS.owner.ctx;
    const ids = {};
    for (const vis of VISIBILITIES) {
        ids[vis] = (await asset.upload({ file: b64(`matrix-${vis}`), filename: `${vis}.txt`, visibility: vis, delegateDelete: DELEGATE_UID }, ownerCtx)).id;
    }
    if (indexReady) await redis.set(testConfig.redis.assetVisibilityIndexReadyKey, '1');
    else await redis.del(testConfig.redis.assetVisibilityIndexReadyKey);
    return { asset, redis, ids };
}

async function canGet(asset, id, ctx) {
    try { await asset.get({ id }, ctx); return true; } catch (e) {
        if (e && (e.code === -32005 || e.code === -32002)) return false;
        throw e;
    }
}

async function canResolve(asset, id, ctx) {
    try { await asset.resolve({ id }, ctx); return true; } catch (e) {
        if (e && (e.code === -32005 || e.code === -32002)) return false;
        throw e;
    }
}

async function listedIds(asset, ctx, params = {}) {
    const { items } = await asset.list({ limit: 100, ...params }, ctx);
    return new Set(items.map((i) => i.id));
}

describe.each(Object.keys(PRINCIPALS))('storage.asset authorization matrix — %s', (name) => {
    const p = PRINCIPALS[name];

    test.each([
        ['indexed list path', true],
        ['legacy (pre-migration) list path', false],
    ])('read access matches the table and every read path agrees (%s)', async (_label, indexReady) => {
        const { asset, ids } = await seed({ indexReady });
        const listed = await listedIds(asset, p.ctx);

        for (const vis of VISIBILITIES) {
            const id = ids[vis];
            const expected = p.read.includes(vis);
            const observed = {
                get: await canGet(asset, id, p.ctx),
                resolve: await canResolve(asset, id, p.ctx),
                list: listed.has(id),
                keyword: (await listedIds(asset, p.ctx, { keyword: id })).has(id),
            };
            // Wrap with context so a failure names the exact cell.
            expect({ principal: name, vis, ...observed }).toEqual({
                principal: name, vis, get: expected, resolve: expected, list: expected, keyword: expected,
            });
        }
    });

    test.each(VISIBILITIES)('delete access matches the table (%s asset)', async (vis) => {
        const { asset, ids } = await seed({ indexReady: true });
        let allowed;
        try {
            await asset.delete({ id: ids[vis] }, p.ctx);
            allowed = true;
        } catch (e) {
            if (!e || e.code !== -32005) throw e;
            allowed = false;
        }
        expect({ principal: name, vis, delete: allowed }).toEqual({ principal: name, vis, delete: p.del });
        // A permitted delete must also have been a permitted read — except an explicit
        // delegateDelete grant, which is delete-only by design.
        if (allowed && !p.delegated) expect(p.read).toContain(vis);
    });

    test('reap access matches the table', async () => {
        const { asset } = await seed({ indexReady: true });
        let allowed;
        try {
            await asset.reap({ limit: 10 }, p.ctx);
            allowed = true;
        } catch (e) {
            if (!e || e.code !== -32003) throw e;
            allowed = false;
        }
        expect({ principal: name, reap: allowed }).toEqual({ principal: name, reap: p.reap });
    });
});

describe('expired assets are invisible to every principal on every read path', () => {
    afterEach(() => clock.reset());

    test.each([true, false])('indexReady=%s', async (indexReady) => {
        clock.freeze();
        const redis = makeFakeRedis();
        const asset = createAssetLogic(redis, testConfig, makeFakeStore());
        const { id } = await asset.upload({ file: b64('ttl-asset'), visibility: 'public', ttlSec: 60 }, PRINCIPALS.owner.ctx);
        if (indexReady) await redis.set(testConfig.redis.assetVisibilityIndexReadyKey, '1');
        clock.fastForward(120 * 1000);

        for (const [name, p] of Object.entries(PRINCIPALS)) {
            const observed = {
                list: (await listedIds(asset, p.ctx)).has(id),
                keyword: (await listedIds(asset, p.ctx, { keyword: id })).has(id),
            };
            expect({ principal: name, ...observed }).toEqual({ principal: name, list: false, keyword: false });
        }
        // get last: an expired get triggers background cleanup of the record.
        await expect(asset.get({ id }, PRINCIPALS.admin.ctx)).rejects.toMatchObject({ code: -32002 });
    });
});
