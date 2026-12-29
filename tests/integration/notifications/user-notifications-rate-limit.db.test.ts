// @vitest-environment node
/**
 * The notification routes are behind the unified rate limiter (which acts only when UNIFIED_RATE_LIMITING=true; it is
 * set here before the routes are loaded). SEC-1: the limit of PATCH /api/notifications/[id]/read is counted per user for
 * the route, not per id: a client that changes the id on every request is limited like any other.
 *
 *   USER_NOTIFICATION_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/un_s2 DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/notifications/user-notifications-rate-limit.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { call, type Handler } from '../../helpers/route-call';

const url = process.env['USER_NOTIFICATION_IT_DATABASE_URL'];

describe.skipIf(!url)('notification routes rate limit', () => {
  const redisUrl = process.env['REDIS_URL'];
  let db: PrismaClient;
  let userId: string;
  let jwt: string;
  let patch: Handler;
  let count: Handler;

  const send = (handler: Handler, method: string, path: string, id = 'x') =>
    call(handler, method, path, {
      bearer: jwt,
      params: { id },
      headers: { 'x-ceviora-client-ip': '198.51.100.40' },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.resetModules();
    process.env['UNIFIED_RATE_LIMITING'] = 'true';
    // In-memory counting: with an unreachable Redis the limiter can pass requests until its client has errored once
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const user = await db.user.create({
      data: { email: `un-rl-${Date.now()}@example.test`, passwordHash: 'x' },
    });
    userId = user.id;
    const { signAccessToken } = await import('@/app/api/_lib/auth');
    jwt = signAccessToken({ sub: user.id, email: user.email, role: 'USER' });
    ({ PATCH: patch } =
      await import('@/app/api/notifications/[id]/read/route'));
    ({ GET: count } =
      await import('@/app/api/notifications/unread-count/route'));
  });

  afterAll(async () => {
    delete process.env['UNIFIED_RATE_LIMITING'];
    // isolate:false shares the module cache with the next file: the limiter read the switch when it was imported, so
    // drop it, or a later test file that imports a route gets a limiter that is still on
    vi.resetModules();
    if (redisUrl) process.env['REDIS_URL'] = redisUrl;
    if (!db) return;
    await db.user.delete({ where: { id: userId } });
    await db.$disconnect();
  });

  it('PATCH read: the 31st request in a minute is 429 even though every request names a different id', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 35; i++) {
      const id = crypto.randomUUID();
      statuses.push(
        (await send(patch, 'PATCH', `/api/notifications/${id}/read`, id)).status
      );
    }
    expect(statuses.slice(0, 30).every(s => s === 404)).toBe(true);
    expect(statuses.indexOf(429)).toBe(30);
    expect(statuses.slice(30).every(s => s === 429)).toBe(true);
  });

  it('GET is limited too, at a looser level (120 a minute)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 125; i++)
      statuses.push(
        (await send(count, 'GET', '/api/notifications/unread-count')).status
      );
    expect(statuses.indexOf(429)).toBe(120);
    expect(statuses.slice(0, 120).every(s => s === 200)).toBe(true);
  });
});
