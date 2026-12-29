// @vitest-environment node
/**
 * The write routes of the vendor inventory are behind the unified rate limiter (it acts only when
 * UNIFIED_RATE_LIMITING=true; set before the routes are loaded). The counter key is the route template, so changing the
 * id in the URL does not start a new counter.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { call, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('vendor inventory write rate limit', () => {
  const redisUrl = process.env['REDIS_URL'];
  let db: PrismaClient;
  let userId: string;
  let teamId: string;
  let jwt: string;
  let remove: Handler;
  let acknowledge: Handler;

  const send = (
    handler: Handler,
    method: string,
    path: string,
    params: Record<string, string>
  ) =>
    call(handler, method, path, {
      bearer: jwt,
      params,
      headers: { 'x-ceviora-client-ip': '198.51.100.50' },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.resetModules();
    process.env['UNIFIED_RATE_LIMITING'] = 'true';
    // In-memory counting (see management-rate-limit.db.test.ts for why Redis is dropped)
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const user = await db.user.create({
      data: { email: `vrl-${Date.now()}@example.test`, passwordHash: 'x' },
    });
    userId = user.id;
    const team = await db.team.create({
      data: { name: `vrl-${Date.now()}`, slug: `vrl-${Date.now()}` },
    });
    teamId = team.id;
    await db.teamMember.create({
      data: { userId, teamId, role: 'OWNER' },
    });
    const { signAccessToken } = await import('@/app/api/_lib/auth');
    jwt = signAccessToken({ sub: user.id, email: user.email, role: 'USER' });
    ({ DELETE: remove } =
      await import('@/app/api/teams/[teamId]/vendors/[vendorId]/route'));
    ({ PATCH: acknowledge } =
      await import('@/app/api/teams/[teamId]/vendor-incidents/[noticeId]/acknowledge/route'));
  });

  afterAll(async () => {
    delete process.env['UNIFIED_RATE_LIMITING'];
    // isolate:false shares the module cache with the next file: drop the limiter that read the switch
    vi.resetModules();
    if (redisUrl) process.env['REDIS_URL'] = redisUrl;
    if (!db) return;
    await db.team.delete({ where: { id: teamId } });
    await db.user.delete({ where: { id: userId } });
    await db.$disconnect();
  });

  it('answers 429 from the 31st write even when the id in the URL changes', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) {
      const vendorId = crypto.randomUUID();
      const response = await send(
        remove,
        'DELETE',
        `/api/teams/${teamId}/vendors/${vendorId}`,
        { teamId, vendorId }
      );
      statuses.push(response.status);
    }
    expect(statuses.indexOf(429)).toBe(30);
    expect(statuses.slice(0, 30).every(s => s === 404)).toBe(true);
    expect(statuses.slice(30).every(s => s === 429)).toBe(true);
  });

  it('the acknowledge route has its own counter, also by template', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) {
      const noticeId = crypto.randomUUID();
      const response = await send(
        acknowledge,
        'PATCH',
        `/api/teams/${teamId}/vendor-incidents/${noticeId}/acknowledge`,
        { teamId, noticeId }
      );
      statuses.push(response.status);
    }
    expect(statuses.indexOf(429)).toBe(30);
  });
});
