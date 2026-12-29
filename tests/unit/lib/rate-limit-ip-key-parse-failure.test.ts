// @vitest-environment node
/**
 * A parser that refuses an address `isIP` accepted must not break a request: the keys fall back to the address as it is.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('ipaddr.js', () => ({
  default: {
    IPv6: {
      parse: () => {
        throw new Error('parser refused');
      },
    },
  },
}));

const { rateLimitCoarseIpKey, rateLimitIpKey } =
  await import('@/lib/client-ip');

describe('when the IPv6 parser throws', () => {
  it('rateLimitIpKey returns the address and rateLimitCoarseIpKey returns null, without throwing', () => {
    expect(rateLimitIpKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::1');
    expect(rateLimitCoarseIpKey('2001:db8:1:2::1')).toBeNull();
  });
});
