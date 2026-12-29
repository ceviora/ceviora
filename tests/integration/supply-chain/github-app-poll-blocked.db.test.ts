// @vitest-environment node
/**
 * The poll's candidate query leaves out the installations that a primary limit holds (in SQL), so they cannot fill it
 * (ADR-0026 section 3), against a real PostgreSQL. GitHub answers 404 to every repository: the test looks at what the
 * candidate query returned, not at the sync that follows.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-poll-blocked.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubApiError, GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { runTick } from '@/app/lib/github-app/sync-runner';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(8_000_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const INTERVAL = 60_000;
const POLL_QUERY_MARK = 'github-app-poll-mark';
const SECOND = 1000;

describe.skipIf(!url)('the poll and installations under a limit', () => {
  let db: PrismaClient;
  let seq = 0;
  let NOW: Date;
  const teamIds: string[] = [];
  /** The ids that each run of the poll's candidate query returned. */
  let pollQueries: string[][] = [];

  /** The installations that GitHub was asked for a token for. */
  let tokensAsked: string[] = [];
  const notFound = async (input: string | URL | Request) => {
    const asked = /\/app\/installations\/(\d+)/.exec(String(input));
    if (asked) tokensAsked.push(asked[1]!);
    return new Response(
      /access_tokens$/.test(String(input))
        ? JSON.stringify({
            token: 'ghs_fake',
            expires_at: '2099-01-01T00:00:00Z',
          })
        : '{}',
      { status: /access_tokens$/.test(String(input)) ? 201 : 404 }
    );
  };

  const spying = () =>
    new Proxy(db, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== '$queryRaw')
          return typeof value === 'function' ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          const rows = await (
            value as (...a: unknown[]) => Promise<unknown>
          ).apply(target, args);
          if (
            (args[0] as TemplateStringsArray)
              .join?.('')
              .includes(POLL_QUERY_MARK)
          )
            pollQueries.push((rows as Array<{ id: string }>).map(r => r.id));
          return rows;
        };
      },
    }) as PrismaClient;

  const makeDeps = (gate: RateLimitGate): SyncDeps => ({
    db: spying(),
    client: new GithubClient({ fetchImpl: notFound as typeof fetch }),
    signer: { sign: async () => 'c2ln' },
    appId: '12345',
    now: () => NOW,
    gate,
    check: vi.fn() as unknown as SyncDeps['check'],
    pollIntervalMs: INTERVAL,
  });
  const primaryLimit = (gate: RateLimitGate, installationGithubId: bigint) =>
    gate.record(
      installationGithubId,
      new GithubApiError('rate-limited', 403, {
        limit: 'primary',
        retryAfterMs: 600_000,
      })
    );

  const installation = async () => {
    const t = await db.team.create({
      data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
    });
    teamIds.push(t.id);
    return db.githubInstallation.create({
      data: githubInstallationData(t.id, base + BigInt(++seq)),
    });
  };
  /** `count` repositories of the installation, all due, the oldest `oldestAgeSeconds` ago and one second apart. */
  const dueRepositories = async (
    inst: { id: string; teamId: string },
    count: number,
    oldestAgeSeconds: number
  ) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const ghId = base + 500_000n + BigInt(++seq);
      const project = await db.supplyChainProject.create({
        data: { teamId: inst.teamId, name: `p${ghId}`, slug: `p-${ghId}` },
      });
      const r = await db.githubRepository.create({
        data: githubRepositoryData(inst.id, ghId, {
          fullName: `octo-org/r${ghId}`,
          projectId: project.id,
          syncStatus: 'ok',
          lastSyncedAt: new Date(
            NOW.getTime() - (oldestAgeSeconds - i) * SECOND
          ),
        }),
      });
      ids.push(r.id);
    }
    return ids;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    for (const level of ['debug', 'info', 'warn', 'error'] as const)
      vi.spyOn(IsomorphicLogger.prototype, level).mockImplementation(() => {});
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 6 });
  });
  afterAll(async () => {
    await db.githubInstallation.deleteMany({
      where: { teamId: { in: teamIds } },
    });
    await db.supplyChainProject.deleteMany({
      where: { teamId: { in: teamIds } },
    });
    await db.team.deleteMany({ where: { id: { in: teamIds } } });
    await db.$disconnect();
  });

  it('marks a repository of a free installation although 251 older ones of a limited installation come first, with one candidate query', async () => {
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    pollQueries = [];
    const limited = await installation();
    const free = await installation();
    await dueRepositories(limited, 251, 100_000);
    const [open] = await dueRepositories(free, 1, 1000);
    const gate = new RateLimitGate(() => NOW);
    primaryLimit(gate, limited.githubInstallationId);
    await runTick(makeDeps(gate));
    expect(pollQueries).toHaveLength(1);
    expect(pollQueries[0]).toEqual([open]);
  });

  it('returns the repositories of an installation to the candidates once its limit is over', async () => {
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    pollQueries = [];
    const limited = await installation();
    const free = await installation();
    const held = await dueRepositories(limited, 3, 100_000);
    const [open] = await dueRepositories(free, 1, 1000);
    const gate = new RateLimitGate(() => NOW);
    primaryLimit(gate, limited.githubInstallationId);
    await runTick(makeDeps(gate));
    expect(pollQueries[0]).toEqual([open]);

    // The sync of the first tick has moved the free repository; the limit ends 10 minutes later
    NOW = new Date(NOW.getTime() + 601 * SECOND);
    pollQueries = [];
    await runTick(makeDeps(gate));
    expect(pollQueries).toHaveLength(1);
    expect(held.every(id => pollQueries[0]!.includes(id))).toBe(true);
  });

  it('works when no installation is held (an empty list)', async () => {
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    pollQueries = [];
    const inst = await installation();
    const ids = await dueRepositories(inst, 2, 1000);
    await runTick(makeDeps(new RateLimitGate(() => NOW)));
    expect(pollQueries).toHaveLength(1);
    expect(pollQueries[0]).toEqual(ids);
  });

  it('reads at most the room of the poll (5 rows), oldest first', async () => {
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    pollQueries = [];
    const inst = await installation();
    const ids = await dueRepositories(inst, 7, 1000);
    await runTick(makeDeps(new RateLimitGate(() => NOW)));
    expect(pollQueries).toHaveLength(1);
    expect(pollQueries[0]).toEqual(ids.slice(0, 5));
  });

  it('marks nothing when a secondary limit began after the start of the tick', async () => {
    await db.githubInstallation.deleteMany();
    NOW = new Date();
    pollQueries = [];
    const inst = await installation();
    const [due] = await dueRepositories(inst, 1, 1000);
    const gate = new RateLimitGate(() => NOW);
    let asked = 0;
    // free at the start of the tick, paused by the time the poll comes
    const late = Object.assign(Object.create(gate), {
      allBlocked: () => ++asked > 1,
    }) as RateLimitGate;
    await runTick(makeDeps(late));
    expect(pollQueries).toEqual([]);
    expect(
      (await db.githubRepository.findUniqueOrThrow({ where: { id: due! } }))
        .syncRequestedAt
    ).toBeNull();
  });

  describe('the pickup of the marks', () => {
    const mark = async (
      inst: { id: string; teamId: string },
      count: number
    ) => {
      const ids = await dueRepositories(inst, count, 1000);
      await db.githubRepository.updateMany({
        where: { id: { in: ids } },
        data: { syncRequestedAt: new Date(NOW.getTime() - 5000 * SECOND) },
      });
      return ids;
    };

    it('syncs the one push mark of a free installation behind 101 marks of a limited one', async () => {
      await db.githubInstallation.deleteMany();
      NOW = new Date();
      tokensAsked = [];
      const limited = await installation();
      const free = await installation();
      await mark(limited, 101);
      await db.githubRepository.updateMany({
        where: { installationId: limited.id },
        data: { syncRequestedAt: new Date(NOW.getTime() - 9000 * SECOND) },
      });
      await mark(free, 1);
      const gate = new RateLimitGate(() => NOW);
      primaryLimit(gate, limited.githubInstallationId);
      const deps = { ...makeDeps(gate) };
      delete deps.pollIntervalMs;
      await runTick(deps);
      expect(tokensAsked).toEqual([String(free.githubInstallationId)]);
    });

    it('lists the installation that waits behind 51 that are deferred', async () => {
      await db.githubInstallation.deleteMany();
      NOW = new Date();
      tokensAsked = [];
      const gate = new RateLimitGate(() => NOW);
      for (let i = 0; i < 51; i++) {
        const deferred = await installation();
        await db.githubInstallation.update({
          where: { id: deferred.id },
          data: {
            repositoriesSyncRequestedAt: new Date(
              NOW.getTime() - 9000 * SECOND
            ),
          },
        });
        gate.deferInstallation(deferred.id);
      }
      const free = await installation();
      await db.githubInstallation.update({
        where: { id: free.id },
        data: { repositoriesSyncRequestedAt: new Date(NOW.getTime() - SECOND) },
      });
      const deps = { ...makeDeps(gate) };
      delete deps.pollIntervalMs;
      await runTick(deps);
      expect(tokensAsked).toEqual([String(free.githubInstallationId)]);
    });

    it('lists the installations that wait behind 51 that a limit holds', async () => {
      await db.githubInstallation.deleteMany();
      NOW = new Date();
      tokensAsked = [];
      const gate = new RateLimitGate(() => NOW);
      for (let i = 0; i < 51; i++) {
        const held = await installation();
        await db.githubInstallation.update({
          where: { id: held.id },
          data: {
            repositoriesSyncRequestedAt: new Date(
              NOW.getTime() - 9000 * SECOND
            ),
          },
        });
        primaryLimit(gate, held.githubInstallationId);
      }
      const free = await installation();
      await db.githubInstallation.update({
        where: { id: free.id },
        data: { repositoriesSyncRequestedAt: new Date(NOW.getTime() - SECOND) },
      });
      const deps = { ...makeDeps(gate) };
      delete deps.pollIntervalMs;
      await runTick(deps);
      expect(tokensAsked).toContain(String(free.githubInstallationId));
      expect(tokensAsked).toHaveLength(1);
    });
  });
});
