// @vitest-environment node
/**
 * The dependency hints and the lockfile they were made from (ADR-0028 section 4) through `syncRepository` against a
 * real PostgreSQL: a lockfile that changed while the workflow part was off (the flag, `deps.workflowScan`) is parsed
 * again when it is on, on both skips (the same head, the same lockfile). A matching column keeps the skips; a null one
 * (a row an older code wrote) never matches.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-hint-lockfile-sha.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { githubInstallationData } from '../../helpers/github-db-fixtures';
import { FakeGithub, hex, lockOf, makeSyncDeps } from './github-app-fakes';

const UNPINNED = `on: push
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: some-org/deploy@main
`;

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_800_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;

describe.skipIf(!url)(
  'the lockfile sha of the dependency hints against PostgreSQL',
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
    const rowOf = (id: string) =>
      db.githubRepository.findUniqueOrThrow({ where: { id } });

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

    /** A repository synced once with the part on: the `@sentry/node` hint is stored. */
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
      const sync = async (workflowScan = true) => {
        await db.githubRepository.update({
          where: { id: repo.id },
          data: { syncRequestedAt: new Date(NOW.getTime() - 1000) },
        });
        NOW = new Date(NOW.getTime() + 60_000);
        fake.calls = [];
        return syncRepository(
          makeSyncDeps(db, fake, () => NOW, { check, workflowScan }),
          repo.id
        );
      };
      await sync();
      expect(await hintOf(repo.id, 'sentry')).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);
      return { fake, repo, sync };
    };

    /** The part is off while the lockfile changes (and the head moves): the columns of the lockfile move on. */
    const changeWhileOff = async (
      fake: FakeGithub,
      sync: (on?: boolean) => Promise<unknown>
    ) => {
      fake.lock = lockOf('aws-sdk');
      fake.head = hex(2);
      await sync(false);
      expect(fake.calls).toContain('blob');
    };

    it('records the sha of the lockfile the hints were made from', async () => {
      const { fake, repo } = await firstRun();
      const row = await rowOf(repo.id);
      expect(row.lastHintLockfileSha).not.toBeNull();
      expect(row.lastHintLockfileSha).toBe(row.lastLockfileSha);
      expect(fake.calls).toContain('blob');
    });

    it('an unchanged lockfile and head are still skipped when the column matches', async () => {
      const { fake, sync } = await firstRun();
      await sync();
      expect(fake.calls).not.toContain('tree');
      expect(fake.calls).not.toContain('blob');
    });

    it('a new head with the same lockfile still skips the parse when the column matches', async () => {
      const { fake, repo, sync } = await firstRun();
      fake.head = hex(2);
      await sync();
      expect(fake.calls).toContain('tree');
      expect(fake.calls).not.toContain('blob');
      expect(await hintOf(repo.id, 'sentry')).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);
    });

    it('turned back on at the same head, a lockfile that changed while off is parsed and its hints are made', async () => {
      const { fake, repo, sync } = await firstRun();
      await changeWhileOff(fake, sync);
      // still the old hint, and the column did not move with the lockfile
      expect(await hintOf(repo.id, 'sentry')).not.toBeNull();
      const off = await rowOf(repo.id);
      expect(off.lastHintLockfileSha).not.toBe(off.lastLockfileSha);

      await sync(true);
      expect(fake.calls).toContain('blob');
      expect(await hintOf(repo.id, 'aws')).toEqual([
        { kind: 'dependency', value: 'aws-sdk' },
      ]);
      expect(await hintOf(repo.id, 'sentry')).toBeNull();
      const on = await rowOf(repo.id);
      expect(on.lastHintLockfileSha).toBe(on.lastLockfileSha);
    });

    it('turned back on with a new head and the lockfile of the off period, the hints are made too', async () => {
      const { fake, repo, sync } = await firstRun();
      await changeWhileOff(fake, sync);
      fake.head = hex(3);
      await sync(true);
      expect(fake.calls).toContain('blob');
      expect(await hintOf(repo.id, 'aws')).toEqual([
        { kind: 'dependency', value: 'aws-sdk' },
      ]);
      expect(await hintOf(repo.id, 'sentry')).toBeNull();
    });

    it('a null column (a row an older code wrote) is parsed on the same head', async () => {
      const { fake, repo, sync } = await firstRun();
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { lastHintLockfileSha: null },
      });
      await sync();
      expect(fake.calls).toContain('blob');
      expect((await rowOf(repo.id)).lastHintLockfileSha).not.toBeNull();
    });

    it('a null column is parsed on a new head with the same lockfile', async () => {
      const { fake, repo, sync } = await firstRun();
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { lastHintLockfileSha: null },
      });
      fake.head = hex(2);
      await sync();
      expect(fake.calls).toContain('blob');
      expect((await rowOf(repo.id)).lastHintLockfileSha).not.toBeNull();
    });

    it('a sync with the part off never moves the column', async () => {
      const { fake, repo, sync } = await firstRun();
      const before = (await rowOf(repo.id)).lastHintLockfileSha;
      await changeWhileOff(fake, sync);
      expect((await rowOf(repo.id)).lastHintLockfileSha).toBe(before);
    });

    it('turned back on at the same head, a workflow that changed while off is inspected', async () => {
      const { fake, repo, sync } = await firstRun();
      // `.github` changes with the push while the part is off; the lockfile does not
      fake.workflow = UNPINNED;
      fake.githubSha = hex(70);
      fake.head = hex(2);
      await sync(false);
      const findingsOf = () =>
        db.workflowFinding.count({ where: { projectId: repo.projectId! } });
      expect(await findingsOf()).toBe(0);

      await sync(true);
      expect(fake.calls).toContain('github-tree');
      expect(await findingsOf()).toBeGreaterThan(0);
      const row = await rowOf(repo.id);
      expect(row.lastWorkflowSeenSha).toBe(row.lastSyncedSha);
    });

    it('a null workflow head (a row an older code wrote) is checked again on the same head, and set', async () => {
      const { fake, repo, sync } = await firstRun();
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { lastWorkflowSeenSha: null },
      });
      await sync();
      // the part runs (the tree is read); its input is the same, so it is an unchanged run that sets the head
      expect(fake.calls).toContain('tree');
      expect((await rowOf(repo.id)).lastWorkflowSeenSha).toBe(hex(1));
    });

    it('an unchanged run moves the workflow head with the head', async () => {
      const { fake, repo, sync } = await firstRun();
      fake.head = hex(2);
      await sync();
      expect((await rowOf(repo.id)).lastWorkflowSeenSha).toBe(hex(2));
    });

    it('a lockfile that went away clears the column, so the same lockfile coming back off then on is parsed', async () => {
      const { fake, repo, sync } = await firstRun();
      const getTree = fake.getTree.bind(fake);
      fake.getTree = async () => {
        const t = await getTree();
        return {
          ...t,
          tree: t.tree.filter(e => e.path !== 'pnpm-lock.yaml'),
        };
      };
      fake.head = hex(2);
      await sync();
      expect(await hintOf(repo.id, 'sentry')).toBeNull();
      expect((await rowOf(repo.id)).lastHintLockfileSha).toBeNull();

      fake.getTree = getTree;
      fake.head = hex(3);
      await sync(false);
      await sync(true);
      expect(fake.calls).toContain('blob');
      expect(await hintOf(repo.id, 'sentry')).toEqual([
        { kind: 'dependency', value: '@sentry/node' },
      ]);
    });
  }
);
