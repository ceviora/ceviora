/** SEC-11: X-Forwarded-For is trusted only for TRUSTED_PROXY_HOPS hops (default 0); server.ts normalizes the headers. */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CLIENT_IP_HEADER,
  cleanIp,
  getClientIp,
  normalizeClientIpHeaders,
  resolveClientIp,
  trustedProxyHops,
  trustedProxyHopsProblem,
} from '@/lib/client-ip';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

describe('trustedProxyHops', () => {
  it.each([
    [undefined, 0],
    ['', 0],
    ['0', 0],
    ['1', 1],
    [' 2 ', 2],
    ['10', 10],
    ['11', 0],
    ['-1', 0],
    ['1.5', 0],
    ['abc', 0],
    ['true', 0],
  ])('TRUSTED_PROXY_HOPS=%j -> %i', (value, expected) => {
    expect(
      trustedProxyHops(value === undefined ? {} : { TRUSTED_PROXY_HOPS: value })
    ).toBe(expected);
  });
});

describe('resolveClientIp', () => {
  it('ignores a forged X-Forwarded-For when no proxy is trusted (the default)', () => {
    expect(
      resolveClientIp({
        remoteAddress: '198.51.100.7',
        xForwardedFor: '1.2.3.4',
      })
    ).toBe('198.51.100.7');
    expect(
      resolveClientIp({
        remoteAddress: '198.51.100.7',
        xForwardedFor: '1.2.3.4, 5.6.7.8',
        hops: 0,
      })
    ).toBe('198.51.100.7');
  });

  it('uses the Nth address from the right when N proxies are trusted', () => {
    // client 203.0.113.9 -> proxy A (appends 203.0.113.9) -> proxy B (appends A) -> server (peer = B)
    const xff = '203.0.113.9, 10.0.0.1';
    expect(
      resolveClientIp({
        remoteAddress: '10.0.0.2',
        xForwardedFor: xff,
        hops: 1,
      })
    ).toBe('10.0.0.1');
    expect(
      resolveClientIp({
        remoteAddress: '10.0.0.2',
        xForwardedFor: xff,
        hops: 2,
      })
    ).toBe('203.0.113.9');
  });

  it('is not fooled by addresses a client prepends', () => {
    const xff = '1.1.1.1, 2.2.2.2, 203.0.113.9';
    expect(
      resolveClientIp({
        remoteAddress: '10.0.0.2',
        xForwardedFor: xff,
        hops: 1,
      })
    ).toBe('203.0.113.9');
  });

  it('falls back to the peer when the chain is shorter than the trusted hops (request did not pass the proxies)', () => {
    expect(
      resolveClientIp({
        remoteAddress: '198.51.100.7',
        xForwardedFor: '1.2.3.4',
        hops: 2,
      })
    ).toBe('198.51.100.7');
    expect(
      resolveClientIp({
        remoteAddress: '198.51.100.7',
        xForwardedFor: undefined,
        hops: 1,
      })
    ).toBe('198.51.100.7');
  });

  it('falls back to the peer when the selected entry is not an IP address', () => {
    expect(
      resolveClientIp({
        remoteAddress: '198.51.100.7',
        xForwardedFor: 'evil<script>',
        hops: 1,
      })
    ).toBe('198.51.100.7');
    expect(
      resolveClientIp({
        remoteAddress: '198.51.100.7',
        xForwardedFor: '1.2.3.4, unknown',
        hops: 1,
      })
    ).toBe('198.51.100.7');
  });

  it('handles repeated headers, IPv4-mapped IPv6, bracketed IPv6 and a missing peer', () => {
    expect(resolveClientIp({ remoteAddress: '::ffff:198.51.100.7' })).toBe(
      '198.51.100.7'
    );
    expect(
      resolveClientIp({
        remoteAddress: '10.0.0.2',
        xForwardedFor: ['9.9.9.9', '203.0.113.9'],
        hops: 1,
      })
    ).toBe('203.0.113.9');
    expect(
      resolveClientIp({
        remoteAddress: '10.0.0.2',
        xForwardedFor: '[2001:db8::1]',
        hops: 1,
      })
    ).toBe('2001:db8::1');
    expect(resolveClientIp({ remoteAddress: undefined })).toBe('unknown');
    expect(resolveClientIp({ remoteAddress: 'garbage' })).toBe('unknown');
  });
});

