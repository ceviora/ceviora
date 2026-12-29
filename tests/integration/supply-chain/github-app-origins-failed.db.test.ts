// @vitest-environment node
/**
 * A sync whose lockfile gives its packages but not where they come from, because an error stopped that (ADR-0033
 * section 2), against a real PostgreSQL: the packages are checked and stored, and the log says which repository it was.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-origins-failed.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubClient } from '@/app/lib/github-app/client';
import { parseLockfile } from '@/app/lib/github-app/lockfile';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { logger } from '@/app/lib/monitoring/logger';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

// The parser with an error in the working out of the origins, in this thread (a mock does not reach the parse thread)
vi.mock('@/cli/lib/origins.mjs', async original => {
  const real = await original<typeof import('@/cli/lib/origins.mjs')>();
  return {
    ...real,
    withOrigins: (result: never) =>
      real.withOrigins(result, () => {
        throw new TypeError('a shape nobody thought of');
      }),
  };
});
vi.mock('@/app/lib/github-app/lockfile', async original => {
  const real = await original<typeof import('@/app/lib/github-app/lockfile')>();
  return {
    ...real,
    parseLockfileIsolated: async (
      ...[kind, content]: Parameters<typeof real.parseLockfile>
    ) => real.parseLockfile(kind, content),
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `gho-${Date.now()}`;
const id = BigInt(7_900_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number) => n.toString(16).padStart(40, '0');
const LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { dependencies: { a: '1' } },
    'node_modules/a': {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
    },
  },
});

describe.skipIf(!url)(
  'a sync that cannot say where the packages come from',
  () => {
    let db: PrismaClient;
    let teamId: string;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url!, max: 3 });
      const queue = await import('@/app/lib/supply-chain/notify-queue');
      queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
      teamId = (await db.team.create({ data: { name: tag, slug: tag } })).id;
    });
    afterAll(async () => {
      await db.githubInstallation.deleteMany({ where: { teamId } });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.deleteMany({ where: { id: teamId } });
      await db.$disconnect();
    });

    it('checks and stores them, and logs the repository', async () => {
      expect(parseLockfile('package-lock', LOCK)).toMatchObject({
        ok: true,
        originsFailed: true,
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(teamId, id),
      });
      const project = await db.supplyChainProject.create({
        data: { teamId, name: 'o', slug: tag },
      });
      const row = await db.githubRepository.create({
        data: githubRepositoryData(inst.id, id + 1n, {
          fullName: 'octo-org/o',
          projectId: project.id,
          syncRequestedAt: new Date(Date.now() - 1000),
        }),
      });
      const json = (body: unknown, status = 200) =>
        new Response(typeof body === 'string' ? body : JSON.stringify(body), {
          status,
        });
      const github = async (input: string | URL | Request) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/access_tokens'))
          return json(
            {
              token: ['ghs', 'x'].join('_'),
              expires_at: '2099-01-01T00:00:00Z',
            },
            201
          );
        if (path.includes('/git/ref/'))
          return json({ object: { sha: hex(9) } });
        if (path.includes('/git/trees/'))
          return json({
            truncated: false,
            tree: [
              {
                path: 'package-lock.json',
                type: 'blob',
                sha: hex(1),
                size: LOCK.length,
              },
            ],
          });
        if (path.includes('/git/blobs/')) return json(LOCK);
        return json({
          full_name: 'octo-org/o',
          private: true,
          default_branch: 'main',
        });
      };
      const { runCheck } = await import('@/app/lib/supply-chain/check-service');
      const deps: SyncDeps = {
        db,
        client: new GithubClient({ fetchImpl: github as typeof fetch }),
        signer: { sign: async () => 'c2ln' },
        appId: '12345',
        now: () => new Date(),
        gate: new RateLimitGate(() => new Date()),
        check: runCheck as unknown as SyncDeps['check'],
      };
      await syncRepository(deps, row.id);

      const after = await db.githubRepository.findUniqueOrThrow({
        where: { id: row.id },
      });
      expect([after.syncStatus, after.checkedLockfile]).toEqual([
        'ok',
        'package-lock.json',
      ]);
      const stored = await db.setComponent.findMany({
        where: { componentSet: { projectId: project.id } },
        select: { name: true, direct: true, originState: true },
      });
      expect(stored).toEqual([{ name: 'a', direct: true, originState: 0 }]);
      expect(
        warn.mock.calls.filter(([m]) => /where the packages come from/.test(m))
      ).toEqual([
        [
          'GitHub App could not work out where the packages come from',
          {
            metadata: {
              repositoryId: String(id + 1n),
              installationId: String(id),
              lockfileKind: 'package-lock',
            },
          },
        ],
      ]);
    });
  }
);
