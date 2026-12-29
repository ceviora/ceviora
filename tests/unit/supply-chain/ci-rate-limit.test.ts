import { beforeEach, describe, expect, it } from 'vitest';
import {
  CI_AUTH_FAILURES_PER_MINUTE,
  CI_SUBMISSIONS_PER_TOKEN_PER_MINUTE,
  addressKey,
  ciRateLimit,
} from '@/app/lib/supply-chain/ci-rate-limit';

describe('CI check rate limits', () => {
  beforeEach(() => ciRateLimit.reset());

  it('groups IPv6 addresses per /64 and keeps IPv4 addresses whole', () => {
    expect(addressKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe(
      '2001:db8:1:2::/64'
    );
    expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey('unknown')).toBe('unknown');
  });

  it('blocks an address after too many failed authentications, for one window', () => {
    const t = 1_000_000;
    for (let i = 0; i < CI_AUTH_FAILURES_PER_MINUTE; i++) {
      expect(ciRateLimit.blockedAddress('2001:db8:1:2::1', t)).toBe(false);
      ciRateLimit.recordFailure(`2001:db8:1:2::${i + 1}`, t); // rotating within the /64 does not help
    }

    expect(ciRateLimit.blockedAddress('2001:db8:1:2::ffff', t)).toBe(true);
    expect(ciRateLimit.blockedAddress('2001:db8:1:3::1', t)).toBe(false);
    expect(ciRateLimit.blockedAddress('2001:db8:1:2::1', t + 60_000)).toBe(
      false
    );
  });

  it('limits submissions per token', () => {
    const t = 5_000_000;
    for (let i = 0; i < CI_SUBMISSIONS_PER_TOKEN_PER_MINUTE; i++)
      expect(ciRateLimit.overTokenLimit('tok', t)).toBe(false);

    expect(ciRateLimit.overTokenLimit('tok', t)).toBe(true);
    expect(ciRateLimit.overTokenLimit('other', t)).toBe(false);
    expect(ciRateLimit.overTokenLimit('tok', t + 60_000)).toBe(false);
  });
});
