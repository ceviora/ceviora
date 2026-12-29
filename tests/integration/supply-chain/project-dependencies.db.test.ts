// @vitest-environment node
/**
 * The list of the packages of a project that are checked (ADR-0023 section 5, "Checked dependencies") against a real
 * PostgreSQL: who may read it, which lockfile it shows, the paging, and what the project list counts.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/project-dependencies.db.test.ts
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import type { DependencyPage } from '@/app/lib/supply-chain/project-dependencies';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const DAY = 86_400_000;

describe.skipIf(!url)('checked dependencies against PostgreSQL', () => {
  let db: PrismaClient;
  let route: { GET: Handler };
  let listRoute: { GET: Handler };
  const stamp = `${Date.now()}`;
  let seq = 0;
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: string[] = [];
  let teamA: string;
  let teamB: string;

  const call = callerFor(users, { clientIp: '198.51.100.72' });
  const read = (as: string | null, projectId: string, cursor?: string) =>
    call(
      route.GET,
      'GET',
      `/api/supply-chain/projects/${projectId}/dependencies${cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`}`,
      { as, params: { id: projectId } }
    );
  const page = async (as: string, projectId: string, cursor?: string) => {
    const res = await read(as, projectId, cursor);
    expect(res.status).toBe(200);
    return res.body as unknown as DependencyPage;
  };
  const project = async (teamId = teamA, deletedAt: Date | null = null) =>
    (
      await db.supplyChainProject.create({
        data: {
          teamId,
          name: `d-${stamp}-${++seq}`,
          slug: `d-${stamp}-${seq}`,
          deletedAt,
        },
      })
    ).id;
  /** A head of `ref` whose set has the given packages. */
  const head = async (
    projectId: string,
    names: [string, string][],
    over: { ref?: string; kind?: string; ecosystem?: string; age?: number } = {}
  ) => {
    const {
      ref = 'main',
      kind = 'cargo-lock',
      ecosystem = 'crates.io',
      age = 0,
    } = over;
    const set = await db.componentSet.create({
      data: {
        projectId,
        digest: `${stamp}-${++seq}`,
        componentCount: names.length,
        components: {
          createMany: {
            data: names.map(([name, version]) => ({
              ecosystem,
              name,
              version,
            })),
          },
        },
      },
    });
    const snapshot = await db.dependencySnapshot.create({
      data: { projectId, componentSetId: set.id, ref, lockfileKind: kind },
    });
    const at = {
      snapshotId: snapshot.id,
      lastSeenAt: new Date(Date.now() - age * DAY),
    };
    await db.projectRefHead.upsert({
      where: { projectId_ref: { projectId, ref } },
      create: { projectId, ref, ...at },
      update: at,
    });
    return set.id;
  };
  const names = (p: DependencyPage) =>
    p.items.map(i => `${i.name}@${i.version}`);

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    route =
      (await import('@/app/api/supply-chain/projects/[id]/dependencies/route')) as unknown as {
        GET: Handler;
      };
    listRoute =
      (await import('@/app/api/supply-chain/projects/route')) as unknown as {
        GET: Handler;
      };
    for (const name of ['viewer', 'outsider', 'left']) {
      const email = `dep-${name}-${stamp}@example.invalid`;
      const user = await db.user.create({
        data: { email, name, passwordHash: 'x' },
      });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email, role: 'USER' }),
      };
    }
    for (const n of ['a', 'b'])
      teams.push(
        (
          await db.team.create({
            data: { name: `dep-${n}-${stamp}`, slug: `dep-${n}-${stamp}` },
          })
        ).id
      );
    [teamA, teamB] = teams as [string, string];
    await db.teamMember.createMany({
      data: [
        { teamId: teamA, userId: users['viewer']!.id, role: 'VIEWER' },
        { teamId: teamB, userId: users['outsider']!.id, role: 'OWNER' },
        {
          teamId: teamA,
          userId: users['left']!.id,
          role: 'OWNER',
          leftAt: new Date(),
        },
      ],
    });
  });

  afterAll(async () => {
    if (!db) return;
    await db.projectFinding.deleteMany({
      where: { project: { teamId: { in: teams } } },
    });
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.user.deleteMany({
      where: { id: { in: Object.values(users).map(u => u.id) } },
    });
    await db.osvAdvisory.deleteMany({
      where: { id: { contains: `-dep-${stamp}` } },
    });
    await db.$disconnect();
  });

  it('is read by a viewer of the team, and is the same 404 for everyone else', async () => {
    const id = await project();
    await head(id, [['sha2', '0.11.3']]);
    expect((await read(null, id)).status).toBe(401);
    expect((await read('outsider', id)).status).toBe(404);
    expect((await read('left', id)).status).toBe(404);
    expect((await read('viewer', randomUUID())).status).toBe(404);
    expect(
      (await read('viewer', await project(teamA, new Date()))).status
    ).toBe(404);
    const body = await page('viewer', id);
    expect(body).toMatchObject({
      total: 1,
      nextCursor: null,
      sources: [{ lockfileKind: 'cargo-lock', ref: 'main', componentCount: 1 }],
      items: [
        {
          ecosystem: 'crates.io',
          name: 'sha2',
          version: '0.11.3',
          finding: null,
        },
      ],
    });
  });

  it('a project whose lockfile was never read has no source', async () => {
    expect(await page('viewer', await project())).toEqual({
      sources: [],
      total: 0,
      items: [],
      nextCursor: null,
    });
  });

  it('shows the branch, not a pull request or an older branch, and one lockfile per ecosystem', async () => {
    const id = await project();
    await head(id, [['old', '1.0.0']], { ref: 'release', age: 3 });
    await head(id, [['main', '1.0.0']], { age: 1 });
    await head(id, [['pr', '1.0.0']], { ref: 'refs/pull/7/merge' });
    await head(id, [['left-pad', '1.3.0']], {
      ref: 'web',
      kind: 'pnpm-lock',
      ecosystem: 'npm',
      age: 2,
    });
    // the same ecosystem from another kind of lockfile, read earlier
    await head(id, [['gone', '1.0.0']], {
      ref: 'web-old',
      kind: 'package-lock',
      ecosystem: 'npm',
      age: 9,
    });
    const body = await page('viewer', id);
    expect(names(body)).toEqual(['main@1.0.0', 'left-pad@1.3.0']);
    expect(body.sources.map(s => s.ref)).toEqual(['main', 'web']);
    expect(body.total).toBe(2);
  });

  it('leaves out a lockfile that is no longer checked, unless it is the only one', async () => {
    const id = await project();
    await head(id, [['stale', '1.0.0']], {
      ref: 'web',
      kind: 'pnpm-lock',
      ecosystem: 'npm',
      age: 40,
    });
    expect(names(await page('viewer', id))).toEqual(['stale@1.0.0']);
    await head(id, [['main', '1.0.0']]);
    expect(names(await page('viewer', id))).toEqual(['main@1.0.0']);
  });

  it('a pull request that is still checked is not hidden by a branch that left the window', async () => {
    const id = await project();
    await head(id, [['old-main', '1.0.0']], { age: 40 });
    await head(id, [['pr', '1.0.0']], { ref: 'refs/pull/7/merge', age: 1 });
    await head(id, [['left-pad', '1.3.0']], {
      ref: 'web',
      kind: 'pnpm-lock',
      ecosystem: 'npm',
    });
    expect(names(await page('viewer', id))).toEqual([
      'pr@1.0.0',
      'left-pad@1.3.0',
    ]);
  });

  it('shows only the lockfile that was read last when none is in the window', async () => {
    const id = await project();
    await head(id, [['a', '1.0.0']], { age: 50 });
    await head(id, [['b', '1.0.0']], {
      ref: 'web',
      kind: 'pnpm-lock',
      ecosystem: 'npm',
      age: 40,
    });
    expect(names(await page('viewer', id))).toEqual(['b@1.0.0']);
  });

  it('does not mark a version whose only advisory was withdrawn', async () => {
    const id = await project();
    await head(id, [['ok-again', '1.0.0']]);
    const advisoryId = `GHSA-dep-${stamp}-${++seq}`;
    await db.osvAdvisory.create({
      data: {
        id: advisoryId,
        modified: new Date(),
        withdrawn: new Date(),
        isMalicious: true,
        aliases: [],
        raw: {},
      },
    });
    await db.projectFinding.create({
      data: {
        projectId: id,
        advisoryId,
        ecosystem: 'crates.io',
        name: 'ok-again',
        version: '1.0.0',
        isMalicious: true,
      },
    });
    expect((await page('viewer', id)).items[0]!.finding).toBeNull();
  });

  it('marks what the open findings say, a compromised version before a vulnerable one', async () => {
    const id = await project();
    await head(id, [
      ['bad', '1.0.0'],
      ['bad', '2.0.0'],
      ['fixed', '1.0.0'],
      ['weak', '1.0.0'],
    ]);
    const finding = async (
      name: string,
      isMalicious: boolean,
      resolvedAt: Date | null = null
    ) => {
      const advisoryId = `GHSA-dep-${stamp}-${++seq}`;
      await db.osvAdvisory.create({
        data: {
          id: advisoryId,
          modified: new Date(),
          isMalicious,
          aliases: [],
          raw: {},
        },
      });
      await db.projectFinding.create({
        data: {
          projectId: id,
          advisoryId,
          ecosystem: 'crates.io',
          name,
          version: '1.0.0',
          isMalicious,
          resolvedAt,
        },
      });
    };
    await finding('bad', true);
    await finding('bad', false);
    await finding('weak', false);
    await finding('fixed', false, new Date());
    expect(
      (await page('viewer', id)).items.map(i => [i.name, i.version, i.finding])
    ).toEqual([
      ['bad', '1.0.0', 'malicious'],
      ['bad', '2.0.0', null],
      ['fixed', '1.0.0', null],
      ['weak', '1.0.0', 'vulnerable'],
    ]);
  });

  it('pages through every package once, across two lockfiles, and is not disturbed by a sync in between', async () => {
    const id = await project();
    const many = (prefix: string, n: number): [string, string][] =>
      Array.from({ length: n }, (_, i) => [
        `${prefix}-${String(i).padStart(3, '0')}`,
        '1.0.0',
      ]);
    // 50 fill the first page exactly: the next one starts at the beginning of the second lockfile
    await head(id, many('c', 50));
    await head(id, many('n', 230), {
      ref: 'web',
      kind: 'pnpm-lock',
      ecosystem: 'npm',
    });
    const first = await page('viewer', id);
    expect(first.items).toHaveLength(50);
    expect(first.total).toBe(280);
    await head(id, many('new', 5), {
      ref: 'web',
      kind: 'pnpm-lock',
      ecosystem: 'npm',
    });
    const second = await page('viewer', id, first.nextCursor!);
    expect(second.items).toHaveLength(200);
    const third = await page('viewer', id, second.nextCursor!);
    expect(third.nextCursor).toBeNull();
    const all = [first, second, third].flatMap(names);
    expect(all).toEqual(
      [...many('c', 50), ...many('n', 230)].map(([n, v]) => `${n}@${v}`)
    );
  });

  it('a cursor never reads the set of another project, and a bad one is 400', async () => {
    const mine = await project();
    await head(mine, [['mine', '1.0.0']]);
    const theirs = await head(await project(teamB), [['secret-dep', '1.0.0']]);
    const enc = (v: unknown) =>
      Buffer.from(JSON.stringify(v)).toString('base64url');
    expect((await page('viewer', mine, enc({ s: [theirs] }))).items).toEqual(
      []
    );
    for (const bad of [
      '',
      '%%',
      enc({}),
      enc({ s: [] }),
      enc({ s: ['x'] }),
      enc({ s: [theirs], a: ['a', 'b'] }),
      enc({ s: [theirs], a: ['a', 'b\0', 'c'] }),
      enc({ s: [theirs], z: 1 }),
    ])
      expect((await read('viewer', mine, bad)).status, bad).toBe(400);
  });

  it('the project list has the same number, and null for one that was never read', async () => {
    const id = await project();
    const never = await project();
    await head(id, [
      ['a', '1.0.0'],
      ['b', '1.0.0'],
    ]);
    await head(id, [['c', '1.0.0']], {
      ref: 'web',
      kind: 'pnpm-lock',
      ecosystem: 'npm',
    });
    const res = await call(listRoute.GET, 'GET', '/api/supply-chain/projects', {
      as: 'viewer',
    });
    const list = (
      res.body as unknown as {
        projects: { id: string; dependencyCount: number | null }[];
      }
    ).projects;
    const count = (p: string) => list.find(r => r.id === p)?.dependencyCount;
    expect(count(id)).toBe((await page('viewer', id)).total);
    expect(count(id)).toBe(3);
    expect(count(never)).toBeNull();
  });
});
