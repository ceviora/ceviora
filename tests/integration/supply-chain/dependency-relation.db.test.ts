// @vitest-environment node
/**
 * Direct, transitive or unknown (ADR-0033 section 1) in the dependency list and in the inbox, against a real
 * PostgreSQL: a set with a direct row knows, one without does not, and a version that is not in the lockfile shown for
 * the project says nothing.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/dependency-relation.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { listProjectDependencies } from '@/app/lib/supply-chain/project-dependencies';
import { listTeamFindings } from '@/app/lib/supply-chain/team-findings';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 86_400_000;

describe.skipIf(!url)('how a package came into the project', () => {
  let db: PrismaClient;
  const stamp = `${Date.now()}`;
  let seq = 0;
  let teamId: string;
  let userId: string;
  let advisoryId: string;

  const project = async () =>
    (
      await db.supplyChainProject.create({
        data: {
          teamId,
          name: `r-${stamp}-${++seq}`,
          slug: `r-${stamp}-${seq}`,
        },
      })
    ).id;
  const set = async (
    projectId: string,
    packages: [name: string, direct: boolean][]
  ) =>
    (
      await db.componentSet.create({
        data: {
          projectId,
          digest: `${stamp}-${++seq}`,
          componentCount: packages.length,
          components: {
            createMany: {
              data: packages.map(([name, direct]) => ({
                ecosystem: 'npm',
                name,
                version: '1.0.0',
                direct,
              })),
            },
          },
        },
      })
    ).id;
  const head = async (
    projectId: string,
    packages: [string, boolean][],
    { ref = 'main', kind = 'pnpm-lock', age = 0 } = {}
  ) => {
    const componentSetId = await set(projectId, packages);
    const snapshot = await db.dependencySnapshot.create({
      data: { projectId, componentSetId, ref, lockfileKind: kind },
    });
    await db.projectRefHead.create({
      data: {
        projectId,
        ref,
        snapshotId: snapshot.id,
        lastSeenAt: new Date(Date.now() - age * DAY),
      },
    });
    return componentSetId;
  };
  const finding = (projectId: string, name: string, version = '1.0.0') =>
    db.projectFinding.create({
      data: { projectId, advisoryId, ecosystem: 'npm', name, version },
    });
  const listed = async (projectId: string) => {
    const page = await listProjectDependencies(db, userId, projectId);
    return {
      known: page!.sources.map(s => s.directKnown),
      items: page!.items.map(i => `${i.name} ${i.relation}`),
    };
  };
  const inbox = async (projectId?: string) => {
    const result = await listTeamFindings(
      db,
      userId,
      teamId,
      projectId ? { projectId } : {}
    );
    if (!result || result === 'project-not-found') throw new Error('no list');
    return new Map(
      result.findings.map(f => [
        `${f.project.id} ${f.name}@${f.version}`,
        f.dependency,
      ])
    );
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    teamId = (
      await db.team.create({ data: { name: `r-${stamp}`, slug: `r-${stamp}` } })
    ).id;
    userId = (
      await db.user.create({
        data: { email: `r-${stamp}@example.test`, passwordHash: 'x' },
      })
    ).id;
    await db.teamMember.create({ data: { teamId, userId, role: 'VIEWER' } });
    advisoryId = `GHSA-r-${stamp}`;
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: new Date(),
        isMalicious: false,
        aliases: [],
        raw: {},
      },
    });
  });

  afterAll(async () => {
    if (!db) return;
    await db.projectFinding.deleteMany({ where: { project: { teamId } } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
    await db.$disconnect();
  });

  it('a set with a direct package knows about all of them', async () => {
    const p = await project();
    await head(p, [
      ['a', true],
      ['b', false],
    ]);
    await finding(p, 'a');
    await finding(p, 'b');
    expect(await listed(p)).toEqual({
      known: [true],
      items: ['a direct', 'b transitive'],
    });
    const rows = await inbox(p);
    expect(rows.get(`${p} a@1.0.0`)).toEqual({ relation: 'direct' });
    expect(rows.get(`${p} b@1.0.0`)).toEqual({ relation: 'transitive' });
  });

  it('a set with none never calls a package transitive', async () => {
    const p = await project();
    await head(p, [
      ['a', false],
      ['b', false],
    ]);
    await finding(p, 'b');
    expect(await listed(p)).toEqual({
      known: [false],
      items: ['a unknown', 'b unknown'],
    });
    expect((await inbox(p)).get(`${p} b@1.0.0`)).toEqual({
      relation: 'unknown',
    });
  });

  it('says nothing about a version that the lockfile shown does not have', async () => {
    const p = await project();
    await head(p, [['a', true]]);
    // only a branch that is not shown has it
    await head(p, [['c', true]], { ref: 'refs/pull/1/merge' });
    await finding(p, 'c');
    await finding(p, 'a', '2.0.0');
    const rows = await inbox(p);
    expect(rows.size).toBe(2);
    expect([...rows.values()]).toEqual([undefined, undefined]);
  });

  it('keeps projects of one page apart', async () => {
    const [p, q] = [await project(), await project()];
    await head(p, [['same', true]]);
    await head(q, [
      ['other', true],
      ['same', false],
    ]);
    await finding(p, 'same');
    await finding(q, 'same');
    const rows = await inbox();
    expect(rows.get(`${p} same@1.0.0`)).toEqual({ relation: 'direct' });
    expect(rows.get(`${q} same@1.0.0`)).toEqual({ relation: 'transitive' });
  });

  it('reads a set that is only in the cursor by the same rule', async () => {
    const p = await project();
    const names = Array.from(
      { length: 60 },
      (_, i) => [`n${String(i).padStart(2, '0')}`, i === 0] as [string, boolean]
    );
    const old = await head(p, names);
    const first = await listProjectDependencies(db, userId, p);
    expect(first!.nextCursor).toBeTruthy();
    // a sync between two pages: the head now has another set, which does not know
    const next = await set(p, [['z', false]]);
    const snapshot = await db.dependencySnapshot.create({
      data: {
        projectId: p,
        componentSetId: next,
        ref: 'main',
        lockfileKind: 'pnpm-lock',
      },
    });
    await db.projectRefHead.update({
      where: { projectId_ref: { projectId: p, ref: 'main' } },
      data: { snapshotId: snapshot.id },
    });
    const second = await listProjectDependencies(db, userId, p, {
      s: [old],
      a: ['npm', 'n49', '1.0.0'],
    });
    expect(second!.items).toHaveLength(10);
    expect(new Set(second!.items.map(i => i.relation))).toEqual(
      new Set(['transitive'])
    );
  });
});
