/**
 * Hermetic tests for local-oss-server HTTP caching (ETag / Last-Modified /
 * Cache-Control / 304), server-side thumbnail cache + single-flight + invalidation
 * + bounded eviction, and alpha-channel / format / chained quality support.
 *
 * Feedback: docs/feedback/2026-12-17-local-oss-image-process-cache-and-alpha.md
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

let sharp;
try { sharp = require('sharp'); } catch (_) { sharp = null; }

const { createLocalOssServer, parseProcessSpec } = require('../oss/local-oss-server');
const { createLocalDriver } = require('../oss/driver-local');
const keying = require('../oss/keying');

const sha = (d) => crypto.createHash('sha256').update(d).digest('hex');

function httpReq(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const req = http.request(u, { method, headers }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

describe('local-oss-server — HTTP cache headers, 304, thumb cache & alpha PNG', () => {
    let ROOT;
    let pubServer;
    let privServer;
    let pubPort;
    let privPort;
    let pubStore;
    let privStore;
    const SECRET = 'local-oss-cache-test-secret';

    beforeAll(async () => {
        ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-localoss-cache-'));
        pubServer = createLocalOssServer({
            root: ROOT,
            secret: SECRET,
            bucket: 'solo',
            publicRead: true,
            thumbCacheMaxBytes: 512 * 1024,
            thumbCacheMaxEntries: 10,
            thumbCacheTouchIntervalMs: 0,
        });
        pubPort = await pubServer.listen(0);
        pubStore = createLocalDriver({
            endpoint: `http://127.0.0.1:${pubPort}`,
            bucket: 'solo',
            secret: SECRET,
            publicBase: `http://127.0.0.1:${pubPort}/solo`,
        });

        privServer = createLocalOssServer({
            root: ROOT,
            secret: SECRET,
            bucket: 'solo',
            publicRead: false,
        });
        privPort = await privServer.listen(0);
        privStore = createLocalDriver({
            endpoint: `http://127.0.0.1:${privPort}`,
            bucket: 'solo',
            secret: SECRET,
            signedUrlTtl: 120,
        });
    });

    afterAll(async () => {
        if (pubServer) await pubServer.close();
        if (privServer) await privServer.close();
        if (ROOT) fs.rmSync(ROOT, { recursive: true, force: true });
    });

    test('Problem A: public unsigned GET returns ETag, Last-Modified, immutable Cache-Control and 304 on If-None-Match', async () => {
        const key = keying.keyFor(sha('cache-pub-1'), '.txt');
        await pubStore.put(key, Buffer.from('immutable-bytes'), {
            contentType: 'text/plain',
            meta: { visibility: 'public' },
        });

        const url = pubStore.publicUrl(key);
        const r1 = await httpReq(url);
        expect(r1.status).toBe(200);
        expect(r1.headers['etag']).toBeTruthy();
        expect(r1.headers['last-modified']).toBeTruthy();
        expect(r1.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(Number(r1.headers['content-length'])).toBe(15);

        // Conditional GET with matching ETag returns 304 and empty body
        const r2 = await httpReq(url, { headers: { 'If-None-Match': r1.headers['etag'] } });
        expect(r2.status).toBe(304);
        expect(r2.body.length).toBe(0);
        expect(r2.headers['etag']).toBe(r1.headers['etag']);
        expect(r2.headers['cache-control']).toBe('public, max-age=31536000, immutable');

        // Multi-ETag / weak ETag match also yields 304
        const r3 = await httpReq(url, { headers: { 'If-None-Match': `"other", W/${r1.headers['etag']}` } });
        expect(r3.status).toBe(304);

        // Non-matching ETag returns 200 with full body
        const r4 = await httpReq(url, { headers: { 'If-None-Match': '"mismatch"' } });
        expect(r4.status).toBe(200);
        expect(r4.body.toString()).toBe('immutable-bytes');
    });

    test('Problem A security: private/signed GET emits private Cache-Control (never public) and rejects unauthenticated If-None-Match', async () => {
        const key = keying.keyFor(sha('cache-priv-1'), '.txt');
        await privStore.put(key, Buffer.from('secret-bytes'), {
            contentType: 'text/plain',
            meta: { visibility: 'private' },
        });

        const signed = privStore.presignGet(key, { expires: 90 });
        const r1 = await httpReq(signed);
        expect(r1.status).toBe(200);
        expect(r1.headers['etag']).toBeTruthy();
        expect(r1.headers['cache-control']).toMatch(/^private,\s*max-age=\d+$/);
        const maxAge = Number(r1.headers['cache-control'].match(/max-age=(\d+)/)[1]);
        expect(maxAge).toBeLessThanOrEqual(90);

        // Authenticated 304 works
        const r2 = await httpReq(signed, { headers: { 'If-None-Match': r1.headers['etag'] } });
        expect(r2.status).toBe(304);

        // Unauthenticated request with matching ETag MUST still 403 (never leak existence via 304)
        const bareUrl = signed.split('?')[0];
        const r3 = await httpReq(bareUrl, { headers: { 'If-None-Match': r1.headers['etag'] } });
        expect(r3.status).toBe(403);

        // On publicRead server, a private-visibility object MUST also 403 unsigned even with If-None-Match
        const pubBareUrl = pubStore.publicUrl(key);
        const r4 = await httpReq(pubBareUrl, { headers: { 'If-None-Match': r1.headers['etag'] } });
        expect(r4.status).toBe(403);
    });

    test('Problem B security: .cache sidecar directory is blocked from direct access and hidden from list()', async () => {
        const signedCache = privStore.presignGet('.cache/thumb/abc/def.bin');
        expect((await httpReq(signedCache)).status).toBe(400);

        const delRes = await privStore.deleteMany(['.cache/thumb/abc/def.bin']);
        expect(delRes.deleted).toEqual([]);

        const listed = await pubStore.list({ max: 1000 });
        expect(listed.objects.some((o) => o.key.startsWith('.cache'))).toBe(false);
    });

    (sharp ? test : test.skip)('Problem C: transparent PNG preserves alpha via default WebP (no black background), opaque PNG stays JPEG', async () => {
        // 1. Transparent PNG (4 channels, alpha = 0)
        const alphaPng = await sharp({
            create: { width: 120, height: 80, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } },
        }).png().toBuffer();
        const alphaKey = keying.keyFor(sha('alpha-png-1'), '.png');
        await pubStore.put(alphaKey, alphaPng, { contentType: 'image/png', meta: { visibility: 'public' } });

        const resAuto = await httpReq(pubStore.publicUrl(alphaKey, { process: 'resize,w_40,m_lfit,q_80' }));
        expect(resAuto.status).toBe(200);
        expect(resAuto.headers['content-type']).toBe('image/webp');
        const metaAuto = await sharp(resAuto.body).metadata();
        expect(metaAuto.width).toBe(40);
        expect(metaAuto.format).toBe('webp');
        expect(metaAuto.hasAlpha).toBe(true);

        // Verify top-left pixel stays transparent (alpha === 0), NOT opaque black
        const { data: pxAuto } = await sharp(resAuto.body).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        expect(pxAuto[3]).toBe(0);

        // 2. Explicit /format,png preserves PNG + alpha
        const resPng = await httpReq(pubStore.publicUrl(alphaKey, { process: 'resize,w_40,m_lfit/format,png' }));
        expect(resPng.status).toBe(200);
        expect(resPng.headers['content-type']).toBe('image/png');
        const metaPng = await sharp(resPng.body).metadata();
        expect(metaPng.format).toBe('png');
        expect(metaPng.hasAlpha).toBe(true);

        // 3. Explicit /format,jpg flattens alpha onto white background (not black!)
        const resJpg = await httpReq(pubStore.publicUrl(alphaKey, { process: 'resize,w_40,m_lfit/quality,q_85/format,jpg' }));
        expect(resJpg.status).toBe(200);
        expect(resJpg.headers['content-type']).toBe('image/jpeg');
        const { data: pxJpg } = await sharp(resJpg.body).raw().toBuffer({ resolveWithObject: true });
        expect(pxJpg[0]).toBeGreaterThan(240);
        expect(pxJpg[1]).toBeGreaterThan(240);
        expect(pxJpg[2]).toBeGreaterThan(240);

        // 4. Opaque 3-channel PNG without explicit format still outputs JPEG
        const opaquePng = await sharp({
            create: { width: 120, height: 80, channels: 3, background: { r: 30, g: 120, b: 200 } },
        }).png().toBuffer();
        const opaqueKey = keying.keyFor(sha('opaque-png-1'), '.png');
        await pubStore.put(opaqueKey, opaquePng, { contentType: 'image/png', meta: { visibility: 'public' } });

        const resOpaque = await httpReq(pubStore.publicUrl(opaqueKey, { process: 'resize,w_40,m_lfit,q_78' }));
        expect(resOpaque.status).toBe(200);
        expect(resOpaque.headers['content-type']).toBe('image/jpeg');

        // 5. Explicit /format,webp on opaque PNG outputs WebP
        const resWebp = await httpReq(pubStore.publicUrl(opaqueKey, { process: 'resize,w_40/quality,q_75/format,webp' }));
        expect(resWebp.status).toBe(200);
        expect(resWebp.headers['content-type']).toBe('image/webp');
    });

    (sharp ? test : test.skip)('Problem A+B: processed ETag differs per spec, supports 304, persists to .cache/thumb, and cleans up on DELETE/PUT', async () => {
        const png = await sharp({
            create: { width: 200, height: 100, channels: 3, background: { r: 80, g: 160, b: 220 } },
        }).png().toBuffer();
        const key = keying.keyFor(sha('thumb-cache-lifecycle'), '.png');
        await pubStore.put(key, png, { contentType: 'image/png', meta: { visibility: 'public' } });

        const urlOrig = pubStore.publicUrl(key);
        const url40 = pubStore.publicUrl(key, { process: 'resize,w_40,m_lfit,q_80' });
        const url80 = pubStore.publicUrl(key, { process: 'resize,w_80,m_lfit,q_80' });

        const rOrig = await httpReq(urlOrig);
        const r40a = await httpReq(url40);
        const r80 = await httpReq(url80);

        expect(r40a.status).toBe(200);
        expect(r40a.headers['etag']).toBeTruthy();
        expect(r40a.headers['etag']).not.toBe(rOrig.headers['etag']);
        expect(r40a.headers['etag']).not.toBe(r80.headers['etag']);

        // 304 on processed URL
        const r40NotMod = await httpReq(url40, { headers: { 'If-None-Match': r40a.headers['etag'] } });
        expect(r40NotMod.status).toBe(304);
        expect(r40NotMod.body.length).toBe(0);

        // Disk cache directory populated under <root>/.cache/thumb/<keyHash>
        const keyHash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
        const keyCacheDir = path.join(ROOT, '.cache', 'thumb', keyHash);
        expect(fs.existsSync(keyCacheDir)).toBe(true);
        expect(fs.readdirSync(keyCacheDir).length).toBeGreaterThanOrEqual(2);

        // Concurrent single-flight requests return identical bytes
        const url60 = pubStore.publicUrl(key, { process: 'resize,w_60,m_lfit,q_80' });
        const burst = await Promise.all(Array.from({ length: 6 }, () => httpReq(url60)));
        for (const r of burst) {
            expect(r.status).toBe(200);
            expect(r.body.equals(burst[0].body)).toBe(true);
        }

        // Overwrite with PUT invalidates old cached thumbnails
        const png2 = await sharp({
            create: { width: 200, height: 100, channels: 3, background: { r: 220, g: 40, b: 40 } },
        }).png().toBuffer();
        await pubStore.put(key, png2, { contentType: 'image/png', meta: { visibility: 'public' } });
        expect(fs.existsSync(keyCacheDir)).toBe(false);

        const r40AfterPut = await httpReq(url40);
        expect(r40AfterPut.status).toBe(200);
        expect(r40AfterPut.headers['etag']).not.toBe(r40a.headers['etag']);
        expect(fs.existsSync(keyCacheDir)).toBe(true);

        // DELETE cleans up cached thumbnails
        await pubStore.delete(key);
        expect(fs.existsSync(keyCacheDir)).toBe(false);
    });

    (sharp ? test : test.skip)('Problem B: disk thumb cache enforces bounded entry count via LRU eviction', async () => {
        const evictRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-localoss-evict-'));
        const evictServer = createLocalOssServer({
            root: evictRoot,
            secret: SECRET,
            bucket: 'solo',
            publicRead: true,
            thumbCacheMaxEntries: 3,
            thumbCacheMaxBytes: 10 * 1024 * 1024,
            thumbCacheTouchIntervalMs: 0,
        });
        const port = await evictServer.listen(0);
        try {
            const st = createLocalDriver({
                endpoint: `http://127.0.0.1:${port}`,
                bucket: 'solo',
                secret: SECRET,
                publicBase: `http://127.0.0.1:${port}/solo`,
            });
            const png = await sharp({
                create: { width: 160, height: 160, channels: 3, background: { r: 50, g: 90, b: 140 } },
            }).png().toBuffer();
            const key = keying.keyFor(sha('evict-img'), '.png');
            await st.put(key, png, { contentType: 'image/png', meta: { visibility: 'public' } });

            for (const w of [20, 30, 40, 50, 60, 70]) {
                const r = await httpReq(st.publicUrl(key, { process: `resize,w_${w},m_lfit` }));
                expect(r.status).toBe(200);
            }
            // Wait a tick for async eviction to settle
            await new Promise((r) => setTimeout(r, 80));

            const thumbDir = path.join(evictRoot, '.cache', 'thumb');
            let fileCount = 0;
            const walk = (d) => {
                if (!fs.existsSync(d)) return;
                for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                    const p = path.join(d, e.name);
                    if (e.isDirectory()) walk(p);
                    else fileCount++;
                }
            };
            walk(thumbDir);
            expect(fileCount).toBeGreaterThanOrEqual(1);
            expect(fileCount).toBeLessThanOrEqual(3);
        } finally {
            await evictServer.close();
            fs.rmSync(evictRoot, { recursive: true, force: true });
        }
    });

    (sharp ? test : test.skip)('Security: SVG active content is never rasterized by x-oss-process and keeps CSP', async () => {
        const svgKey = keying.keyFor(sha('svg-no-sharp'), '.svg');
        const svgBody = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
        await pubStore.put(svgKey, svgBody, { contentType: 'image/svg+xml', meta: { visibility: 'public' } });

        const res = await httpReq(pubStore.publicUrl(svgKey, { process: 'resize,w_40' }));
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toBe('image/svg+xml');
        expect(res.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
        expect(res.body.equals(svgBody)).toBe(true);
    });

    // ─── run-2 adversarial audit regression tests (P0-1, P1-1..P1-7, P2-1..P2-4) ───

    test('run-2 P0-1: case-insensitive .META / .CACHE sidecar keys are blocked (macOS APFS / Windows NTFS bypass)', async () => {
        const privKey = keying.keyFor(sha('p0-case-sidecar'), '.txt');
        await privStore.put(privKey, Buffer.from('top-secret'), {
            contentType: 'text/plain',
            meta: { visibility: 'private' },
        });

        for (const badPath of [
            `.META/${privKey}.json`,
            `.Meta/${privKey}.json`,
            `.CACHE/thumb/abc/def.bin`,
            `.Cache/thumb/abc/def.bin`,
            `.meta./${privKey}.json`,
        ]) {
            const url = `http://127.0.0.1:${pubPort}/solo/${badPath}`;
            const r = await httpReq(url);
            expect(r.status).toBe(400);
        }
    });

    (sharp ? test : test.skip)('run-2 P1-1: spoofed SVG with image/png or application/octet-stream is never rasterized by sharp', async () => {
        const svgPayload = Buffer.from('  <svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
        const spoofPngKey = keying.keyFor(sha('p1-svg-spoof-png'), '.png');
        const spoofOctetKey = keying.keyFor(sha('p1-svg-spoof-octet'), '.bin');
        await pubStore.put(spoofPngKey, svgPayload, { contentType: 'image/png', meta: { visibility: 'public' } });
        await pubStore.put(spoofOctetKey, svgPayload, { contentType: 'application/octet-stream', meta: { visibility: 'public' } });

        const r1 = await httpReq(pubStore.publicUrl(spoofPngKey, { process: 'resize,w_40' }));
        expect(r1.status).toBe(200);
        expect(r1.body.equals(svgPayload)).toBe(true);
        // Fallback on unprocessable image must NOT pin immutable cache
        expect(r1.headers['cache-control']).toBe('no-store');

        const r2 = await httpReq(pubStore.publicUrl(spoofOctetKey, { process: 'resize,w_40' }));
        expect(r2.status).toBe(200);
        expect(r2.body.equals(svgPayload)).toBe(true);
    });

    (sharp ? test : test.skip)('run-2 P1-3 & P1-4: fallback sets Cache-Control: no-store, processed GET ignores If-Modified-Since, HEAD matches processed GET', async () => {
        // 1. Corrupt PNG: sharp fails -> fallback must emit Cache-Control: no-store
        const badKey = keying.keyFor(sha('p1-corrupt-png'), '.png');
        const badBytes = Buffer.from('not-a-valid-png-payload');
        await pubStore.put(badKey, badBytes, { contentType: 'image/png', meta: { visibility: 'public' } });

        const badRes = await httpReq(pubStore.publicUrl(badKey, { process: 'resize,w_40' }));
        expect(badRes.status).toBe(200);
        expect(badRes.body.equals(badBytes)).toBe(true);
        expect(badRes.headers['cache-control']).toBe('no-store');

        // 2. Valid PNG: HEAD with x-oss-process matches GET ETag, Content-Type, and Content-Length
        const png = await sharp({
            create: { width: 120, height: 80, channels: 4, background: { r: 20, g: 180, b: 90, alpha: 0.5 } },
        }).png().toBuffer();
        const key = keying.keyFor(sha('p1-head-match'), '.png');
        await pubStore.put(key, png, { contentType: 'image/png', meta: { visibility: 'public' } });

        const procUrl = pubStore.publicUrl(key, { process: 'resize,w_40,m_lfit,q_80' });
        const getRes = await httpReq(procUrl);
        expect(getRes.status).toBe(200);
        expect(getRes.headers['content-type']).toBe('image/webp');

        const headRes = await httpReq(procUrl, { method: 'HEAD' });
        expect(headRes.status).toBe(200);
        expect(headRes.headers['etag']).toBe(getRes.headers['etag']);
        expect(headRes.headers['content-type']).toBe('image/webp');
        expect(Number(headRes.headers['content-length'])).toBe(getRes.body.length);

        const head304 = await httpReq(procUrl, { method: 'HEAD', headers: { 'If-None-Match': getRes.headers['etag'] } });
        expect(head304.status).toBe(304);

        // Processed GET with only If-Modified-Since (no If-None-Match) does NOT falsely 304
        const imsOnly = await httpReq(procUrl, { headers: { 'If-Modified-Since': 'Wed, 01 Jan 2099 00:00:00 GMT' } });
        expect(imsOnly.status).toBe(200);
    });

    test('run-2 P1-5: presigned PUT ignores unsigned X-Oss-Meta-Visibility and defaults to private', async () => {
        const key = keying.keyFor(sha('p1-presign-put-vis'), '.txt');
        const { uploadUrl, contentType } = pubStore.presignPut(key, { contentType: 'text/plain' });
        const putRes = await httpReq(uploadUrl, {
            method: 'PUT',
            headers: {
                'Content-Type': contentType,
                'X-Oss-Meta-Visibility': 'public', // unsigned header — MUST be ignored!
            },
            body: Buffer.from('presigned-private-body'),
        });
        expect(putRes.status).toBe(200);

        // Unsigned GET on publicRead server MUST be refused (403) because presigned PUT defaulted to private
        const unsignedGet = await httpReq(pubStore.publicUrl(key));
        expect(unsignedGet.status).toBe(403);

        // Signed/Bearer GET still works
        const authedGet = await pubStore.get(key);
        expect(authedGet.content.toString()).toBe('presigned-private-body');
    });

    test('run-2 P1-7 & P2-1: double-slash URL returns 400/404 (never 500) and m_constructor does not pollute FIT_MAP', async () => {
        const dblSlash = await httpReq(`http://127.0.0.1:${pubPort}//evil.com/solo/foo`);
        expect([400, 404]).toContain(dblSlash.status);

        const parsed = parseProcessSpec('resize,w_40,m_constructor', 'image/png');
        expect(parsed).toBeTruthy();
        expect(parsed.mode).toBe('lfit'); // prototype property ignored
    });

    test('run-2 P2-3: invalid CRLF publicCacheControl is rejected at server creation', () => {
        expect(() => createLocalOssServer({
            root: ROOT,
            secret: SECRET,
            publicCacheControl: 'public\r\nX-Injected: 1',
        })).toThrow(/publicCacheControl/i);
    });
});
