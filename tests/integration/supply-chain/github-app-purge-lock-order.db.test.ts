// @vitest-environment node
/**
 * The lock order of the purge of a removed installation against a project's deletion (tracked CRO-3 of ADR-0028
 * stage 2). The deletion locks the project's row and then switches the repository off (management.ts
 * `deleteProject`); the purge locked the repository rows and then deleted the projects. Taken in those orders, the
 * two deadlock. The purge now locks the projects before the repository rows, so it waits for the deletion and then
 * purges as before.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { purgeRemovedInstallations } from '@/app/lib/github-app/maintenance';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_600_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)(
  'lock order of the installation purge and a project deletion',
  () => {
    let db: PrismaClient;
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

    it('the purge waits for a deletion that holds the project, then purges (no deadlock)', async () => {
      const now = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-t`, slug: `${tag}-t` },
      });
      teamIds.push(team.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + 1n, {
          removedAt: new Date(now.getTime() - 31 * DAY),
        }),
      });
      const project = await db.supplyChainProject.create({
        data: { teamId: team.id, name: `${tag}-p`, slug: `${tag}-p` },
      });
      await db.githubRepository.create({
        data: githubRepositoryData(inst.id, base + 50_001n, {
          projectId: project.id,
          enabled: false,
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
      const purge = purgeRemovedInstallations(db, () => now);
      // the purge's transaction queues on a row the deletion holds
      await lockWaiter();
      release();

      await expect(deletion).resolves.toBeUndefined();
      const result = await purge;
      expect(result.failed).toBe(0);
      expect(result.installations).toBeGreaterThanOrEqual(1);
      expect(
        await db.githubInstallation.count({ where: { id: inst.id } })
      ).toBe(0);
      expect(
        await db.supplyChainProject.count({ where: { id: project.id } })
      ).toBe(0);
    });
    it('the purge does not deadlock with a reinstall that takes the project over (it keeps the project)', async () => {
      const now = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-t2`, slug: `${tag}-t2` },
      });
      teamIds.push(team.id);
      const removed = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + 2n, {
          removedAt: new Date(now.getTime() - 31 * DAY),
        }),
      });
      const fresh = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + 3n),
      });
      const project = await db.supplyChainProject.create({
        data: { teamId: team.id, name: `${tag}-p2`, slug: `${tag}-p2` },
      });
      const old = await db.githubRepository.create({
        data: githubRepositoryData(removed.id, base + 50_002n, {
          projectId: project.id,
          enabled: false,
        }),
      });

      let moved!: () => void;
      const oldRowMoved = new Promise<void>(r => (moved = r));
      let release!: () => void;
      const released = new Promise<void>(r => (release = r));
      // The takeover's order (installation-sync.ts applyListedRepository): the new installation's row, the old
      // repository row's project to null, then a new row pointing at the project (its foreign key check)
      const takeover = db.$transaction(
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM github_installations WHERE id = ${fresh.id} FOR NO KEY UPDATE`;
          await tx.githubRepository.update({
            where: { id: old.id },
            data: { projectId: null },
          });
          moved();
          await released;
          await tx.githubRepository.create({
            data: githubRepositoryData(fresh.id, base + 50_002n, {
              projectId: project.id,
            }),
          });
        },
        { timeout: 30_000, maxWait: 10_000 }
      );
      await oldRowMoved;
      const purge = purgeRemovedInstallations(db, () => now);
      // the purge has locked the project and waits for the old repository row
      await lockWaiter();
      release();

      await expect(takeover).resolves.toBeUndefined();
      const result = await purge;
      expect(result.failed).toBe(0);
      expect(
        await db.githubInstallation.count({ where: { id: removed.id } })
      ).toBe(0);
      // the project moved to the new installation and is kept
      expect(
        await db.supplyChainProject.count({ where: { id: project.id } })
      ).toBe(1);
    });
  }
);