describe('cleanIp', () => {
  it.each([
    ['203.0.113.9', '203.0.113.9'],
    [' 203.0.113.9 ', '203.0.113.9'],
    ['::ffff:203.0.113.9', '203.0.113.9'],
    ['2001:db8::1', '2001:db8::1'],
    ['203.0.113.9:8080', null],
    ['', null],
    [null, null],
    ['1.2.3.4, 5.6.7.8', null],
  ])('%j -> %j', (value, expected) => {
    expect(cleanIp(value)).toBe(expected);
  });
});

describe('normalizeClientIpHeaders (what server.ts runs on every request)', () => {
  const request = (
    headers: Record<string, string | string[]>,
    remoteAddress: string | undefined = '198.51.100.7'
  ) => ({
    headers: { ...headers } as Record<string, string | string[] | undefined>,
    socket: { remoteAddress },
  });

  it('replaces a forged X-Forwarded-For / X-Real-IP with the peer address by default, and reports the ignored header', () => {
    const req = request({
      'x-forwarded-for': '1.2.3.4',
      'x-real-ip': '5.6.7.8',
      'cf-connecting-ip': '9.9.9.9',
    });
    expect(normalizeClientIpHeaders(req, 0)).toEqual({
      ip: '198.51.100.7',
      ignoredForwardedFor: true,
    });
    expect(req.headers['x-forwarded-for']).toBe('198.51.100.7');
    expect(req.headers['x-real-ip']).toBe('198.51.100.7');
    expect(req.headers[CLIENT_IP_HEADER]).toBe('198.51.100.7');
    expect(req.headers['cf-connecting-ip']).toBeUndefined();
  });

  it('does not report a header it did not ignore (no header, or proxies trusted)', () => {
    expect(normalizeClientIpHeaders(request({}), 0).ignoredForwardedFor).toBe(
      false
    );
    expect(
      normalizeClientIpHeaders(
        request({ 'x-forwarded-for': '203.0.113.9' }, '10.0.0.2'),
        1
      ).ignoredForwardedFor
    ).toBe(false);
  });

  it('sets the trusted client address when proxies are trusted', () => {
    const req = request(
      { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' },
      '10.0.0.2'
    );
    normalizeClientIpHeaders(req, 1);
    expect(req.headers['x-forwarded-for']).toBe('203.0.113.9');
    expect(req.headers[CLIENT_IP_HEADER]).toBe('203.0.113.9');
  });

  it('deletes the internal header a client sent before setting its own', () => {
    const req = request({ [CLIENT_IP_HEADER]: '6.6.6.6' });
    normalizeClientIpHeaders(req, 0);
    expect(req.headers[CLIENT_IP_HEADER]).toBe('198.51.100.7');
    const unknownPeer: ReturnType<typeof request> = {
      headers: { [CLIENT_IP_HEADER]: '6.6.6.6' },
      socket: {},
    };
    normalizeClientIpHeaders(unknownPeer, 0);
    expect(unknownPeer.headers[CLIENT_IP_HEADER]).toBeUndefined();
  });

  it('removes x-user-id, x-remote-addr, x-client-ip and cf-connecting-ip (SEC-4 / PTL-8)', () => {
    const req = request({
      'x-user-id': 'victim',
      'x-remote-addr': '1.2.3.4',
      'x-client-ip': '1.2.3.4',
      'cf-connecting-ip': '1.2.3.4',
    });
    normalizeClientIpHeaders(req, 0);
    for (const h of [
      'x-user-id',
      'x-remote-addr',
      'x-client-ip',
      'cf-connecting-ip',
    ])
      expect(req.headers[h], h).toBeUndefined();
  });

  it('removes the headers when the peer is unknown', () => {
    const req: ReturnType<typeof request> = {
      headers: { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '5.6.7.8' },
      socket: {},
    };
    expect(normalizeClientIpHeaders(req, 0).ip).toBe('unknown');
    expect(req.headers['x-forwarded-for']).toBeUndefined();
    expect(req.headers['x-real-ip']).toBeUndefined();
  });

  it('reads TRUSTED_PROXY_HOPS from the environment by default (0 when unset)', () => {
    const req = request({ 'x-forwarded-for': '1.2.3.4' });
    expect(normalizeClientIpHeaders(req).ip).toBe('198.51.100.7');
  });
});

describe('trustedProxyHopsProblem (production refuses to start on it)', () => {
  it.each([undefined, '', '  ', '0', '1', '10'])('%j is fine', value => {
    expect(trustedProxyHopsProblem(value)).toBeNull();
  });
  it.each(['11', '-1', 'abc', '1.5', 'true', '1;2'])(
    '%j is a problem',
    value => {
      expect(trustedProxyHopsProblem(value)).toMatch(/TRUSTED_PROXY_HOPS/);
    }
  );
});

describe('getClientIp', () => {
  const headers = (init: Record<string, string>) => ({
    headers: new Headers(init),
  });
  it('returns the address server.ts set', () => {
    expect(getClientIp(headers({ [CLIENT_IP_HEADER]: '198.51.100.7' }))).toBe(
      '198.51.100.7'
    );
  });
  it('is unknown when the request was not normalized: a forged x-forwarded-for / x-real-ip is never read (fail closed)', () => {
    expect(getClientIp(headers({ 'x-forwarded-for': '1.2.3.4' }))).toBe(
      'unknown'
    );
    expect(
      getClientIp(
        headers({ 'x-real-ip': '1.2.3.4', 'cf-connecting-ip': '1.2.3.4' })
      )
    ).toBe('unknown');
    expect(getClientIp(headers({}))).toBe('unknown');
  });
  it('does not return a header value that is not an IP address (no log / key injection)', () => {
    expect(
      getClientIp(headers({ [CLIENT_IP_HEADER]: '<script>alert(1)</script>' }))
    ).toBe('unknown');
  });
  it('a request that goes through normalization and a forged header ends up with the peer, not the forgery', () => {
    const raw = {
      'x-forwarded-for': '1.2.3.4',
      [CLIENT_IP_HEADER]: '5.6.7.8',
    } as Record<string, string | undefined>;
    normalizeClientIpHeaders(
      { headers: raw, socket: { remoteAddress: '198.51.100.7' } },
      0
    );
    expect(
      getClientIp({ headers: new Headers(raw as Record<string, string>) })
    ).toBe('198.51.100.7');
  });
});

describe('rate limit and lockout code use the helper, not the header', () => {
  const root = resolve(__dirname, '../../..');
  it.each([
    'app/api/_lib/middleware/unified-rate-limiter.ts',
    'app/api/_lib/middleware/rateLimiter.ts',
    'app/api/auth/login/route.ts',
  ])('%s', file => {
    const src = readFileSync(resolve(root, file), 'utf8');
    expect(src).not.toMatch(/x-forwarded-for|x-real-ip|cf-connecting-ip/i);
    expect(src).toContain("from '@/lib/client-ip'");
  });
  it('server.ts normalizes every request before Next.js handles it, logs the hops, warns once and counts', () => {
    const src = readFileSync(resolve(root, 'server.ts'), 'utf8');
    const normalize = src.indexOf('normalizeClientIpHeaders(req, proxyHops)');
    expect(normalize).toBeGreaterThan(0);
    expect(normalize).toBeLessThan(
      src.indexOf('await handle(req, res, parsedUrl)')
    );
    expect(src).toContain(
      'Client address resolution: TRUSTED_PROXY_HOPS=${proxyHops}'
    );
    expect(src).toContain('forwardedHeaderIgnored.inc()');
    expect(src).toContain('warnedForwardedHeader');
    expect(src).toMatch(/trustedProxyHopsProblem\(\s*process\.env/);
  });
  it('package.json has no start:next (next start would skip server.ts and its header normalization)', () => {
    expect(
      JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).scripts[
        'start:next'
      ]
    ).toBeUndefined();
  });
  it('docker-compose.pilot.yml sets the hops for Traefik and does not publish the app port on all interfaces', () => {
    const compose = readFileSync(
      resolve(root, 'docker-compose.pilot.yml'),
      'utf8'
    );
    // Quote-agnostic: prettier writes single quotes, older revisions used double quotes.
    expect(compose).toMatch(/TRUSTED_PROXY_HOPS: (['"])1\1/);
    expect(compose).toMatch(/(['"])127\.0\.0\.1:33001:33000\1/);
    expect(compose).not.toMatch(/-\s*(['"]?)33001:33000\1/);
  });
});
