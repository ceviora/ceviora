// @vitest-environment node
/**
 * Creating a user from the operator's side (scripts/user-create.ts, scripts/lib/create-user.ts) against PostgreSQL:
 * the new user logs in through the real login route, the audit row has no address or password, the same address in
 * another letter case (or a deleted one) is refused, and two runs at once make one user.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/user-create.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';

markClientIpHeadersTrusted();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: () => undefined,
    set: () => undefined,
  }),
}));
vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<object>()),
  createRedisClient: () => {
    throw new Error('no redis in this test');
  },
}));

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const FIXTURE_PW = 'Operator-Made-Pw-123!x';

describe.skipIf(!url)('user:create against PostgreSQL', () => {
  let db: PrismaClient;
  let userAdmin: typeof import('@/scripts/lib/create-user');
  let loginRoute: { POST: (r: NextRequest) => Promise<Response> };
  const stamp = `${Date.now()}`;
  const operator = { user: 'ops', host: 'ops-host' };
  const made: string[] = [];
  let seq = 0;

  const emailOf = (name: string) => `uc-${name}-${stamp}@Example.test`;
  const create = (
    name: string,
    over: Partial<{ role: string; name: string; apply: boolean }> = {}
  ) =>
    userAdmin.createUser(db, {
      args: { email: emailOf(name), name: over.name, role: over.role as never },
      password: FIXTURE_PW,
      apply: over.apply ?? true,
      operator,
    });
  const login = (email: string, password: string) =>
    loginRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/login', {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          'x-ceviora-client-ip': `203.0.113.${(++seq % 250) + 1}`,
        },
        body: JSON.stringify({ email, password }),
      })
    );

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 8 });
    userAdmin = await import('@/scripts/lib/create-user');
    loginRoute = await import('@/app/api/auth/login/route');
  });

  afterAll(async () => {
    const users = await db.user.findMany({
      where: { email: { contains: stamp } },
      select: { id: true },
    });
    const ids = users.map(u => u.id);
    await db.session.deleteMany({ where: { userId: { in: ids } } });
    await db.auditLog.deleteMany({
      where: { OR: [{ userId: { in: ids } }, { resourceId: { in: ids } }] },
    });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
  });

  it('makes a user who logs in through the real login route, with the role and a verified address', async () => {
    const result = await create('first', { role: 'SUPER_ADMIN', name: 'Ann' });
    expect(result).toMatchObject({
      ok: true,
      applied: true,
      role: 'SUPER_ADMIN',
    });
    const id = (result as { userId: string }).userId;
    made.push(id);
    const row = await db.user.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      email: emailOf('first'),
      name: 'Ann',
      role: 'SUPER_ADMIN',
      emailVerified: true,
      deletedAt: null,
    });
    expect(row.passwordHash).not.toContain(FIXTURE_PW);

    const ok = await login(emailOf('first'), FIXTURE_PW);
    expect(ok.status).toBe(200);
    expect(
      ((await ok.json()) as { user: { id: string; role: string } }).user
    ).toMatchObject({
      id,
      role: 'SUPER_ADMIN',
    });
    expect((await login(emailOf('first'), `${FIXTURE_PW}x`)).status).toBe(401);
  });

  it('defaults to USER and records who ran it, with no address and no password', async () => {
    const result = await create('plain');
    const id = (result as { userId: string }).userId;
    expect((await db.user.findUniqueOrThrow({ where: { id } })).role).toBe(
      'USER'
    );
    const audits = await db.auditLog.findMany({
      where: { action: 'user.create', resourceId: id },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ userId: null, resource: 'user' });
    expect(audits[0]!.details).toMatchObject({
      role: 'USER',
      by: 'operator-cli',
      operatorUser: 'ops',
      operatorHost: 'ops-host',
    });
    const text = JSON.stringify(audits[0]);
    expect(text).not.toContain(FIXTURE_PW);
    expect(text.toLowerCase()).not.toContain(stamp);
  });

  it('a dry-run writes nothing', async () => {
    const result = await userAdmin.createUser(db, {
      args: { email: emailOf('dry') },
      apply: false,
      operator,
    });
    expect(result).toMatchObject({ ok: true, applied: false, userId: null });
    expect(await db.user.count({ where: { email: emailOf('dry') } })).toBe(0);
  });

  it('refuses an address that differs only in letter case, and a deleted one', async () => {
    await create('dup');
    const swapped = emailOf('dup').toUpperCase();
    expect(
      await userAdmin.createUser(db, {
        args: { email: swapped },
        password: FIXTURE_PW,
        apply: true,
        operator,
      })
    ).toEqual({ ok: false, reason: 'exists' });
    expect(await create('dup')).toEqual({ ok: false, reason: 'exists' });
    expect(await create('dup', { apply: false })).toEqual({
      ok: false,
      reason: 'exists',
    });

    await db.user.create({
      data: {
        email: emailOf('gone'),
        passwordHash: 'x',
        deletedAt: new Date(),
      },
    });
    expect(await create('gone')).toEqual({ ok: false, reason: 'exists' });
    expect(
      await db.user.count({
        where: { email: { equals: emailOf('gone'), mode: 'insensitive' } },
      })
    ).toBe(1);
  });

  it('refuses a weak password without writing', async () => {
    const result = await userAdmin.createUser(db, {
      args: { email: emailOf('weak') },
      password: 'short',
      apply: true,
      operator,
    });
    expect(result).toMatchObject({ ok: false, reason: 'weak-password' });
    expect(await db.user.count({ where: { email: emailOf('weak') } })).toBe(0);
  });

  it('makes one user and one audit row when several runs start at once', async () => {
    const variants = [
      emailOf('race'),
      emailOf('race').toUpperCase(),
      emailOf('race').toLowerCase(),
      emailOf('race'),
      emailOf('race').toUpperCase(),
      emailOf('race').toLowerCase(),
    ];
    const results = await Promise.all(
      variants.map(email =>
        userAdmin.createUser(db, {
          args: { email },
          password: FIXTURE_PW,
          apply: true,
          operator,
        })
      )
    );
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(
      results.filter(r => !r.ok).every(r => !r.ok && r.reason === 'exists')
    ).toBe(true);
    const rows = await db.user.findMany({
      where: { email: { equals: emailOf('race'), mode: 'insensitive' } },
    });
    expect(rows).toHaveLength(1);
    expect(
      await db.auditLog.count({
        where: { action: 'user.create', resourceId: rows[0]!.id },
      })
    ).toBe(1);
  });

  it('never fails one of two runs that meet, round after round (a conflict at COMMIT has another form)', async () => {
    const start = (email: string) =>
      userAdmin.createUser(db, {
        args: { email },
        password: FIXTURE_PW,
        apply: true,
        operator,
      });
    for (let round = 0; round < 12; round++) {
      const same = emailOf(`meet-${round}`);
      const [a, b, other] = await Promise.all([
        start(same),
        start(same.toUpperCase()),
        start(emailOf(`beside-${round}`)),
      ]);
      expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
      expect(other.ok).toBe(true);
    }
  }, 60_000);
});
