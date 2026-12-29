// @vitest-environment node
/**
 * POST /api/teams/[teamId]/members (an invitation) is behind the unified rate limiter (it acts only when
 * UNIFIED_RATE_LIMITING=true; set before the route is loaded): 20 a hour per inviting user, counted before the body is
 * read and the address looked up, so the 21st request is the same 429 whether the address has an account or not (and
 * whether the request was a 201, a 400 or an invalid body). Another user has a counter of their own.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { call, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('invitation sending rate limit', () => {
  let db: PrismaClient;
  let route: { POST: Handler };
  const redisUrl = process.env['REDIS_URL'];
  const stamp = `${Date.now()}`;
  const people: Record<string, { id: string; jwt: string; teamId: string }> =
    {};
  let existing: string;

  const invite = (who: string, body: unknown) =>
    call(route.POST, 'POST', `/api/teams/${people[who]!.teamId}/members`, {
      bearer: people[who]!.jwt,
      params: { teamId: people[who]!.teamId },
      body,
      headers: { 'x-ceviora-client-ip': '198.51.100.120' },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    vi.resetModules();
    process.env['UNIFIED_RATE_LIMITING'] = 'true';
    // In-memory counting (no Redis), as in vendors-rate-limit.db.test.ts
    delete process.env['REDIS_URL'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    for (const name of ['a', 'b']) {
      const email = `sendrl-${name}-${stamp}@example.test`;
      const user = await db.user.create({
        data: { email, passwordHash: 'x', role: 'USER', emailVerified: true },
      });
      const team = await db.team.create({
        data: {
          name: `sendrl-${name}-${stamp}`,
          slug: `sendrl-${name}-${stamp}`,
        },
      });
      await db.teamMember.create({
        data: { teamId: team.id, userId: user.id, role: 'OWNER' },
      });
      people[name] = {
        id: user.id,
        teamId: team.id,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
    }
    existing = `sendrl-a-${stamp}@example.test`;
    route = await import('@/app/api/teams/[teamId]/members/route');
  });

  afterAll(async () => {
    delete process.env['UNIFIED_RATE_LIMITING'];
    vi.resetModules();
    if (redisUrl) process.env['REDIS_URL'] = redisUrl;
    if (!db) return;
    await db.team.deleteMany({ where: { name: { endsWith: `-${stamp}` } } });
    await db.auditLog.deleteMany({
      where: { userId: { in: Object.values(people).map(p => p.id) } },
    });
    await db.user.deleteMany({
      where: { id: { in: Object.values(people).map(p => p.id) } },
    });
    await db.$disconnect();
  });

  it('the 21st request is the same 429 for an address with an account and one without', async () => {
    const first: number[] = [];
    for (let i = 0; i < 10; i++)
      first.push(
        (await invite('a', { email: `nobody-${i}-${stamp}@example.test` }))
          .status
      );
    // a body that is not valid counts as well
    for (let i = 0; i < 10; i++)
      first.push((await invite('a', { nope: i })).status);
    expect(first).not.toContain(429);
    // the "no account" refusal keeps its own words
    const refused = await invite('a', { email: 'nobody-x@example.test' });
    expect(refused.status).toBe(429);

    const withAccount = await invite('a', { email: existing });
    expect(withAccount.status).toBe(429);
    expect(withAccount.body.error).toBe(refused.body.error);
  });

  it('answers the same 429 for both kinds of address once the limit is reached', async () => {
    // user b: 20 requests, half to an address with an account, half to none
    for (let i = 0; i < 20; i++)
      await invite('b', {
        email: i % 2 ? existing : `nobody-b-${i}-${stamp}@example.test`,
      });
    const a = await invite('b', { email: existing });
    const b = await invite('b', {
      email: `nobody-b-last-${stamp}@example.test`,
    });
    expect([a.status, b.status]).toEqual([429, 429]);
    expect(a.body.error).toBe(b.body.error);
    expect(a.body.message ?? '').toBe(b.body.message ?? '');
  });

  it('another user has a counter of their own: 20 requests are not limited', async () => {
    const fresh = await db.user.create({
      data: {
        email: `sendrl-c-${stamp}@example.test`,
        passwordHash: 'x',
        role: 'USER',
      },
    });
    const team = await db.team.create({
      data: { name: `sendrl-c-${stamp}`, slug: `sendrl-c-${stamp}` },
    });
    await db.teamMember.create({
      data: { teamId: team.id, userId: fresh.id, role: 'OWNER' },
    });
    people['c'] = {
      id: fresh.id,
      teamId: team.id,
      jwt: signAccessToken({ sub: fresh.id, email: fresh.email, role: 'USER' }),
    };
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++)
      statuses.push(
        (await invite('c', { email: `nobody-c-${i}-${stamp}@example.test` }))
          .status
      );
    expect(statuses).not.toContain(429);
    expect(statuses.every(status => status === 400)).toBe(true);
    expect(
      (await invite('c', { email: `nobody-c-x-${stamp}@example.test` })).status
    ).toBe(429);
  });
});
