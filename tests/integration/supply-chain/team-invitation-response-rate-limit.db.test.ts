// @vitest-environment node
/**
 * The accept and decline routes are behind the unified rate limiter (it acts only when UNIFIED_RATE_LIMITING=true; set
 * before the routes are loaded): 30 requests a minute per user and route, the 31st is a 429. The two routes count
 * separately.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { call, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('invitation accept / decline rate limit', () => {
  let db: PrismaClient;
  let userId: string;
  let jwt: string;
  let accept: { POST: Handler };
  let decline: { POST: Handler };
  const redisUrl = process.env['REDIS_URL'];

  const post = (handler: Handler, path: string) =>
    call(handler, 'POST', path, {
      bearer: jwt,
      body: { token: 'f'.repeat(64) },
      headers: { 'x-ceviora-client-ip': '198.51.100.99' },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.resetModules();
    process.env['UNIFIED_RATE_LIMITING'] = 'true';
    // In-memory counting (no Redis), as in vendors-rate-limit.db.test.ts
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const email = `invrl-${Date.now()}@example.test`;
    const user = await db.user.create({
      data: { email, passwordHash: 'x', emailVerified: true },
    });
    userId = user.id;
    jwt = signAccessToken({ sub: user.id, email, role: 'USER' });
    accept = await import('@/app/api/teams/invitations/accept/route');
    decline = await import('@/app/api/teams/invitations/decline/route');
  });

  afterAll(async () => {
    delete process.env['UNIFIED_RATE_LIMITING'];
    // isolate:false shares the module cache with the next file: drop the limiter that read the switch
    vi.resetModules();
    if (redisUrl) process.env['REDIS_URL'] = redisUrl;
    if (!db) return;
    await db.user.delete({ where: { id: userId } });
    await db.$disconnect();
  });

  it('answers 429 from the 31st accept, and counts decline on its own', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 33; i++)
      statuses.push(
        (await post(accept.POST, '/api/teams/invitations/accept')).status
      );
    expect(statuses.indexOf(429)).toBe(30);
    expect(statuses.slice(0, 30).every(s => s === 404)).toBe(true);
    expect(statuses.slice(30).every(s => s === 429)).toBe(true);
    expect(
      (await post(decline.POST, '/api/teams/invitations/decline')).status
    ).toBe(404);
  });
});
