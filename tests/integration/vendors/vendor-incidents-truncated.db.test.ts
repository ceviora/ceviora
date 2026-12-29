// @vitest-environment node
/**
 * GET /api/teams/:teamId/vendor-incidents against a real PostgreSQL: the response says whether the list was cut at
 * the limit (100). 100 incidents: `truncated` is false; 101: true, and only 100 are returned.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/vendor-incidents-truncated.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['VENDOR_IT_DATABASE_URL'];

describe.skipIf(!url)('vendor incidents list: truncated flag', () => {
  let db: PrismaClient;
  let route: { GET: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string }> = {};
  let teamId: string;
  let vendorId: string;
  const call = callerFor(users, { clientIp: '198.51.100.51' });

  const list = () =>
    call(route.GET, 'GET', `/api/teams/${teamId}/vendor-incidents`, {
      as: 'owner',
      params: { teamId },
    });
  const addIncidents = (from: number, count: number) =>
    db.vendorIncident.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        vendorId,
        sourceKind: 'vendor_official' as const,
        sourceKey: `trunc-${stamp}-${from + i}`,
        sourceUrl: 'https://status.example.com/i',
        title: `Incident ${from + i}`,
        publishedAt: new Date(Date.UTC(2026, 10, 1) - (from + i) * 1000),
        confidence: 'confirmed' as const,
      })),
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    route = await import('@/app/api/teams/[teamId]/vendor-incidents/route');

    teamId = (
      await db.team.create({
        data: { name: `trunc-${stamp}`, slug: `trunc-${stamp}` },
      })
    ).id;
    const user = await db.user.create({
      data: {
        email: `owner-trunc-${stamp}@example.test`,
        passwordHash: 'x',
        name: 'owner',
      },
    });
    await db.teamMember.create({
      data: { userId: user.id, teamId, role: 'OWNER' },
    });
    users['owner'] = {
      id: user.id,
      jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
    };
    vendorId = (
      await db.saasVendor.create({
        data: { slug: `trunc-${stamp}`, displayName: 'Acme' },
      })
    ).id;
    await db.teamVendor.create({ data: { teamId, vendorId } });
    await addIncidents(0, 100);
  });

  afterAll(async () => {
    if (!db) return;
    await db.vendorIncident.deleteMany({ where: { vendorId } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.saasVendor.deleteMany({ where: { id: vendorId } });
    await db.user.deleteMany({ where: { id: users['owner']?.id ?? '' } });
    await db.$disconnect();
  });

  it('is not truncated at exactly 100 incidents', async () => {
    const r = await list();
    expect(r.status).toBe(200);
    expect(r.body.incidents).toHaveLength(100);
    expect(r.body.truncated).toBe(false);
  });

  it('is truncated at 101, and returns the newest 100', async () => {
    await addIncidents(100, 1);
    const r = await list();
    expect(r.status).toBe(200);
    expect(r.body.incidents).toHaveLength(100);
    expect(r.body.truncated).toBe(true);
    expect(
      r.body.incidents.map((i: { title: string }) => i.title)
    ).not.toContain('Incident 100');
  });
});
