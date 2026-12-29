// @vitest-environment node
/**
 * The refresh route's rate limit (ADR-0027): per client address (a Bearer token does not move the counter to the
 * account), and the counter of `/api/auth/%72efresh`, `/api/auth/refresh/` and `/api/auth/refresh` is the same one:
 * the route is the same once Next decodes the path.
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

vi.stubEnv('REDIS_URL', '');
const { rateLimiter, rateLimitConfigs } =
  await import('@/app/api/_lib/middleware/rateLimiter');
const { isIpOnlyPath } =
  await import('@/app/api/_lib/middleware/rate-limit-identity');
const { decodedPath } = await import('@/app/api/_lib/auth/auth-paths');

const call = (path: string, ip: string, headers: Record<string, string> = {}) =>
  rateLimiter(
    new NextRequest(`http://localhost:33000${path}`, {
      method: 'POST',
      headers: { 'x-ceviora-client-ip': ip, ...headers },
    })
  );

describe('refresh rate limit', () => {
  it('is 30 a minute per address, for every role', () => {
    expect(rateLimitConfigs['/api/auth/refresh']).toMatchObject({
      windowMs: 60_000,
      maxRequests: { anonymous: 30 },
    });
  });

  it('is counted by address whatever token comes with it', () => {
    expect(isIpOnlyPath('/api/auth/refresh')).toBe(true);
    expect(isIpOnlyPath('/api/auth/%72efresh')).toBe(true);
    expect(isIpOnlyPath('/api/auth/refresh/')).toBe(true);
    expect(isIpOnlyPath('/api/auth/%6cogin')).toBe(true);
    expect(isIpOnlyPath('/api/auth/me')).toBe(false);
  });

  it('the encoded and the plain path share one counter (the 31st request is limited, however it is spelled)', async () => {
    const ip = '203.0.113.9';
    const spellings = [
      '/api/auth/refresh',
      '/api/auth/%72efresh',
      '/api/auth/refresh/',
    ];
    for (let i = 0; i < 30; i++) {
      expect(await call(spellings[i % 3]!, ip), String(i)).toBeNull();
    }
    for (const path of spellings) {
      const limited = await call(path, ip);
      expect(limited?.status, path).toBe(429);
    }
    // another address has its own allowance
    expect(await call('/api/auth/refresh', '203.0.113.10')).toBeNull();
  });

  it('a malformed escape is compared as written (no throw)', () => {
    expect(decodedPath('/api/auth/%E0%A4%A')).toBe('/api/auth/%E0%A4%A');
    expect(decodedPath('/')).toBe('/');
    expect(decodedPath('/a//')).toBe('/a');
  });
});
