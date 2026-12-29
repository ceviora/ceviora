import { describe, expect, it } from 'vitest';
import { CLIENT_IP_HEADER, normalizeClientIpHeaders } from '@/lib/client-ip';
import { applicationSources } from '../_shared/source-files';

/**
 * PTL-C: the trusted-proxy rule (TRUSTED_PROXY_HOPS) is applied in lib/client-ip.ts and server.ts only. Everything
 * else reads the resolved address with getClientIp(). A direct read of x-forwarded-for, x-real-ip or any other header
 * that carries a client address in application code would trust something the client wrote.
 */

/** Files allowed to name the headers: the helper and the custom server. */
const ALLOWED = new Set(['lib/client-ip.ts', 'server.ts']);

/** Files that may name CLIENT_IP_HEADER or the literal header (server.ts goes through normalizeClientIpHeaders). */
const CLIENT_IP_HEADER_USERS = new Set([
  'lib/client-ip.ts',
  'lib/client-ip-header.ts',
  // reads the header for a log line only, without node:net (the browser bundle)
  'app/lib/monitoring/isomorphic-logger.ts',
  'server.ts',
]);

const HEADER_LITERAL =
  /['"`](?:x-forwarded-for|x-real-ip|forwarded|true-client-ip|cf-connecting-ip|x-client-ip|x-cluster-client-ip|fastly-client-ip|x-original-forwarded-for|x-remote-addr)['"`]/i;

function offenders(files: Array<[string, string]>): string[] {
  return files
    .filter(([rel]) => !ALLOWED.has(rel))
    .filter(([, text]) => HEADER_LITERAL.test(text))
    .map(([rel]) => rel);
}

describe('client IP is read in one place (PTL-C)', () => {
  it('no application file reads a client-address header directly', () => {
    const files = applicationSources();
    expect(files.length).toBeGreaterThan(100);
    expect(offenders(files)).toEqual([]);
  });

  it('only the helper files reference CLIENT_IP_HEADER or its literal', () => {
    const users = applicationSources()
      .filter(
        ([, text]) =>
          text.includes('CLIENT_IP_HEADER') ||
          text.includes('x-ceviora-client-ip')
      )
      .map(([rel]) => rel)
      .filter(rel => !CLIENT_IP_HEADER_USERS.has(rel));
    expect(users).toEqual([]);
  });

  it('the detector flags the read forms it is meant to forbid', () => {
    const bad = [
      "req.headers.get('x-forwarded-for')",
      'headers.get("X-Real-IP")',
      "headers['x-forwarded-for']",
      "headers.get('forwarded')",
      "headers.get('true-client-ip')",
      "headers.get('cf-connecting-ip')",
      "headers.get('x-client-ip')",
      "headers.get('x-cluster-client-ip')",
      "headers.get('fastly-client-ip')",
      "headers.get('x-original-forwarded-for')",
      "headers.get('x-remote-addr')",
    ];
    for (const code of bad)
      expect(offenders([['app/x.ts', code]])).toEqual(['app/x.ts']);
    expect(offenders([['app/x.ts', 'getClientIp(req)']])).toEqual([]);
    expect(offenders([['lib/client-ip.ts', "get('x-forwarded-for')"]])).toEqual(
      []
    );
  });
});

describe('normalizeClientIpHeaders removes every other client-address header', () => {
  it.each([
    'forwarded',
    'true-client-ip',
    'x-cluster-client-ip',
    'fastly-client-ip',
    'x-original-forwarded-for',
    'cf-connecting-ip',
    'x-client-ip',
  ])('%s', name => {
    const headers: Record<string, string | string[] | undefined> = {
      [name]: '198.51.100.7',
      [CLIENT_IP_HEADER]: '198.51.100.8',
    };
    normalizeClientIpHeaders(
      { headers, socket: { remoteAddress: '203.0.113.9' } },
      0
    );
    expect(headers[name]).toBeUndefined();
    // the one trusted value is the resolved peer, not what the client sent
    expect(headers[CLIENT_IP_HEADER]).toBe('203.0.113.9');
  });
});
