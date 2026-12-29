// @vitest-environment node
/**
 * The lock order of a sync's result against a project's deletion (tracked CRO-R2 of ADR-0028 stage 2). The deletion
 * locks the project's row and then switches the repository off (app/lib/supply-chain/management.ts `deleteProject`);
 * the sync's result writes the repository's row and then findings whose foreign key locks the project. Taken in those
 * orders, the two deadlock and PostgreSQL aborts one of them. The result now locks the project before the repository,
 * so it waits for the deletion, sees the repository switched off and writes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_400_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number) => n.toString(16).padStart(40, '0');

const UNPINNED = `on: push
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: some-org/deploy@main
`;

/** One repository with one workflow file and no lockfile. */
const fakeGithub = {
  createInstallationToken: async () => 'ghs_fake',
  getRepository: async () => ({
    fullName: 'octo-org/app',
    private: true,
    defaultBranch: 'main',
  }),
  getBranchHead: async () => hex(1),
  getTree: async () => ({
    truncated: false,
    tree: [{ path: '.github', type: 'tree', sha: hex(2) }],
  }),
  getBlob: async () => Buffer.from(''),
  getGithubTree: async () => ({
    truncated: false,
    tree: [
      { path: 'workflows', type: 'tree', sha: hex(3) },
      {
        path: 'workflows/ci.yml',
        type: 'blob',
        sha: hex(4),
        size: UNPINNED.length,
        mode: '100644',
      },
    ],
  }),
  getWorkflowBlob: async () => Buffer.from(UNPINNED),
};

describe.skipIf(!url)(
  'lock order of a sync result and a project deletion',
  () => {
    let db: PrismaClient;
    let seq = 0;
    const teamIds: string[] = [];

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
    });
    afterAll(async () => {
      if (!db) return;
      await db.supplyChainProject.deleteMany({
        where: { teamId: { in: teamIds } },
      });
      await db.team.deleteMany({ where: { id: { in: teamIds } } });
      await db.$disconnect();
    });

    const deps = (now: Date): SyncDeps => ({
      db,
      client: fakeGithub as unknown as GithubClient,
      signer: { sign: async () => 'c2ln' },
      appId: '12345',
      now: () => now,
      gate: new RateLimitGate(() => now),
      // no lockfile in the fake: the dependency check is never reached
      check: (async () => {
        throw new Error('not expected');
      }) as never,
      workflowScan: true,
    });

    /** Waits until some session of this database waits on a row lock. */
    const lockWaiter = async () => {
      for (let i = 0; i < 200; i++) {
        const rows = await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (Number(rows[0]?.n ?? 0) > 0) return;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error('nobody waited on a lock');
    };

    it('the result waits for a deletion that holds the project, then writes nothing (no deadlock)', async () => {
      const now = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(team.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + BigInt(++seq), {
          workflowScanEnabledAt: now,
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
        data: githubRepositoryData(inst.id, base + 50_000n + BigInt(++seq), {
          projectId: project.id,
          syncRequestedAt: new Date(now.getTime() - 1000),
        }),
      });

      let locked!: () => void;
      const projectLocked = new Promise<void>(r => (locked = r));
      let release!: () => void;
      const released = new Promise<void>(r => (release = r));
      // The deletion's order (deleteProject): the project's row FOR UPDATE, then the repository switched off
      const deletion = db.$transaction(
        async tx => {
          await tx.$queryRaw`
          SELECT id FROM supply_chain_projects WHERE id = ${project.id} FOR UPDATE`;
          await tx.supplyChainProject.update({
            where: { id: project.id },
            data: { deletedAt: now },
          });
          locked();
          await released;
          await tx.githubRepository.updateMany({
            where: { projectId: project.id },
            data: { enabled: false },
          });
        },
        { timeout: 30_000, maxWait: 10_000 }
      );
      await projectLocked;
      const sync = syncRepository(
        deps(new Date(now.getTime() + 60_000)),
        repo.id
      );
      // the result's transaction queues on the project's row
      await lockWaiter();
      release();

      await expect(deletion).resolves.toBeUndefined();
      await expect(sync).resolves.toEqual({ result: 'ineligible' });
      expect(
        await db.workflowFinding.count({ where: { projectId: project.id } })
      ).toBe(0);
      const after = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      expect(after.enabled).toBe(false);
      expect(after.workflowScanStatus).toBe('pending');
    });
  }
);
