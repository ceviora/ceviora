// @vitest-environment node
/**
 * The table of closed finding periods (`project_finding_periods`, ADR-0023 section 5) against a real PostgreSQL: the
 * unique key, the cascades from the finding and the project, the SET NULL of the person, and the indexes. This
 * fixes the shape that the writer and the reader of the history rely on.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-periods-table.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const T = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n));

describe.skipIf(!url)('project_finding_periods against PostgreSQL', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  let seq = 0;
  let teamId: string;
  let advisoryId: string;
  const userIds: string[] = [];

  const user = async () => {
    const u = await db.user.create({
      data: {
        email: `fp-${stamp}-${++seq}@example.test`,
        passwordHash: 'x',
      },
    });
    userIds.push(u.id);
    return u.id;
  };
  const project = async () =>
    (
      await db.supplyChainProject.create({
        data: {
          teamId,
          name: `fp-${stamp}-${++seq}`,
          slug: `fp-${stamp}-${seq}`,
        },
      })
    ).id;
  const finding = async (projectId: string) =>
    (
      await db.projectFinding.create({
        data: {
          projectId,
          advisoryId,
          ecosystem: 'npm',
          name: 'left-pad',
          version: '1.0.0',
          openedAt: T(1),
        },
      })
    ).id;
  const period = (
    findingId: string,
    projectId: string,
    o: { openedAt?: Date; acknowledgedById?: string | null } = {}
  ) =>
    db.projectFindingPeriod.create({
      data: {
        findingId,
        projectId,
        isMalicious: true,
        openedAt: o.openedAt ?? T(1),
        resolvedAt: T(10),
        acknowledgedAt: o.acknowledgedById ? T(11) : null,
        acknowledgedById: o.acknowledgedById ?? null,
      },
    });
  const count = (findingId: string) =>
    db.projectFindingPeriod.count({ where: { findingId } });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    teamId = (
      await db.team.create({
        data: { name: `fp-${stamp}`, slug: `fp-${stamp}` },
      })
    ).id;
    advisoryId = `GHSA-fp-${stamp}`;
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: T(0),
        isMalicious: true,
        aliases: [],
        summary: 'summary',
        raw: {},
      },
    });
  });

  afterAll(async () => {
    if (!db) return;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.user.deleteMany({ where: { id: { in: userIds } } });
    await db.osvAdvisory.delete({ where: { id: advisoryId } });
    await db.team.delete({ where: { id: teamId } });
    await db.$disconnect();
  });

  it('keeps one row per (finding, openedAt) and allows other openings of the same finding', async () => {
    const p = await project();
    const f = await finding(p);
    await period(f, p);
    await expect(period(f, p)).rejects.toMatchObject({ code: 'P2002' });
    await period(f, p, { openedAt: T(3) });
    expect(await count(f)).toBe(2);
    // The same instant on another finding is fine.
    const p2 = await project();
    const f2 = await finding(p2);
    await period(f2, p2);
    expect(await count(f2)).toBe(1);
  });

  it('removes its rows with the finding, and only those of that finding', async () => {
    const p = await project();
    const f = await finding(p);
    await period(f, p);
    const p2 = await project();
    const f2 = await finding(p2);
    await period(f2, p2);
    await db.projectFinding.delete({ where: { id: f } });
    expect(await count(f)).toBe(0);
    expect(await count(f2)).toBe(1);
  });

  it('removes its rows when the project is deleted (finding cascade), though projectId has no foreign key', async () => {
    const p = await project();
    const f = await finding(p);
    await period(f, p);
    await db.supplyChainProject.delete({ where: { id: p } });
    expect(await count(f)).toBe(0);
    const keys = await db.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_constraint
      WHERE conrelid = 'project_finding_periods'::regclass AND contype = 'f'`;
    expect(Number(keys[0]?.n)).toBe(2); // findingId and acknowledgedById only
  });

  it('sets only acknowledgedById to NULL when the user is deleted', async () => {
    const p = await project();
    const f = await finding(p);
    const u = await user();
    const row = await period(f, p, { acknowledgedById: u });
    expect(row.acknowledgedById).toBe(u);
    await db.user.delete({ where: { id: u } });
    const after = await db.projectFindingPeriod.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(after.acknowledgedById).toBeNull();
    expect(after.acknowledgedAt?.getTime()).toBe(T(11).getTime());
    expect(after.resolvedAt.getTime()).toBe(T(10).getTime());
  });

  it('refuses a period of a finding that does not exist', async () => {
    await expect(
      period('00000000-0000-7000-8000-000000000000', 'x')
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('keeps two openings one millisecond apart, with their times as written', async () => {
    const p = await project();
    const f = await finding(p);
    const at = [
      new Date('2026-11-01T00:00:01.001Z'),
      new Date('2026-11-01T00:00:01.002Z'),
    ];
    for (const openedAt of at) await period(f, p, { openedAt });
    const rows = await db.projectFindingPeriod.findMany({
      where: { findingId: f },
      orderBy: { openedAt: 'asc' },
    });
    expect(rows.map(r => r.openedAt)).toEqual(at);
  });

  it('has the indexes of the history read, of the person lookup and of the cascade', async () => {
    const defs = (
      await db.$queryRaw<{ indexdef: string }[]>`
        SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'project_finding_periods'`
    ).map(r => r.indexdef);
    expect(
      defs.some(
        d => d.includes('UNIQUE') && d.includes('("findingId", "openedAt")')
      )
    ).toBe(true);
    expect(defs.some(d => d.includes('("projectId", "resolvedAt")'))).toBe(
      true
    );
    expect(defs.some(d => d.includes('("acknowledgedById")'))).toBe(true);
  });
});
