// @vitest-environment node
/**
 * The history marks an item that was confirmed whose link to the person is gone (`acknowledgerUnlinked`): the
 * retention of the audit log removed it, or the user row was deleted. A user who is only marked deleted keeps the link
 * and is not this case; neither is an item that nobody confirmed, nor one whose person is known.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-history-unlinked.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { listFindingHistory } from '@/app/lib/supply-chain/finding-history';
import { unlinkOldAcknowledgers } from '@/app/lib/audit/acknowledger-retention';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2098-07-08T09:10:11.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

describe.skipIf(!url)('history: the person is no longer recorded', () => {
  let db: PrismaClient;
  let teamId: string;
  let viewer: string;
  let alice: string;
  let erased: string;
  const stamp = Date.now();
  let seq = 0;
  const advisoryIds: string[] = [];

  const person = async (name: string, deletedAt: Date | null = null) =>
    (
      await db.user.create({
        data: {
          email: `hu-${stamp}-${++seq}@example.test`,
          passwordHash: 'x',
          name,
          deletedAt,
        },
      })
    ).id;
  const project = async () => {
    const n = `hu-${stamp}-${++seq}`;
    return (
      await db.supplyChainProject.create({
        data: { teamId, name: n, slug: n },
      })
    ).id;
  };
  const finding = async (
    projectId: string,
    by: string | null,
    at: Date | null,
    malicious = true
  ) => {
    const advisoryId = `GHSA-hu-${stamp}-${++seq}`;
    advisoryIds.push(advisoryId);
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: ago(900),
        isMalicious: malicious,
        aliases: [],
        raw: {},
      },
    });
    return db.projectFinding.create({
      data: {
        projectId,
        advisoryId,
        ecosystem: 'npm',
        name: 'left-pad',
        version: '1.0.0',
        isMalicious: malicious,
        openedAt: ago(800),
        resolvedAt: ago(700),
        acknowledgedAt: at,
        acknowledgedById: by,
      },
    });
  };
  const items = async (projectId: string) =>
    (await listFindingHistory(db, viewer, projectId))!.items;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    teamId = (
      await db.team.create({
        data: { name: `hu-${stamp}`, slug: `hu-${stamp}` },
      })
    ).id;
    viewer = await person('Viewer');
    alice = await person('Alice');
    erased = await person('Erased', ago(1));
    for (const userId of [viewer, alice, erased])
      await db.teamMember.create({ data: { userId, teamId, role: 'MEMBER' } });
  });
  afterAll(async () => {
    if (!db) return;
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    await db.team.delete({ where: { id: teamId } });
    await db.user.deleteMany({
      where: { id: { in: [viewer, alice, erased] } },
    });
    await db.$disconnect();
  });

  it('marks a confirmed item whose person is gone, as deleted and unlinked', async () => {
    const p = await project();
    await finding(p, null, ago(400));
    const [item] = await items(p);
    expect(item).toMatchObject({
      acknowledgedBy: { kind: 'deleted' },
      acknowledgerUnlinked: true,
    });
    expect(item!.acknowledgedAt).toEqual(ago(400));
  });

  it('marks it after the retention removed the link, and not before', async () => {
    const p = await project();
    await finding(p, alice, ago(400));
    expect((await items(p))[0]).toMatchObject({
      acknowledgedBy: { kind: 'named', name: 'Alice' },
    });
    expect((await items(p))[0]).not.toHaveProperty('acknowledgerUnlinked');
    await unlinkOldAcknowledgers(db, { now: NOW });
    expect((await items(p))[0]).toMatchObject({
      acknowledgedBy: { kind: 'deleted' },
      acknowledgerUnlinked: true,
    });
  });

  it('does not mark a user who is only marked deleted (the link is still there)', async () => {
    const p = await project();
    await finding(p, erased, ago(400));
    const [item] = await items(p);
    expect(item!.acknowledgedBy).toEqual({ kind: 'deleted' });
    expect(item).not.toHaveProperty('acknowledgerUnlinked');
  });

  it('does not mark an item that nobody confirmed, nor one whose person is known', async () => {
    const p = await project();
    await finding(p, null, null, false);
    const q = await project();
    await finding(q, alice, ago(10));
    const [auto] = await items(p);
    expect(auto!.acknowledgedBy).toBeNull();
    expect(auto).not.toHaveProperty('acknowledgerUnlinked');
    expect((await items(q))[0]).not.toHaveProperty('acknowledgerUnlinked');
  });

  it('marks a period that lost its person too', async () => {
    const p = await project();
    const f = await finding(p, null, null, true);
    // a closed period of a finding that came back, confirmed once and unlinked
    await db.projectFinding.update({
      where: { id: f.id },
      data: { resolvedAt: null },
    });
    await db.projectFindingPeriod.create({
      data: {
        findingId: f.id,
        projectId: p,
        isMalicious: true,
        openedAt: ago(800),
        resolvedAt: ago(700),
        acknowledgedAt: ago(690),
        acknowledgedById: null,
      },
    });
    const [item] = await items(p);
    expect(item).toMatchObject({
      recurred: true,
      acknowledgedBy: { kind: 'deleted' },
      acknowledgerUnlinked: true,
    });
  });
});
