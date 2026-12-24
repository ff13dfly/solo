/**
 * Hermetic unit tests for `api/library/outbound.js` `trustedHttpsHosts`
 * (Worker-safe HTTPS-only org private-network allowlist with strict SSRF guardrails).
 */

const {
    assertPublicHost,
    outboundRequest,
    parseTrustedHttpsHosts,
    isTrustedHttpsHost,
    isOrgPrivateIp,
} = require('../outbound');

describe('library/outbound.js — trustedHttpsHosts (HTTPS-only org private allowlist)', () => {
    const ORIG_ENV = process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS;

    afterEach(() => {
        if (ORIG_ENV === undefined) delete process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS;
        else process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS = ORIG_ENV;
    });

    test('parseTrustedHttpsHosts rejects wildcards, bare IPs, single-label TLDs, and forbidden hosts', () => {
        delete process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS;
        const parsed = parseTrustedHttpsHosts([
            'meli.w3os.net',
            '*.w3os.net',
            '*',
            '*.com',
            '192.168.1.10',
            'localhost',
            '*.local',
            '*.internal',
            '*.nip.io',
            'MELI.W3OS.NET',
        ]);
        expect(parsed).toEqual(['meli.w3os.net', '*.w3os.net']);

        process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS = 'finance-api.w3os.net';
        expect(parseTrustedHttpsHosts(null)).toEqual(['finance-api.w3os.net']);
        expect(parseTrustedHttpsHosts(false)).toEqual([]);
    });

    test('isOrgPrivateIp allows ONLY RFC1918, CGNAT/Tailscale (except 100.100.100.200), and IPv6 ULA', () => {
        expect(isOrgPrivateIp('10.0.0.5')).toBe(true);
        expect(isOrgPrivateIp('172.16.10.2')).toBe(true);
        expect(isOrgPrivateIp('192.168.1.159')).toBe(true);
        expect(isOrgPrivateIp('100.68.103.124')).toBe(true);
        expect(isOrgPrivateIp('fd00::1')).toBe(true);
        expect(isOrgPrivateIp('::ffff:192.168.1.10')).toBe(true);

        // Always blocked even for trustedHttpsHosts
        expect(isOrgPrivateIp('127.0.0.1')).toBe(false);
        expect(isOrgPrivateIp('::1')).toBe(false);
        expect(isOrgPrivateIp('::ffff:127.0.0.1')).toBe(false);
        expect(isOrgPrivateIp('0.0.0.0')).toBe(false);
        expect(isOrgPrivateIp('169.254.169.254')).toBe(false);
        expect(isOrgPrivateIp('::ffff:169.254.169.254')).toBe(false);
        expect(isOrgPrivateIp('100.100.100.200')).toBe(false); // Alibaba ECS metadata
        expect(isOrgPrivateIp('fe80::1')).toBe(false);
        expect(isOrgPrivateIp('224.0.0.1')).toBe(false);
        expect(isOrgPrivateIp('8.8.8.8')).toBe(false);
    });

    test('assertPublicHost honors trustedHttpsHosts ONLY for https: + org private IPs, blocking http/loopback/metadata', async () => {
        delete process.env.SOLO_OUTBOUND_TRUSTED_HTTPS_HOSTS;
        const fakeLookup = (ip, family = 4) => async () => [{ address: ip, family }];

        // Allowed: HTTPS + whitelisted host + LAN / Tailscale IP
        const okLan = await assertPublicHost('meli.w3os.net', {
            protocol: 'https:',
            trustedHttpsHosts: new Set(['meli.w3os.net']),
            lookupFn: fakeLookup('192.168.1.182'),
        });
        expect(okLan).toEqual({ address: '192.168.1.182', family: 4, matchedTrustedHttpsHost: true });

        const okTailnet = await assertPublicHost('finance-api.w3os.net', {
            protocol: 'https:',
            trustedHttpsHosts: ['*.w3os.net'],
            lookupFn: fakeLookup('100.71.109.85'),
        });
        expect(okTailnet).toEqual({ address: '100.71.109.85', family: 4, matchedTrustedHttpsHost: true });

        // Blocked: HTTP scheme (even if whitelisted)
        await expect(assertPublicHost('meli.w3os.net', {
            protocol: 'http:',
            trustedHttpsHosts: ['meli.w3os.net'],
            lookupFn: fakeLookup('192.168.1.182'),
        })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

        // Blocked: protocol omitted
        await expect(assertPublicHost('meli.w3os.net', {
            trustedHttpsHosts: ['meli.w3os.net'],
            lookupFn: fakeLookup('192.168.1.182'),
        })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

        // Blocked: cloud metadata / loopback / Alibaba ECS metadata even on HTTPS + whitelisted host
        for (const badIp of ['127.0.0.1', '169.254.169.254', '100.100.100.200', '0.0.0.0']) {
            await expect(assertPublicHost('meli.w3os.net', {
                protocol: 'https:',
                trustedHttpsHosts: ['meli.w3os.net'],
                lookupFn: fakeLookup(badIp),
            })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
        }

        // Blocked: non-whitelisted host resolving to LAN IP
        await expect(assertPublicHost('evil.example.com', {
            protocol: 'https:',
            trustedHttpsHosts: ['meli.w3os.net'],
            lookupFn: fakeLookup('192.168.1.182'),
        })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });

        // Blocked: outboundRequest over http:// to trustedHttpsHosts fails before socket connect
        await expect(outboundRequest('http://meli.w3os.net/jsonrpc', {
            trustedHttpsHosts: ['meli.w3os.net'],
            lookupFn: fakeLookup('192.168.1.182'),
        })).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    });

    test('isTrustedHttpsHost rejects IP literals and non-https schemes directly', () => {
        expect(isTrustedHttpsHost('192.168.1.1', '192.168.1.1', ['192.168.1.1'], 'https:')).toBe(false);
        expect(isTrustedHttpsHost('meli.w3os.net', '192.168.1.1', ['meli.w3os.net'], 'http:')).toBe(false);
        expect(isTrustedHttpsHost('meli.w3os.net', '192.168.1.1', ['meli.w3os.net'], 'https:')).toBe(true);
    });
});
