// @vitest-environment node
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { describe, expect, it } from 'vitest';
import { looksLikeIp } from '@/lib/client-ip-header';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

describe('looksLikeIp (the node:net-free shape check)', () => {
  it.each(['203.0.113.9', '2001:db8::1', '::1', '::ffff:10.0.0.1'])(
    'accepts %s',
    value => expect(looksLikeIp(value)).toBe(true)
  );

  it.each([
    '',
    null,
    undefined,
    'unknown',
    'alice@example.com',
    '203.0.113.9, 10.0.0.1',
    'x'.repeat(60),
    '<script>',
    '12345',
  ])('rejects %s', value => expect(looksLikeIp(value)).toBe(false));
});

describe('the isomorphic logger request context', () => {
  function ipOf(headerValue: string | null): unknown {
    const request = {
      method: 'GET',
      url: '/x',
      headers: {
        get: (name: string) =>
          name === 'x-ceviora-client-ip' ? headerValue : null,
      },
    };
    return new IsomorphicLogger().getRequestContext(request).ip;
  }

  it('uses a well-formed client address and drops free text', () => {
    expect(ipOf('203.0.113.9')).toBe('203.0.113.9');
    expect(ipOf('alice@example.com token=abc')).toBe('unknown');
    expect(ipOf(null)).toBe('unknown');
  });
});
