// @vitest-environment node
/**
 * The write routes of the management API are behind the unified rate limiter (which acts only when
 * UNIFIED_RATE_LIMITING=true; it is set here before the routes are loaded). Reads are not limited by it.
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('management API write rate limit', () => {
  const redisUrl = process.env['REDIS_URL'];
  let db: PrismaClient;
  let userId: string;
  let jwt: string;
  let POST: (request: NextRequest, context: unknown) => Promise<Response>;
  let GET: (request: NextRequest, context: unknown) => Promise<Response>;
  let deleteProject: typeof POST;
  let issueToken: typeof POST;
  let revokeToken: typeof POST;

  let from = '198.51.100.30';
  const call = (
    handler: typeof POST,
    method: string,
    path = '/api/supply-chain/projects',
    params: Record<string, string> = {},
    body: unknown = method === 'POST' && path === '/api/supply-chain/projects'
      ? { teamId: crypto.randomUUID(), name: 'n', slug: 'n' }
      : undefined
  ) =>
    handler(
      new NextRequest(`http://localhost:33000${path}`, {
        method,
        headers: {
          authorization: `Bearer ${jwt}`,
          'content-type': 'application/json',
          'x-ceviora-client-ip': from,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { params: Promise.resolve(params) }
    );

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.resetModules();
    process.env['UNIFIED_RATE_LIMITING'] = 'true';
    // The limiter then counts in its in-memory store. With an unreachable Redis it can pass requests until the client's
    // first error event has switched it over, which would make this test depend on timing.
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const user = await db.user.create({
      data: {
        email: `rl-${Date.now()}@example.test`,
        passwordHash: 'x',
      },
    });
    userId = user.id;
    const { signAccessToken } = await import('@/app/api/_lib/auth');
    jwt = signAccessToken({ sub: user.id, email: user.email, role: 'USER' });
    ({ POST, GET } = await import('@/app/api/supply-chain/projects/route'));
    ({ DELETE: deleteProject } =
      await import('@/app/api/supply-chain/projects/[id]/route'));
    ({ POST: issueToken } =
      await import('@/app/api/supply-chain/projects/[id]/tokens/route'));
    ({ DELETE: revokeToken } =
      await import('@/app/api/supply-chain/projects/[id]/tokens/[tokenId]/route'));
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

  it('answers 429 to a write after the limit, and keeps reads working', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++)
      statuses.push((await call(POST, 'POST')).status);
    const first = statuses.indexOf(429);
    expect(first).toBe(30);
    expect(statuses.slice(0, first).every(s => s === 404)).toBe(true);
    expect(statuses.slice(first).every(s => s === 429)).toBe(true);
    expect((await call(GET, 'GET')).status).toBe(200);
  });

  // P1-E: the counter of a route with a dynamic segment is keyed by the route's template, so a client that changes the
  // id on every request is limited like any other. Each route has its own counter (own template and own address here).
  describe.each([
    {
      name: 'DELETE /projects/[id]',
      address: '198.51.100.31',
      send: (id: string) =>
        call(deleteProject, 'DELETE', `/api/supply-chain/projects/${id}`, {
          id,
        }),
    },
    {
      name: 'POST /projects/[id]/tokens',
      address: '198.51.100.32',
      send: (id: string) =>
        call(
          issueToken,
          'POST',
          `/api/supply-chain/projects/${id}/tokens`,
          { id },
          { name: 'ci' }
        ),
    },
    {
      name: 'DELETE /projects/[id]/tokens/[tokenId]',
      address: '198.51.100.33',
      send: (id: string) =>
        call(
          revokeToken,
          'DELETE',
          `/api/supply-chain/projects/${id}/tokens/${id}`,
          { id, tokenId: id }
        ),
    },
  ])('$name', ({ address, send }) => {
    it('answers 429 on the 31st request in a minute even though every request names a different id', async () => {
      from = address;
      const statuses: number[] = [];
      for (let i = 0; i < 35; i++)
        statuses.push((await send(crypto.randomUUID())).status);
      expect(statuses.slice(0, 30).every(s => s !== 429)).toBe(true);
      expect(statuses.indexOf(429)).toBe(30);
      expect(statuses.slice(30).every(s => s === 429)).toBe(true);
    });
  });
});
