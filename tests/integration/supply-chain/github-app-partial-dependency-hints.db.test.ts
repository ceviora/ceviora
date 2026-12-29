// @vitest-environment node
/**
 * A repository whose workflow check ends `partial` after the lockfile was parsed (ADR-0028 section 4) through
 * `syncRepository` against a real PostgreSQL: the dependency hints of that run replace the stored ones, so a dependency
 * that left the lockfile no longer has a hint.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-partial-dependency-hints.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubApiError } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { githubInstallationData } from '../../helpers/github-db-fixtures';
import { FakeGithub, hex, lockOf, makeSyncDeps } from './github-app-fakes';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_700_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;

describe.skipIf(!url)(
  'a partial workflow check and the dependency hints against PostgreSQL',
  () => {
    let db: PrismaClient;
    let check: SyncDeps['check'];
    let NOW = new Date();
    let seq = 0;
    const teamIds: string[] = [];

    const hintOf = async (repositoryId: string, slug: string) =>
      (
        await db.githubRepositoryVendorHint.findFirst({
          where: { repositoryId, vendor: { slug } },
        })
      )?.evidence ?? null;

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
      check = (await import('@/app/lib/supply-chain/check-service')).runCheck;
      const queue = await import('@/app/lib/supply-chain/notify-queue');
      queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
      for (const slug of ['sentry', 'aws'])
        await db.saasVendor.upsert({
          where: { slug },
          create: { slug, displayName: slug },
          update: {},
        });
    });
    afterAll(async () => {
      if (!db) return;
      await db.supplyChainProject.deleteMany({
        where: { teamId: { in: teamIds } },
      });
      await db.team.deleteMany({ where: { id: { in: teamIds } } });
      await db.$disconnect();
    });

    /** A repository whose first run was complete: the `@sentry/node` hint is stored. */
    const firstRun = async () => {
      const fake = new FakeGithub();
      fake.listingFailure = null;
      NOW = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(team.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + BigInt(++seq), {
          workflowScanEnabledAt: NOW,
        }),
      });
      const project = await db.supplyChainProject.create({
        data: {
          teamId: team.id,
          name: `${tag}-p${++seq}`,
          slug: `${tag}-p${seq}`,
        },
      });
      const repo = await db.githubRepository.create({
        data: {
          installationId: inst.id,
          githubRepositoryId: base + 50_000n + BigInt(++seq),
          fullName: 'octo-org/app',
          private: true,
          defaultBranch: 'main',
          projectId: project.id,
          syncRequestedAt: new Date(NOW.getTime() - 1000),
        },
      });

      const sync = async () => {
        await db.githubRepository.update({
          where: { id: repo.id },
          data: { syncRequestedAt: new Date(NOW.getTime() - 1000) },
        });
        NOW = new Date(NOW.getTime() + 60_000);
        return syncRepository(
          makeSyncDeps(db, fake, () => NOW, { check }),
          repo.id
        );
      };

      await sync();
      expect(await hintOf(repo.id, 'sentry')).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);
      return { fake, repo, sync };
    };

    const statusOf = async (id: string) =>
      (await db.githubRepository.findUniqueOrThrow({ where: { id } }))
        .workflowScanStatus;

    it('a partial run that parsed the lockfile drops the hint of a dependency that left it', async () => {
      const { fake, repo, sync } = await firstRun();
      // the dependency is replaced, `.github` changed, and its workflow can no longer be read (a partial run)
      fake.lock = lockOf('aws-sdk');
      fake.githubSha = hex(70);
      fake.head = hex(2);
      fake.blobFailure = new GithubApiError('not-found');
      await sync();
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: repo.id },
          })
        ).workflowScanStatus
      ).toBe('partial');
      expect(await hintOf(repo.id, 'aws')).toEqual([
        { kind: 'dependency', value: 'aws-sdk' },
      ]);
      expect(await hintOf(repo.id, 'sentry')).toBeNull();
    });

    it('a partial run that did not parse the lockfile keeps the stored dependency hints', async () => {
      const { fake, repo, sync } = await firstRun();

      // the same lockfile, `.github` changed, and its workflow can no longer be read (a partial run)
      fake.head = hex(2);
      fake.githubSha = hex(70);
      fake.blobFailure = new GithubApiError('not-found');
      fake.calls = [];
      await sync();
      expect(fake.calls).not.toContain('blob');
      expect(await statusOf(repo.id)).toBe('partial');
      expect(await hintOf(repo.id, 'sentry')).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);
    });
  }
);
