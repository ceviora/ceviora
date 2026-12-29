// @vitest-environment node
/**
 * POST /api/admin/vendors/builtin against a real PostgreSQL: only the global SUPER_ADMIN, only what is missing, an
 * operator's edit stays, every added entry is audited, and the repositories make their hints again.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/builtin-catalog.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { BUILTIN_VENDORS } from '@/app/lib/vendors/builtin-catalog';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['VENDOR_IT_DATABASE_URL'];

describe.skipIf(!url)('built-in vendor catalog', () => {
  let db: PrismaClient;
  let builtin: { POST: Handler };
  let vendors: { GET: Handler };
  let catalog: { GET: Handler };
  let teamId: string;
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  const call = callerFor(users, { clientIp: '198.51.100.61' });
  const slugs = BUILTIN_VENDORS.map(v => v.slug);
  const add = (as?: string) =>
    call(builtin.POST, 'POST', '/api/admin/vendors/builtin', as ? { as } : {});
  const missing = async () =>
    (await call(vendors.GET, 'GET', '/api/admin/vendors', { as: 'super' })).body
      .builtinMissing.length;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    builtin = await import('@/app/api/admin/vendors/builtin/route');
    vendors = await import('@/app/api/admin/vendors/route');
    catalog = await import('@/app/api/vendors/route');
    teamId = (
      await db.team.create({
        data: { name: `builtin-${stamp}`, slug: `builtin-${stamp}` },
      })
    ).id;
    for (const [name, role] of [
      ['super', 'SUPER_ADMIN'],
      ['admin', 'ADMIN'],
      ['owner', 'USER'],
    ] as const) {
      const user = await db.user.create({
        data: {
          email: `${name}-builtin-${stamp}@example.test`,
          passwordHash: 'x',
          name,
          role,
        },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId, role: 'OWNER' },
      });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role }),
      };
    }
    await db.saasVendor.deleteMany({ where: { slug: { in: slugs } } });
  });

  afterAll(async () => {
    await db.saasVendor.deleteMany({ where: { slug: { in: slugs } } });
    await db.auditLog.deleteMany({
      where: { userId: { in: Object.values(users).map(u => u.id) } },
    });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.$disconnect();
  });

  it('refuses everyone but the global SUPER_ADMIN and adds nothing', async () => {
    expect((await add()).status).toBe(401);
    expect((await add('admin')).status).toBe(403);
    expect((await add('owner')).status).toBe(403);
    expect(await db.saasVendor.count({ where: { slug: { in: slugs } } })).toBe(
      0
    );
  });

  it('adds what is missing, once, and leaves an entry that exists as it is', async () => {
    const mine = {
      slug: 'github',
      displayName: 'GitHub (our own)',
      aliases: ['GitHub'],
      domains: ['github.com'],
      revokePlaybook: [{ text: 'Ask the platform team.' }],
    };
    await db.saasVendor.create({ data: mine });
    const connection = await db.githubInstallation.create({
      data: {
        githubInstallationId: BigInt(stamp),
        teamId,
        githubAccountId: BigInt(stamp),
        accountLogin: 'acme',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions: {},
      },
    });
    const repository = await db.githubRepository.create({
      data: {
        installationId: connection.id,
        githubRepositoryId: BigInt(stamp),
        fullName: 'acme/app',
        private: true,
        defaultBranch: 'main',
        lastHintLockfileSha: 'a'.repeat(40),
      },
    });

    expect(await missing()).toBe(slugs.length - 1);
    const first = await add('super');
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ added: slugs.length - 1 });
    expect(await missing()).toBe(0);
    expect(
      (
        await db.githubRepository.findUniqueOrThrow({
          where: { id: repository.id },
        })
      ).lastHintLockfileSha
    ).toBeNull();

    const kept = await db.saasVendor.findUniqueOrThrow({
      where: { slug: 'github' },
    });
    expect(kept).toMatchObject(mine);
    const audited = await db.auditLog.findMany({
      where: { userId: users['super']!.id, action: 'vendor.catalog.create' },
    });
    expect(audited).toHaveLength(slugs.length - 1);
    expect(audited[0]!.details).toMatchObject({ builtin: true });

    expect((await add('super')).body).toEqual({ added: 0 });
    expect(
      await db.auditLog.count({
        where: { userId: users['super']!.id, action: 'vendor.catalog.create' },
      })
    ).toBe(slugs.length - 1);
  });

  it('leaves out what looks registered under another slug, and says which', async () => {
    const own = `own-${stamp}`;
    await db.saasVendor.deleteMany({
      where: { slug: { in: ['aws', 'stripe', 'openai'] } },
    });
    await db.saasVendor.createMany({
      data: [
        {
          slug: `${own}-a`,
          displayName: 'Amazon',
          aliases: ['aws'],
          domains: ['amazon.example'],
        },
        {
          slug: `${own}-b`,
          displayName: 'Payments',
          aliases: ['Payments Co'],
          domains: ['stripe.com'],
        },
      ],
    });
    try {
      const listed = (
        await call(vendors.GET, 'GET', '/api/admin/vendors', { as: 'super' })
      ).body;
      expect(listed.builtinMissing).toEqual(['OpenAI']);
      expect(listed.builtinSimilar).toHaveLength(2);
      expect((await add('super')).body).toEqual({ added: 1 });
      expect(
        await db.saasVendor.count({
          where: { slug: { in: ['aws', 'stripe'] } },
        })
      ).toBe(0);
    } finally {
      await db.saasVendor.deleteMany({ where: { slug: { startsWith: own } } });
    }
    expect((await add('super')).body).toEqual({ added: 2 });
  });

  it('a member reads the added vendors with their steps in Japanese, an own entry without', async () => {
    const res = await call(catalog.GET, 'GET', '/api/vendors', { as: 'owner' });
    const bySlug = new Map(
      res.body.vendors.map((v: { slug: string }) => [v.slug, v])
    );
    for (const v of BUILTIN_VENDORS.filter(b => b.slug !== 'github'))
      expect(bySlug.get(v.slug)).toMatchObject({
        displayName: v.displayName,
        revokePlaybook: v.steps.map(s => ({ text: s.text, textJa: s.ja })),
      });
    expect(
      (bySlug.get('github') as { revokePlaybook: unknown }).revokePlaybook
    ).toEqual([{ text: 'Ask the platform team.' }]);
  });
});
