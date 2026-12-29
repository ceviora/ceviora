// @vitest-environment node
/**
 * Reading the project list has a rate limit counter of its own: the counters are per path, so without that 30 reads used
 * up the creations (POST on the same path) of a user.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { call, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('the counter of the project list', () => {
  const redisUrl = process.env['REDIS_URL'];
  let db: PrismaClient;
  let userId: string;
  let jwt: string;
  let list: Handler;
  let create: Handler;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.resetModules();
    process.env['UNIFIED_RATE_LIMITING'] = 'true';
    // In-memory counting (see management-rate-limit.db.test.ts for why Redis is dropped)
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const user = await db.user.create({
      data: { email: `plc-${Date.now()}@example.test`, passwordHash: 'x' },
    });
    userId = user.id;
    const { signAccessToken } = await import('@/app/api/_lib/auth');
    jwt = signAccessToken({ sub: user.id, email: user.email, role: 'USER' });
    ({ GET: list, POST: create } =
      (await import('@/app/api/supply-chain/projects/route')) as unknown as {
        GET: Handler;
        POST: Handler;
      });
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

  it('reading the list does not use up the creations', async () => {
    const headers = { 'x-ceviora-client-ip': '198.51.100.74' };
    for (let i = 0; i < 31; i++)
      expect(
        (
          await call(list, 'GET', '/api/supply-chain/projects', {
            bearer: jwt,
            headers,
          })
        ).status
      ).toBe(200);
    const response = await call(create, 'POST', '/api/supply-chain/projects', {
      bearer: jwt,
      body: {},
      headers,
    });
    expect(response.status).toBe(400);
  });
});
