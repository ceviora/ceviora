// @vitest-environment node
/**
 * A vendor added to the catalog after a repository was synced (ADR-0028 section 4): the hints are made only for slugs
 * in the catalog, so `createVendor` clears the lockfile column and the input of the enabled repositories, and the next
 * sync at the same head and lockfile parses again and makes the hint.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-vendor-added-hint.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { GithubApiError } from '@/app/lib/github-app/client';
import { applyListedRepository } from '@/app/lib/github-app/installation-sync';
import { WORKFLOW_SCAN_VERSION } from '@/app/lib/github-app/workflow-scan';
import { createVendor } from '@/app/lib/vendors/service';
import { FakeGithub, createRepoFixture, lockOf } from './github-app-fakes';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `gha-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

describe.skipIf(!url)(
  'a vendor added after the sync, against PostgreSQL',
  () => {
    let db: PrismaClient;
    let check: SyncDeps['check'];
    let teamId = '';
    let userId = '';

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
      check = (await import('@/app/lib/supply-chain/check-service')).runCheck;
      const queue = await import('@/app/lib/supply-chain/notify-queue');
      queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
      teamId = (await db.team.create({ data: { name: tag, slug: tag } })).id;
      userId = (
        await db.user.create({
          data: { email: `${tag}@example.test`, passwordHash: 'x', name: tag },
        })
      ).id;
    });
    afterAll(async () => {
      if (!db) return;
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.deleteMany({ where: { id: teamId } });
      await db.auditLog.deleteMany({ where: { userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.$disconnect();
    });

    const setup = async (enabled: boolean) => {
      const fake = new FakeGithub();
      fake.listingFailure = null;
      fake.lock = lockOf('aws-sdk');
      const { repo, sync } = await createRepoFixture(db, fake, {
        teamId,
        check,
        enabled,
      });
      return { fake, repo, sync };
    };
    const hintCount = (repositoryId: string) =>
      db.githubRepositoryVendorHint.count({
        where: { repositoryId, vendor: { slug: 'aws' } },
      });
    const add = () =>
      db.$transaction(tx =>
        createVendor(
          tx,
          {
            slug: 'aws',
            displayName: 'AWS',
            aliases: [],
            domains: [],
            sources: [],
            revokePlaybook: [],
          },
          { userId, ipAddress: '127.0.0.1', userAgent: null }
        )
      );

    it('makes the hint of a vendor added after a sync at the same head and lockfile', async () => {
      await db.saasVendor.deleteMany({ where: { slug: 'aws' } });
      const { fake, repo, sync } = await setup(true);
      await sync();
      expect(await hintCount(repo.id)).toBe(0);
      // nothing changed: the skips hold
      await sync();
      expect(fake.calls).not.toContain('blob');
      expect(await hintCount(repo.id)).toBe(0);

      const before = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(before.lastHintLockfileSha).not.toBeNull();
      expect(before.workflowInputSha).not.toBeNull();

      await add();
      const cleared = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(cleared.lastHintLockfileSha).toBeNull();
      expect(cleared.workflowInputSha).toBeNull();

      await sync();
      expect(fake.calls).toContain('blob');
      expect(fake.calls).toContain('github-tree');
      expect(await hintCount(repo.id)).toBe(1);
    });

    it('keeps the input of a row under an older version (the baseline needs it)', async () => {
      await db.saasVendor.deleteMany({ where: { slug: 'aws' } });
      const { fake, repo, sync } = await setup(true);
      await sync();
      await db.githubRepository.update({
        where: { id: repo.id },
        data: { workflowScanVersion: 'old/old' },
      });
      const input = (
        await db.githubRepository.findUniqueOrThrow({ where: { id: repo.id } })
      ).workflowInputSha;
      expect(input).not.toBeNull();
      await add();
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(row.workflowInputSha).toBe(input);
      expect(row.lastHintLockfileSha).toBeNull();
      await sync();
      expect(fake.calls).toContain('github-tree');
    });

    it('ends the skip of a recent incomplete check, so the workflows are read again', async () => {
      await db.saasVendor.deleteMany({ where: { slug: 'aws' } });
      const { fake, repo, sync } = await setup(true);
      // a workflow that cannot be read: the check is partial, and the same input is not tried again soon
      fake.blobFailure = new GithubApiError('not-found');
      await sync();
      await sync();
      const partial = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(partial.workflowIncompleteAt).not.toBeNull();
      await sync();
      expect(fake.calls).not.toContain('github-tree');

      await add();
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(row.workflowIncompleteAt).toBeNull();
      expect(row.workflowIncompleteInputSha).toBe(
        partial.workflowIncompleteInputSha
      );
      await sync();
      expect(fake.calls).toContain('github-tree');
    });

    it('leaves a disabled repository as it is', async () => {
      await db.saasVendor.deleteMany({ where: { slug: 'aws' } });
      const { repo } = await setup(false);
      await db.githubRepository.update({
        where: { id: repo.id },
        data: {
          lastHintLockfileSha: 'a'.repeat(40),
          workflowInputSha: 'b'.repeat(40),
        },
      });
      await add();
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(row.lastHintLockfileSha).toBe('a'.repeat(40));
      expect(row.workflowInputSha).toBe('b'.repeat(40));
    });

    it('waits for a sync that is writing the row, and resets what it wrote', async () => {
      await db.saasVendor.deleteMany({ where: { slug: 'aws' } });
      const { repo } = await setup(true);
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      let locked!: () => void;
      const hasLock = new Promise<void>(r => (locked = r));
      // the sync's transaction: the row is locked, and the hints it commits do not have the new vendor
      const writing = db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM github_repositories WHERE id = ${repo.id} FOR UPDATE`;
        locked();
        await gate;
        await tx.githubRepository.update({
          where: { id: repo.id },
          data: {
            lastHintLockfileSha: 'c'.repeat(40),
            workflowIncompleteAt: new Date(),
          },
        });
      });
      await hasLock;
      const adding = add();
      await new Promise(r => setTimeout(r, 400));
      release();
      await Promise.all([writing, adding]);
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(row.lastHintLockfileSha).toBeNull();
      expect(row.workflowIncompleteAt).toBeNull();
    });

    it('is blocked by the row lock of a sync that is writing the row, then resets what it wrote', async () => {
      await db.saasVendor.deleteMany({ where: { slug: 'aws' } });
      const { repo } = await setup(true);
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      let locked!: (pid: number) => void;
      const hasLock = new Promise<number>(r => (locked = r));
      const writing = db.$transaction(
        async tx => {
          const [me] = await tx.$queryRaw<
            { pid: number }[]
          >`SELECT pg_backend_pid()::int AS pid`;
          await tx.$queryRaw`SELECT id FROM github_repositories WHERE id = ${repo.id} FOR UPDATE`;
          locked(me!.pid);
          await gate;
          await tx.githubRepository.update({
            where: { id: repo.id },
            data: {
              lastHintLockfileSha: 'c'.repeat(40),
              workflowIncompleteAt: new Date(),
            },
          });
        },
        { timeout: 15_000 }
      );
      // A failure of the writer is reported by Promise.all below, not as an unhandled rejection meanwhile
      writing.catch(() => {});
      const writerPid = await Promise.race([
        hasLock,
        writing.then(() => {
          throw new Error('the writer ended before it took the lock');
        }),
      ]);
      const adding = add();
      adding.catch(() => {});
      // createVendor must be waiting for this row lock, not merely slow: poll for a backend the writer blocks
      let blocked = 0;
      try {
        const until = Date.now() + 3_000;
        while (blocked === 0 && Date.now() < until) {
          const rows = await db.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${writerPid}::int = ANY(pg_blocking_pids(pid))`;
          blocked = rows[0]?.n ?? 0;
          if (blocked === 0) await new Promise(r => setTimeout(r, 25));
        }
      } finally {
        release();
      }
      await Promise.all([writing, adding]);
      expect(blocked).toBeGreaterThan(0);
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(row.lastHintLockfileSha).toBeNull();
      expect(row.workflowIncompleteAt).toBeNull();
    });

    describe('a repository that comes back into the selection', () => {
      const back = async (version: string) => {
        const fake = new FakeGithub();
        const { repo } = await createRepoFixture(db, fake, {
          teamId,
          check,
          enabled: false,
        });
        await db.githubRepository.update({
          where: { id: repo.id },
          data: {
            syncStatus: 'not-found',
            lastHintLockfileSha: 'a'.repeat(40),
            workflowInputSha: 'b'.repeat(40),
            workflowScanVersion: version,
            workflowIncompleteAt: new Date(),
          },
        });
        const known = await db.githubRepository.findUniqueOrThrow({
          where: { id: repo.id },
        });
        const outcome = await db.$transaction(tx =>
          applyListedRepository(tx, {
            installation: {
              id: repo.installationId,
              teamId,
              boundById: null,
            },
            now: new Date(),
            repo: {
              githubRepositoryId: repo.githubRepositoryId,
              fullName: 'octo-org/app',
              private: true,
              defaultBranch: 'main',
            },
            known,
            room: true,
          })
        );
        expect(outcome).toBe('reenabled');
        return db.githubRepository.findUniqueOrThrow({
          where: { id: repo.id },
        });
      };

      it('makes the hints again; the input too under the current version', async () => {
        const row = await back(WORKFLOW_SCAN_VERSION);
        expect(row.lastHintLockfileSha).toBeNull();
        expect(row.workflowIncompleteAt).toBeNull();
        expect(row.workflowInputSha).toBeNull();
      });

      it('keeps the input of a row under an older version', async () => {
        const row = await back('old/old');
        expect(row.lastHintLockfileSha).toBeNull();
        expect(row.workflowIncompleteAt).toBeNull();
        expect(row.workflowInputSha).toBe('b'.repeat(40));
      });
    });
  }
);
