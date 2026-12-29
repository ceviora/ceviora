// @vitest-environment node
/**
 * The cleanup job's news stage against a real PostgreSQL (U-4):
 *  - suspected vendor incidents made from news are deleted 365 days after they were created, and nothing else is: not a
 *    confirmed one, not the vendor's own feed, not a manual one, not one a team acknowledged (the notice is ON DELETE
 *    CASCADE, so deleting the incident would delete the record of the response).
 * Run it on a database of its own (the job deletes old rows of every table it looks after):
 *
 *   docker exec disc-it-pg psql -U postgres -c "CREATE DATABASE nr_it"
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nr_it pnpm exec prisma db push
 *   NEWS_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nr_it DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/news/news-retention.db.test.ts
 *   docker exec disc-it-pg psql -U postgres -c "DROP DATABASE nr_it"
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url =
  process.env['NEWS_IT_DATABASE_URL'] ??
  process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)('news retention in the cleanup job', () => {
  let db: PrismaClient;
  let run: () => Promise<Record<string, number>>;
  const stamp = `${Date.now()}`;
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  const key = (name: string) => `nr-${stamp}-${name}`;
  let vendorId: string;
  let teamId: string;
  let sourceId: string;

  const make = (
    name: string,
    over: {
      confidence: 'confirmed' | 'suspected';
      sourceKind: 'news' | 'vendor_official' | 'manual';
      days: number;
      newsId?: string;
    }
  ) =>
    db.vendorIncident.create({
      data: {
        vendorId,
        sourceKind: over.sourceKind,
        sourceKey: key(name),
        sourceUrl: 'https://news.example/a',
        title: `Acme ${name}`,
        publishedAt: ago(over.days),
        createdAt: ago(over.days),
        confidence: over.confidence,
        newsId: over.newsId ?? null,
      },
    });
  const exists = async (name: string) =>
    (await db.vendorIncident.count({ where: { sourceKey: key(name) } })) === 1;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    const crawlerJobs = await import('@/app/api/_lib/jobs/crawler-jobs');
    run = async () =>
      (await crawlerJobs.processCleanupJob({
        id: 'it',
        data: { daysToKeep: 3650 },
      } as never)) as unknown as Record<string, number>;

    vendorId = (
      await db.saasVendor.create({
        data: { slug: key('v'), displayName: 'Acme', aliases: ['acme'] },
      })
    ).id;
    teamId = (
      await db.team.create({ data: { name: key('t'), slug: key('t') } })
    ).id;
    sourceId = (
      await db.securityNewsSource.create({
        data: { name: key('src'), type: 'RSS', url: 'https://x.example/f' },
      })
    ).id;
  });

  afterAll(async () => {
    if (!db) return;
    await db.vendorIncident.deleteMany({ where: { vendorId } });
    await db.securityNews.deleteMany({ where: { sourceId } });
    await db.securityNewsSource.deleteMany({ where: { id: sourceId } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.saasVendor.deleteMany({ where: { id: vendorId } });
    await db.$disconnect();
  });

  it('deletes only suspected news incidents older than 365 days that no team acknowledged in the last 365 days', async () => {
    const news = await db.securityNews.create({
      data: {
        title: 'Acme breach',
        sourceId,
        externalId: key('n1'),
        publishedAt: ago(400),
        createdAt: ago(1),
      },
    });
    const old = {
      confidence: 'suspected',
      sourceKind: 'news',
      days: 366,
    } as const;
    await make('old', old);
    await make('old-linked', { ...old, newsId: news.id });
    const unacked = await make('old-notified', old);
    await db.teamIncidentNotice.create({
      data: { teamId, incidentId: unacked.id, notifiedAt: ago(366) },
    });
    const acked = await make('old-acked', old);
    await db.teamIncidentNotice.create({
      data: {
        teamId,
        incidentId: acked.id,
        notifiedAt: ago(366),
        acknowledgedAt: ago(300),
      },
    });
    // acknowledged, but more than 365 days ago: the response is itself old, so the incident goes (U-6)
    const ackedLongAgo = await make('old-acked-long-ago', old);
    await db.teamIncidentNotice.create({
      data: {
        teamId,
        incidentId: ackedLongAgo.id,
        notifiedAt: ago(500),
        acknowledgedAt: ago(366),
      },
    });
    await make('young', { ...old, days: 364 });
    await make('confirmed-news', { ...old, confidence: 'confirmed' });
    await make('confirmed-official', {
      confidence: 'confirmed',
      sourceKind: 'vendor_official',
      days: 700,
    });
    await make('suspected-official', {
      confidence: 'suspected',
      sourceKind: 'vendor_official',
      days: 700,
    });
    await make('suspected-manual', {
      confidence: 'suspected',
      sourceKind: 'manual',
      days: 700,
    });

    const result = await run();

    expect(result['deletedSuspectedIncidents']).toBeGreaterThanOrEqual(4);
    for (const gone of [
      'old',
      'old-linked',
      'old-notified',
      'old-acked-long-ago',
    ])
      expect(await exists(gone), gone).toBe(false);
    for (const kept of [
      'old-acked',
      'young',
      'confirmed-news',
      'confirmed-official',
      'suspected-official',
      'suspected-manual',
    ])
      expect(await exists(kept), kept).toBe(true);
    // the cascade: the unacknowledged notice went with its incident, the acknowledged one stayed
    expect(
      await db.teamIncidentNotice.count({ where: { incidentId: unacked.id } })
    ).toBe(0);
    expect(
      await db.teamIncidentNotice.count({ where: { incidentId: acked.id } })
    ).toBe(1);
    // the article itself is not touched by this stage
    expect(await db.securityNews.count({ where: { id: news.id } })).toBe(1);
  });

  it('does not delete anything more on a second run', async () => {
    const before = await db.vendorIncident.count({ where: { vendorId } });
    await run();
    expect(await db.vendorIncident.count({ where: { vendorId } })).toBe(before);
  });

  describe('what a team sees of an old suspected incident (U-6)', () => {
    let memberId: string;
    let otherTeamId: string;
    let otherMemberId: string;
    const titles = (rows: Array<{ title: string }> | null) =>
      (rows ?? []).map(r => r.title).sort();

    beforeAll(async () => {
      const user = async (n: string) =>
        (
          await db.user.create({
            data: {
              email: `${key(n)}@example.test`,
              passwordHash: 'x',
              name: n,
              role: 'USER',
            },
          })
        ).id;
      memberId = await user('m1');
      otherMemberId = await user('m2');
      otherTeamId = (
        await db.team.create({ data: { name: key('t2'), slug: key('t2') } })
      ).id;
      await db.teamMember.create({
        data: { userId: memberId, teamId, role: 'MEMBER' },
      });
      await db.teamMember.create({
        data: { userId: otherMemberId, teamId: otherTeamId, role: 'MEMBER' },
      });
      for (const id of [teamId, otherTeamId])
        await db.teamVendor.create({ data: { teamId: id, vendorId } });
    });

    afterAll(async () => {
      await db.teamVendor.deleteMany({ where: { vendorId } });
      await db.teamMember.deleteMany({
        where: { userId: { in: [memberId, otherMemberId] } },
      });
      await db.team.deleteMany({ where: { id: otherTeamId } });
      await db.user.deleteMany({
        where: { id: { in: [memberId, otherMemberId] } },
      });
    });

    it('lists it only for a team that acknowledged it; young, confirmed and manual ones stay listed for everyone', async () => {
      const { listTeamIncidents, listTeamOpenIncidents } =
        await import('@/app/lib/vendors/service');
      const mk = (name: string, over: Parameters<typeof make>[1]) =>
        make(`vis-${name}`, over);
      const oldSuspected = {
        confidence: 'suspected',
        sourceKind: 'news',
        days: 400,
      } as const;
      await mk('old-open', oldSuspected); // nobody acknowledged
      const ackedByTeam = await mk('old-acked-by-team', oldSuspected);
      await db.teamIncidentNotice.create({
        data: {
          teamId,
          incidentId: ackedByTeam.id,
          notifiedAt: ago(399),
          acknowledgedAt: ago(10),
        },
      });
      const openNotice = await mk('old-open-notice', oldSuspected);
      await db.teamIncidentNotice.create({
        data: { teamId, incidentId: openNotice.id, notifiedAt: ago(399) },
      });
      await mk('young', { ...oldSuspected, days: 364 });
      await mk('old-confirmed', { ...oldSuspected, confidence: 'confirmed' });
      await mk('old-manual', { ...oldSuspected, sourceKind: 'manual' });

      const mine = titles(
        (await listTeamIncidents(db, memberId, teamId))?.incidents ?? null
      );
      const theirs = titles(
        (await listTeamIncidents(db, otherMemberId, otherTeamId))?.incidents ??
          null
      );
      const always = [
        'Acme vis-old-confirmed',
        'Acme vis-old-manual',
        'Acme vis-young',
      ];
      // the team that acknowledged sees it; nobody else sees the two that nobody acknowledged
      expect(mine.filter(t => t.startsWith('Acme vis-'))).toEqual(
        [...always, 'Acme vis-old-acked-by-team'].sort()
      );
      expect(theirs.filter(t => t.startsWith('Acme vis-'))).toEqual(always);

      // the inbox (open notices): the old open one is not shown
      const open = await listTeamOpenIncidents(db, memberId, teamId);
      expect(
        titles(open?.incidents ?? []).filter(t => t.includes('vis-'))
      ).toEqual([]);
    });

    it('moves with the clock: the same incident is listed on day 364 and hidden on day 366 (now is injected)', async () => {
      const { listTeamIncidents } = await import('@/app/lib/vendors/service');
      const row = await make('vis-clock', {
        confidence: 'suspected',
        sourceKind: 'news',
        days: 0,
      });
      const at = (days: number) => new Date(Date.now() + days * DAY);
      const has = async (days: number) =>
        titles(
          (await listTeamIncidents(db, memberId, teamId, at(days)))
            ?.incidents ?? null
        ).includes(row.title);
      expect(await has(364)).toBe(true);
      expect(await has(366)).toBe(false);
    });
  });
});
