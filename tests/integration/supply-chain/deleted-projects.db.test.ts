// @vitest-environment node
/**
 * What a deleted project (or a deleted team's project) leaves is removed 30 days after the deletion, without a GitHub
 * App: the lockfile findings with their closed periods, the workflow findings, the snapshots and the component sets.
 * The project row and its tokens stay. Two purges at once neither deadlock nor fail, and the purge waits for the
 * project's lock like every writer of its findings.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/deleted-projects.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { purgeDeletedProjectFindings } from '@/app/lib/supply-chain/deleted-projects';
import { purgeDeletedProjectFindings as viaMaintenance } from '@/app/lib/github-app/maintenance';
import { lockProject } from '@/app/lib/supply-chain/findings';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)('the purge of deleted projects and teams', () => {
  let db: PrismaClient;
  let db2: PrismaClient;
  const stamp = Date.now();
  let seq = 0;
  const teams: string[] = [];
  const advisoryIds: string[] = [];
  const now = new Date();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);

  const team = async (o: { deletedAt?: Date; isActive?: boolean } = {}) => {
    const t = await db.team.create({
      data: {
        name: `dp-${stamp}-${++seq}`,
        slug: `dp-${stamp}-${seq}`,
        deletedAt: o.deletedAt ?? null,
        isActive: o.isActive ?? true,
      },
    });
    teams.push(t.id);
    return t.id;
  };

  /** A project with one of everything that the purge removes, and a token. */
  const project = async (teamId: string, deletedAt: Date | null = null) => {
    const n = `dp-${stamp}-${++seq}`;
    const p = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n, deletedAt },
    });
    const advisoryId = `GHSA-dp-${stamp}-${seq}`;
    advisoryIds.push(advisoryId);
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: now,
        syncedAt: now,
        isMalicious: true,
        aliases: [],
        raw: {},
      },
    });
    const f = await db.projectFinding.create({
      data: {
        projectId: p.id,
        advisoryId,
        ecosystem: 'npm',
        name: 'left-pad',
        version: '1.0.0',
        isMalicious: true,
        openedAt: ago(100),
        resolvedAt: ago(90),
      },
    });
    await db.projectFindingPeriod.create({
      data: {
        findingId: f.id,
        projectId: p.id,
        isMalicious: true,
        openedAt: ago(200),
        resolvedAt: ago(150),
      },
    });
    await db.workflowFinding.create({
      data: {
        projectId: p.id,
        key: `k-${seq}`,
        rule: 'unpinned-action',
        severity: 'high',
        path: '.github/workflows/ci.yml',
        line: 7,
      },
    });
    const set = await db.componentSet.create({
      data: {
        projectId: p.id,
        digest: `dp-${stamp}-${seq}`,
        componentCount: 1,
        components: {
          create: [{ ecosystem: 'npm', name: 'left-pad', version: '1.0.0' }],
        },
      },
    });
    await db.dependencySnapshot.create({
      data: {
        projectId: p.id,
        componentSetId: set.id,
        ref: 'main',
        lockfileKind: 'pnpm-lock',
      },
    });
    const t = generateProjectToken();
    await db.projectToken.create({
      data: {
        projectId: p.id,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(now.getTime() + 365 * DAY),
      },
    });
    return p.id;
  };
  /** Rows the purge removes, in the order: findings, periods, workflow findings, snapshots, sets, components. */
  const left = async (projectId: string) => [
    await db.projectFinding.count({ where: { projectId } }),
    await db.projectFindingPeriod.count({ where: { projectId } }),
    await db.workflowFinding.count({ where: { projectId } }),
    await db.dependencySnapshot.count({ where: { projectId } }),
    await db.componentSet.count({ where: { projectId } }),
    await db.setComponent.count({ where: { componentSet: { projectId } } }),
  ];
  const ALL = [1, 1, 1, 1, 1, 1];
  const NONE = [0, 0, 0, 0, 0, 0];
  const kept = async (projectId: string) => ({
    project: await db.supplyChainProject.count({ where: { id: projectId } }),
    tokens: await db.projectToken.count({ where: { projectId } }),
  });
  const purge = (client = db) => purgeDeletedProjectFindings(client, () => now);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    db2 = createPrismaClient({}, { connectionString: url, max: 10 });
  });
  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.osvAdvisory.deleteMany({ where: { id: { in: advisoryIds } } });
    await db.$disconnect();
    await db2.$disconnect();
  });

  it('is the same function for the GitHub App maintenance', () => {
    expect(viaMaintenance).toBe(purgeDeletedProjectFindings);
  });

  it('removes the data of a project deleted 31 days ago down to the closed periods, keeps 29 days, and keeps the project and its token', async () => {
    const t = await team();
    const old = await project(t, ago(31));
    const recent = await project(t, ago(29));
    const live = await project(t);
    const result = await purge();
    expect(result.failed).toBe(0);
    expect(await left(old)).toEqual(NONE);
    expect(await kept(old)).toEqual({ project: 1, tokens: 1 });
    expect(await left(recent)).toEqual(ALL);
    expect(await left(live)).toEqual(ALL);
  });

  it('works without any GitHub App row at all, and a second run finds nothing more of it', async () => {
    const t = await team();
    const old = await project(t, ago(60));
    expect(await db.githubInstallation.count({ where: { teamId: t } })).toBe(0);
    await purge();
    expect(await left(old)).toEqual(NONE);
    const again = await purge();
    expect(again.failed).toBe(0);
  });

  it('removes the projects of a team deleted 31 days ago, and keeps 29 days', async () => {
    const gone = await team({ deletedAt: ago(31) });
    const recent = await team({ deletedAt: ago(29) });
    const a = await project(gone);
    const b = await project(gone);
    const c = await project(recent);
    await purge();
    expect(await left(a)).toEqual(NONE);
    expect(await left(b)).toEqual(NONE);
    expect(await kept(a)).toEqual({ project: 1, tokens: 1 });
    expect(await left(c)).toEqual(ALL);
  });

  it('does not touch a live team, a team that is only inactive, or the rows of another team', async () => {
    const live = await team();
    const inactive = await team({ isActive: false });
    const other = await team({ deletedAt: ago(31) });
    const a = await project(live);
    const b = await project(inactive);
    const c = await project(other);
    const d = await project(live);
    // a project that was deleted long ago in the live team is removed, its sibling is not
    await db.supplyChainProject.update({
      where: { id: d },
      data: { deletedAt: ago(40) },
    });
    await purge();
    expect(await left(a)).toEqual(ALL);
    expect(await left(b)).toEqual(ALL);
    expect(await left(c)).toEqual(NONE);
    expect(await left(d)).toEqual(NONE);
  });

  it('two purges at once neither deadlock nor fail, and everything is gone', async () => {
    const t = await team({ deletedAt: ago(40) });
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await project(t));
    const [x, y] = await Promise.all([purge(db), purge(db2)]);
    expect(x.failed).toBe(0);
    expect(y.failed).toBe(0);
    for (const id of ids) expect(await left(id)).toEqual(NONE);
  });

  it('waits for the lock of the project that a writer of its findings holds', async () => {
    const t = await team();
    const id = await project(t, ago(40));
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>(r => (entered = r));
    const writer = db2.$transaction(
      async tx => {
        await lockProject(tx, id);
        entered();
        await held;
      },
      { timeout: 30_000 }
    );
    await inside;
    let done = false;
    const purging = purge().then(r => {
      done = true;
      return r;
    });
    // longer than the 5 s after which Prisma gives a transaction up by default
    await new Promise(r => setTimeout(r, 6_000));
    expect(done).toBe(false);
    expect(await left(id)).toEqual(ALL);
    release();
    await writer;
    expect((await purging).failed).toBe(0);
    expect(await left(id)).toEqual(NONE);
  }, 30_000);
});
