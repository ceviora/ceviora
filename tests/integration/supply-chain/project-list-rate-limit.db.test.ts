// @vitest-environment node
/**
 * The project list is behind the unified rate limiter at the limit of the reads (it acts only when
 * UNIFIED_RATE_LIMITING=true; set before the route is loaded): each answer counts the checked dependencies of every
 * project in the database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { call, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('project list read rate limit', () => {
  const redisUrl = process.env['REDIS_URL'];
  let db: PrismaClient;
  let userId: string;
  let jwt: string;
  let list: Handler;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.resetModules();
    process.env['UNIFIED_RATE_LIMITING'] = 'true';
    // In-memory counting (see management-rate-limit.db.test.ts for why Redis is dropped)
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const user = await db.user.create({
      data: { email: `plr-${Date.now()}@example.test`, passwordHash: 'x' },
    });
    userId = user.id;
    const { signAccessToken } = await import('@/app/api/_lib/auth');
    jwt = signAccessToken({ sub: user.id, email: user.email, role: 'USER' });
    ({ GET: list } =
      (await import('@/app/api/supply-chain/projects/route')) as unknown as {
        GET: Handler;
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

  it('answers 429 from the 121st read', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 123; i++)
      statuses.push(
        (
          await call(list, 'GET', '/api/supply-chain/projects', {
            bearer: jwt,
            headers: { 'x-ceviora-client-ip': '198.51.100.73' },
          })
        ).status
      );
    expect(statuses.indexOf(429)).toBe(120);
    expect(statuses.slice(0, 120).every(s => s === 200)).toBe(true);
  });
});
