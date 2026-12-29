// @vitest-environment node
/**
 * Where a package comes from (ADR-0033 section 2) from a check to the screens' data, against a real PostgreSQL: what is
 * stored, that a submission of an older CLI and one with an invalid `paths` are checked and stored as before, and what
 * the dependency list and the inbox answer.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/dependency-origins.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { CheckRequestSchema } from '@/app/lib/supply-chain/contract';
import { logger } from '@/app/lib/monitoring/logger';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import { listProjectDependencies } from '@/app/lib/supply-chain/project-dependencies';
import { listTeamFindings } from '@/app/lib/supply-chain/team-findings';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('where the packages of a check come from', () => {
  let db: PrismaClient;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;
  const stamp = `${Date.now()}`;
  let seq = 0;
  let teamId: string;
  let userId: string;
  const advisoryId = `RUSTSEC-o-${stamp}`;

  // serde_derive and libc are stored as serde-derive and libc
  const c = (name: string, direct = false) => ({
    ecosystem: 'crates.io',
    name,
    version: '1.0.0',
    direct,
    dev: false,
  });
  const LIST = [
    c('Tokio', true),
    c('serde_core', true),
    c('serde_derive'),
    c('libc'),
    c('orphan'),
  ];
  const PATHS = {
    via: [
      [2, 0, 1],
      [3, 0],
    ],
    more: [3],
  };

  const project = async () => {
    const { id } = await db.supplyChainProject.create({
      data: { teamId, name: `o-${++seq}`, slug: `o-${stamp}-${seq}` },
    });
    const token = await db.projectToken.create({
      data: {
        projectId: id,
        name: 't',
        prefix: `o${stamp}${seq}`.slice(-12),
        tokenHash: `${stamp}-${seq}`,
        scopes: ['ci:check'],
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { id, tokenId: token.id };
  };
  const check = (
    p: { id: string; tokenId: string },
    paths?: unknown,
    components = LIST
  ) =>
    runCheck(
      db,
      {
        projectId: p.id,
        tokenId: p.tokenId,
        ipAddress: '198.51.100.9',
        now: new Date(),
      } as never,
      CheckRequestSchema.parse({
        ref: 'main',
        lockfileKind: 'cargo-lock',
        components,
        ...(paths === undefined ? {} : { paths }),
      })
    );
  const rows = async (projectId: string) =>
    Object.fromEntries(
      (
        await db.setComponent.findMany({
          where: { componentSet: { projectId } },
        })
      ).map(r => [r.name, [r.originState, ...r.origins]])
    );
  const dropped = async () =>
    (
      await metricsRegistry
        .getSingleMetric('ceviora_ci_check_paths_dropped_total')!
        .get()
    ).values.find(v => v.labels['ecosystem'] === 'crates.io')?.value ?? 0;

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    ({ runCheck } = await import('@/app/lib/supply-chain/check-service'));
    const queue = await import('@/app/lib/supply-chain/notify-queue');
    queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
    teamId = (
      await db.team.create({ data: { name: `o-${stamp}`, slug: `o-${stamp}` } })
    ).id;
    userId = (
      await db.user.create({
        data: { email: `o-${stamp}@example.test`, passwordHash: 'x' },
      })
    ).id;
    await db.teamMember.create({ data: { teamId, userId, role: 'VIEWER' } });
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

  it('are stored by the stored names, and answered by the list and the inbox', async () => {
    const p = await project();
    await check(p, PATHS);
    expect(await rows(p.id)).toEqual({
      tokio: [0],
      'serde-core': [0],
      'serde-derive': [1, 'serde-core', 'tokio'],
      libc: [2, 'tokio'],
      orphan: [1],
    });
    const list = await listProjectDependencies(db, userId, p.id);
    expect(
      Object.fromEntries(
        list!.items.map(i => [i.name, [i.relation, i.via ?? null]])
      )
    ).toEqual({
      tokio: ['direct', null],
      'serde-core': ['direct', null],
      'serde-derive': [
        'transitive',
        { names: ['serde-core', 'tokio'], more: false },
      ],
      libc: ['transitive', { names: ['tokio'], more: true }],
      orphan: ['transitive', { names: [], more: false }],
    });
    for (const name of ['libc', 'tokio'])
      await db.projectFinding.create({
        data: {
          projectId: p.id,
          advisoryId,
          ecosystem: 'crates.io',
          name,
          version: '1.0.0',
        },
      });
    const inbox = await listTeamFindings(db, userId, teamId, {
      projectId: p.id,
    });
    if (!inbox || inbox === 'project-not-found') throw new Error('no inbox');
    expect(
      Object.fromEntries(inbox.findings.map(f => [f.name, f.dependency]))
    ).toEqual({
      libc: { relation: 'transitive', via: { names: ['tokio'], more: true } },
      tokio: { relation: 'direct' },
    });
  });

  it('of an older CLI are not recorded, and the list says nothing about them', async () => {
    const p = await project();
    await check(p);
    expect(Object.values(await rows(p.id))).toEqual(Array(5).fill([0]));
    const list = await listProjectDependencies(db, userId, p.id);
    expect(list!.items.every(i => i.via === undefined)).toBe(true);
    // the same lockfile from a newer one is a new set: the origins are not lost to the stored one
    await check(p, PATHS);
    expect(await db.componentSet.count({ where: { projectId: p.id } })).toBe(2);
    expect(
      (await listProjectDependencies(db, userId, p.id))!.items.find(
        i => i.name === 'libc'
      )!.via
    ).toEqual({ names: ['tokio'], more: true });
  });

  it('that do not hold together are left out: the check answers and the rest is stored', async () => {
    const p = await project();
    const before = await dropped();
    const warn = vi.spyOn(logger, 'warn');
    const answer = await check(p, { via: [[2, 3]], more: [] });
    expect(answer.status).toBe('stale'); // (no sync here)
    expect(Object.values(await rows(p.id))).toEqual(Array(5).fill([0]));
    expect(await dropped()).toBe(before + 1);
    // which project and what sent it, and nothing of the paths
    expect(warn.mock.calls).toEqual([
      [
        'Supply chain: the origins of a submission were dropped',
        {
          metadata: {
            projectId: p.id,
            lockfileKind: 'cargo-lock',
            source: 'token',
          },
        },
      ],
    ]);
    warn.mockRestore();
  });

  it('are merged when two spellings are one package', async () => {
    const p = await project();
    await check(p, { via: [[1, 0]], more: [] }, [
      c('a', true),
      c('x_y'),
      c('x-y'),
    ]);
    // the second spelling is recorded with no origin: together they still come from `a`
    expect(await rows(p.id)).toEqual({ a: [0], 'x-y': [1, 'a'] });
  });
});
