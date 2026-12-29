// @vitest-environment node
/**
 * The history of a project (ADR-0023 section 5) with the closed periods of `project_finding_periods` in it: a response
 * that was confirmed, came back and was resolved again is two items, the earlier one with its person and time; what is
 * left to the inbox, the join on the project id, the people who are not shown, the purge, and the paging across both
 * tables.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-history-periods.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { reopenFindings } from '@/app/lib/supply-chain/findings';
import { purgeDeletedProjectFindings } from '@/app/lib/github-app/maintenance';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const T = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n));
const DAY = 86_400_000;

describe.skipIf(!url)('finding history with closed periods', () => {
  let db: PrismaClient;
  let route: { GET: Handler };
  const stamp = `${Date.now()}`;
  let seq = 0;
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: string[] = [];
  let teamA: string;
  let teamB: string;

  const call = callerFor(users, { clientIp: '198.51.100.72' });
  const history = (as: string | null, projectId: string, query = '') =>
    call(
      route.GET,
      'GET',
      `/api/supply-chain/projects/${projectId}/history${query}`,
      { as, params: { id: projectId } }
    );

  const project = async (teamId = teamA) =>
    (
      await db.supplyChainProject.create({
        data: {
          teamId,
          name: `hp-${stamp}-${++seq}`,
          slug: `hp-${stamp}-${seq}`,
        },
      })
    ).id;
  const advisory = async (malicious = false) => {
    const id = `GHSA-hp-${stamp}-${++seq}`;
    await db.osvAdvisory.create({
      data: {
        id,
        modified: T(0),
        isMalicious: malicious,
        aliases: [],
        summary: `summary ${id}`,
        raw: {},
      },
    });
    return id;
  };
  interface F {
    malicious?: boolean;
    version?: string;
    resolvedAt?: Date | null;
    openedAt?: Date;
    acknowledgedAt?: Date | null;
    acknowledgedById?: string | null;
  }
  const finding = async (projectId: string, o: F = {}) =>
    db.projectFinding.create({
      data: {
        projectId,
        advisoryId: await advisory(o.malicious ?? false),
        ecosystem: 'npm',
        name: 'left-pad',
        version: o.version ?? '1.0.0',
        isMalicious: o.malicious ?? false,
        resolvedAt: o.resolvedAt === undefined ? T(10) : o.resolvedAt,
        acknowledgedAt: o.acknowledgedAt ?? null,
        acknowledgedById: o.acknowledgedById ?? null,
        firstSeenAt: T(1),
        openedAt: o.openedAt ?? T(2),
      },
    });
  const period = (
    findingId: string,
    projectId: string,
    o: {
      resolvedAt?: Date;
      openedAt?: Date;
      malicious?: boolean;
      acknowledgedAt?: Date | null;
      acknowledgedById?: string | null;
    } = {}
  ) =>
    db.projectFindingPeriod.create({
      data: {
        findingId,
        projectId,
        isMalicious: o.malicious ?? false,
        openedAt: o.openedAt ?? T(2),
        resolvedAt: o.resolvedAt ?? T(5),
        acknowledgedAt: o.acknowledgedAt ?? null,
        acknowledgedById: o.acknowledgedById ?? null,
      },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const team = async (name: string) => {
      const t = await db.team.create({
        data: { name: `${name}-${stamp}`, slug: `${name}-${stamp}` },
      });
      teams.push(t.id);
      return t.id;
    };
    teamA = await team('hpa');
    teamB = await team('hpb');
    const person = async (
      key: string,
      teamId: string,
      o: { deletedAt?: Date } = {}
    ) => {
      const user = await db.user.create({
        data: {
          email: `${key}-hp-${stamp}@example.test`,
          passwordHash: 'x',
          name: key,
          deletedAt: o.deletedAt ?? null,
        },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId, role: 'OWNER' },
      });
      users[key] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
    };
    await person('owner', teamA);
    await person('ownerB', teamB);
    await person('alice', teamA);
    await person('erased', teamA, { deletedAt: new Date() });
    route = await import('@/app/api/supply-chain/projects/[id]/history/route');
  });

  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.osvAdvisory.deleteMany({
      where: { id: { startsWith: `GHSA-hp-${stamp}` } },
    });
    await db.user.deleteMany({
      where: { email: { endsWith: `-hp-${stamp}@example.test` } },
    });
    await db.$disconnect();
  });

  it('shows confirmed, back, resolved again as two items, the earlier one with its person and time', async () => {
    const p = await project();
    const ackAt = new Date(Date.now() - 20 * DAY);
    const f = await finding(p, {
      malicious: true,
      openedAt: new Date(Date.now() - 30 * DAY),
      resolvedAt: new Date(Date.now() - 19 * DAY),
      acknowledgedAt: ackAt,
      acknowledgedById: users['alice']!.id,
    });
    await db.$transaction(tx =>
      reopenFindings(
        tx,
        p,
        [
          {
            advisoryId: f.advisoryId,
            ecosystem: 'npm',
            name: 'left-pad',
            version: '1.0.0',
          },
        ],
        new Date(Date.now() - 10 * DAY)
      )
    );
    // confirmed again by the owner, and resolved again
    await db.projectFinding.update({
      where: { id: f.id },
      data: {
        resolvedAt: new Date(Date.now() - 5 * DAY),
        acknowledgedAt: new Date(Date.now() - 6 * DAY),
        acknowledgedById: users['owner']!.id,
      },
    });
    const { status, body } = await history('owner', p);
    expect(status).toBe(200);
    expect(body.items).toHaveLength(2);
    const [now, before] = body.items;
    expect(now.recurred).toBe(false);
    expect(now.acknowledgedBy).toMatchObject({ kind: 'named', name: 'owner' });
    expect(before.recurred).toBe(true);
    expect(before.acknowledgedBy).toMatchObject({
      kind: 'named',
      name: 'alice',
    });
    expect(new Date(before.acknowledgedAt).getTime()).toBe(ackAt.getTime());
    expect(before.id).not.toBe(now.id);
    // the unit and the order are the old ones
    expect(before.name).toBe('left-pad');
    expect(new Date(now.resolvedAt) > new Date(before.resolvedAt)).toBe(true);
  });

  it('lists a past period that nobody confirmed as recurred, but hides a current unconfirmed compromised row', async () => {
    const p = await project();
    const past = await finding(p, {
      malicious: true,
      version: '2.0.0',
      resolvedAt: null,
    });
    await period(past.id, p, { malicious: true, resolvedAt: T(20) });
    await finding(p, { malicious: true, version: '3.0.0', resolvedAt: T(30) });
    const { body } = await history('owner', p);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      version: '2.0.0',
      isMalicious: true,
      recurred: true,
      acknowledgedAt: null,
      acknowledgedBy: null,
    });
  });

  it('makes one item of a group closed at the same time of which only a part came back', async () => {
    const p = await project();
    const stays = await finding(p, { version: '4.0.0', resolvedAt: T(40) });
    const back = await finding(p, { version: '4.0.0', resolvedAt: null });
    await period(back.id, p, { resolvedAt: T(40) });
    const { body } = await history('owner', p);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ advisoryCount: 2, recurred: true });
    expect(
      body.items[0].advisories.map((a: { id: string }) => a.id).sort()
    ).toEqual([stays.advisoryId, back.advisoryId].sort());
  });

  it('shows the detection time and the kind of the period, not those of the finding as it is now', async () => {
    const p = await project();
    const f = await finding(p, {
      malicious: true,
      resolvedAt: null,
      openedAt: T(30),
    });
    await period(f.id, p, {
      malicious: false,
      openedAt: T(3),
      resolvedAt: T(5),
    });
    const { body } = await history('owner', p);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      isMalicious: false,
      openedAt: T(3).toISOString(),
      resolvedAt: T(5).toISOString(),
    });
  });

  it('pages over periods of different times without a repeat', async () => {
    const p = await project();
    const f = await finding(p, { resolvedAt: null });
    for (let i = 0; i < 60; i++)
      await period(f.id, p, { openedAt: T(i), resolvedAt: T(100 + i) });
    const first = (await history('owner', p)).body;
    const second = (await history('owner', p, `?cursor=${first.nextCursor}`))
      .body;
    const at = [...first.items, ...second.items].map(
      (i: { resolvedAt: string }) => i.resolvedAt
    );
    expect([first.items.length, second.items.length]).toEqual([50, 10]);
    expect(new Set(at).size).toBe(60);
    expect(second.nextCursor).toBeNull();
  });

  it('leaves a period out of both histories when its project id is not the finding project id', async () => {
    const a = await project();
    const b = await project();
    const f = await finding(a, { resolvedAt: null });
    await period(f.id, b, { resolvedAt: T(50) });
    expect((await history('owner', a)).body.items).toHaveLength(0);
    expect((await history('owner', b)).body.items).toHaveLength(0);
  });

  it('is 404 for another team, with periods in the project', async () => {
    const p = await project();
    const f = await finding(p, { resolvedAt: null });
    await period(f.id, p);
    expect((await history('ownerB', p)).status).toBe(404);
    expect((await history(null, p)).status).toBe(401);
  });

  it('does not show the name of a deleted user in a past period, and carries no email or user id', async () => {
    const p = await project();
    const f = await finding(p, { malicious: true, resolvedAt: null });
    await period(f.id, p, {
      malicious: true,
      acknowledgedAt: T(60),
      acknowledgedById: users['erased']!.id,
    });
    const r = await history('owner', p);
    expect(r.body.items[0].acknowledgedBy).toEqual({ kind: 'deleted' });
    const raw = JSON.stringify(r.body);
    expect(raw).not.toContain('erased');
    expect(raw).not.toContain('@example.test');
    expect(raw).not.toContain(users['erased']!.id);
    expect(raw).not.toMatch(/acknowledgedById|"email"|"userId"/);
  });

  it('loses its periods when the project is purged 30 days after its deletion', async () => {
    const p = await project();
    const f = await finding(p, { resolvedAt: null });
    await period(f.id, p);
    await db.supplyChainProject.update({
      where: { id: p },
      data: { deletedAt: new Date(Date.now() - 31 * DAY) },
    });
    await purgeDeletedProjectFindings(db, () => new Date());
    expect(
      await db.projectFindingPeriod.count({ where: { projectId: p } })
    ).toBe(0);
  });

  it('pages over both tables with items closed at the same time, without a repeat or a gap', async () => {
    const p = await project();
    const adv = await advisory();
    const when = T(70);
    // 60 current rows and 60 closed periods (of 60 other findings), versions interleaved, all closed at `when`
    await db.$executeRaw`
      INSERT INTO project_findings (id, "projectId", "advisoryId", ecosystem, name, version, "isMalicious",
        "firstSeenAt", "openedAt", "resolvedAt")
      SELECT gen_random_uuid()::text, ${p}, ${adv}, 'npm', 'page-pkg', 'v' || lpad(g::text, 3, '0'), false,
        ${T(1)}::timestamp, ${T(2)}::timestamp, CASE WHEN g % 2 = 0 THEN ${when}::timestamp END
      FROM generate_series(1, 120) AS g`;
    await db.$executeRaw`
      INSERT INTO project_finding_periods (id, "findingId", "projectId", "isMalicious", "openedAt", "resolvedAt")
      SELECT gen_random_uuid()::text, f.id, f."projectId", false, ${T(2)}::timestamp, ${when}::timestamp
      FROM project_findings f WHERE f."projectId" = ${p} AND f."resolvedAt" IS NULL`;
    const seen: string[] = [];
    const versions: string[] = [];
    let cursor: string | null = null;
    let recurred = 0;
    for (let page = 0; page < 10; page++) {
      const r: Awaited<ReturnType<typeof history>> = await history(
        'owner',
        p,
        cursor ? `?cursor=${cursor}` : ''
      );
      expect(r.status).toBe(200);
      for (const i of r.body.items) {
        seen.push(i.id);
        versions.push(i.version);
        if (i.recurred) recurred++;
      }
      cursor = r.body.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect(new Set(versions).size).toBe(120);
    expect(recurred).toBe(60);
  });
});
