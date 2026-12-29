// @vitest-environment node
/**
 * The address a rate limiter counts: an IPv6 address is its /64 (a host is given a whole /64 and can change the rest at
 * will), an IPv4 address and an IPv4-mapped IPv6 address are their own key. The two limiters use it for login.
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { rateLimitCoarseIpKey, rateLimitIpKey } from '@/lib/client-ip';

markClientIpHeadersTrusted();
vi.stubEnv('REDIS_URL', '');
const { rateLimiter, rateLimitConfigs } =
  await import('@/app/api/_lib/middleware/rateLimiter');

describe('rateLimitIpKey', () => {
  it('two addresses of one /64 are one key, however they are written', () => {
    const key = rateLimitIpKey('2001:db8:1:2::1');
    expect(rateLimitIpKey('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(key);
    expect(rateLimitIpKey('2001:0DB8:0001:0002:0:0:0:abcd')).toBe(key);
    expect(rateLimitIpKey('2001:db8:1:2:1:2:3:4%eth0')).toBe(key);
    expect(key).toBe('2001:db8:1:2::/64');
  });

  it('another /64 is another key (also when only the fourth group differs)', () => {
    expect(rateLimitIpKey('2001:db8:1:3::1')).not.toBe(
      rateLimitIpKey('2001:db8:1:2::1')
    );
    expect(rateLimitIpKey('2001:db8:2:2::1')).not.toBe(
      rateLimitIpKey('2001:db8:1:2::1')
    );
  });

  it('expands :: in the first 64 bits, and the loopback and the unspecified address', () => {
    expect(rateLimitIpKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitIpKey('::1')).toBe('0:0:0:0::/64');
    expect(rateLimitIpKey('::')).toBe('0:0:0:0::/64');
    expect(rateLimitIpKey('2001:db8:0:0:1::')).toBe('2001:db8:0:0::/64');
  });

  it('leaves IPv4, unknown and non-IP text as they are', () => {
    for (const same of ['203.0.113.9', 'unknown', 'not an ip', '']) {
      expect(rateLimitIpKey(same)).toBe(same);
      expect(rateLimitCoarseIpKey(same)).toBeNull();
    }
  });

  it('an IPv4-mapped address, written any way, is the IPv4 address', () => {
    for (const mapped of [
      '::ffff:1.2.3.4',
      '::ffff:102:304',
      '::FFFF:102:304',
      '0:0:0:0:0:ffff:102:304',
      '0000:0000:0000:0000:0000:ffff:0102:0304',
    ]) {
      expect(rateLimitIpKey(mapped), mapped).toBe('1.2.3.4');
      expect(rateLimitCoarseIpKey(mapped), mapped).toBeNull();
    }
  });

  it('a NAT64 (64:ff9b::/96) and an IPv4-compatible (::/96) address carry their IPv4 address; :: and ::1 do not', () => {
    expect(rateLimitIpKey('64:ff9b::102:304')).toBe('1.2.3.4');
    expect(rateLimitIpKey('64:ff9b::1.2.3.4')).toBe('1.2.3.4');
    expect(rateLimitIpKey('::102:304')).toBe('1.2.3.4');
    expect(rateLimitIpKey('::1.2.3.4')).toBe('1.2.3.4');
    expect(rateLimitIpKey('64:ff9b:1::102:304')).toBe('64:ff9b:1:0::/64');
    expect(rateLimitCoarseIpKey('64:ff9b::102:304')).toBeNull();
    expect(rateLimitCoarseIpKey('::1')).toBe('0:0:0::/48');
  });
});

describe('rateLimitCoarseIpKey', () => {
  it('is the /48: addresses of different /64s of one /48 share it, another /48 does not', () => {
    const key = rateLimitCoarseIpKey('2001:db8:1:2::1');
    expect(key).toBe('2001:db8:1::/48');
    expect(rateLimitCoarseIpKey('2001:db8:1:ffff:1:2:3:4')).toBe(key);
    expect(rateLimitCoarseIpKey('2001:db8:2:2::1')).not.toBe(key);
  });
});

const POST = (ip: string, path = '/api/auth/login') =>
  new NextRequest(`http://localhost:33000${path}`, {
    method: 'POST',
    headers: { 'x-ceviora-client-ip': ip },
  });

describe('the login rate limit counts an IPv6 /64', () => {
  const limit = rateLimitConfigs['/api/auth/login'].maxRequests.anonymous;

  it('requests from different addresses of one /64 share the allowance, another /64 has its own', async () => {
    for (let i = 0; i < limit; i++) {
      expect(await rateLimiter(POST(`2001:db8:aaaa:1::${i + 1}`))).toBeNull();
    }
    expect((await rateLimiter(POST('2001:db8:aaaa:1:9::77')))?.status).toBe(
      429
    );
    expect(await rateLimiter(POST('2001:db8:aaaa:2::1'))).toBeNull();
  });

  it('an IPv4 address is still counted by itself', async () => {
    for (let i = 0; i < limit; i++) {
      expect(await rateLimiter(POST('198.51.100.20'))).toBeNull();
    }
    expect((await rateLimiter(POST('198.51.100.20')))?.status).toBe(429);
    expect(await rateLimiter(POST('198.51.100.21'))).toBeNull();
  });

  it('a flood over many /64s of one /48 is limited by the /48 before bcrypt, and another /48 is not', async () => {
    for (let i = 0; i < 30; i++) {
      // each address is in its own /64, so the per-/64 allowance is never used up
      expect(await rateLimiter(POST(`2001:db8:cccc:${i + 1}::1`))).toBeNull();
    }
    const refused = await rateLimiter(POST('2001:db8:cccc:ffff::1'));
    expect(refused?.status).toBe(429);
    expect(await rateLimiter(POST('2001:db8:dddd:1::1'))).toBeNull();
  });

  it('refused requests of one /64 are not counted in the /48: its neighbour /64 still gets through', async () => {
    for (let i = 0; i < 31; i++) await rateLimiter(POST('2001:db8:ffff:1::1'));
    expect(await rateLimiter(POST('2001:db8:ffff:2::1'))).toBeNull();
  });

  it('six /64s of one /48 using their allowance (5 each) use up the /48: the next /64 gets a 429 with limit 30', async () => {
    for (let net = 1; net <= 6; net++)
      for (let i = 0; i < 5; i++)
        expect(
          await rateLimiter(POST(`2001:db8:9999:${net}::${i + 1}`))
        ).toBeNull();
    const refused = await rateLimiter(POST('2001:db8:9999:7::1'));
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get('x-ratelimit-limit')).toBe('30');
    expect(((await refused?.json()) as { limit: number }).limit).toBe(30);
    // the limit of one address is still 5
    const own = await rateLimiter(POST('2001:db8:9999:1::9'));
    expect(own?.headers.get('x-ratelimit-limit')).toBe('5');
  });

  it('the /48 is counted for login only', async () => {
    for (let i = 0; i < 31; i++) {
      expect(
        await rateLimiter(POST(`2001:db8:eeee:${i + 1}::1`, '/api/auth/me'))
      ).toBeNull();
    }
  });
});
