// @vitest-environment node
/**
 * A repository that left the selection (disabled, `not-found`) and the two writers that act on it (tracked CRO-5 of
 * ADR-0028 stage 2): the daily purge deletes it and its project after 30 days, and the installation's list switches
 * it on again when the selection takes it back. Both now read the row (and the project) again under their locks: the
 * purge does not delete a repository the list took back meanwhile, and the list does not switch on a row whose
 * project a deletion holds.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { applyListedRepository } from '@/app/lib/github-app/installation-sync';
import { purgeDroppedRepositories } from '@/app/lib/github-app/maintenance';
import { setRepositoryEnabled } from '@/app/lib/github/connections';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghd-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_800_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const DAY = 24 * 60 * 60 * 1000;

type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

describe.skipIf(!url)(
  'a dropped repository between the purge, the list and a deletion',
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

    /** Holds `first` in a transaction, lets `other` start and queue on a lock, then runs `then` and commits. */
    const race = async <T>(
      first: (tx: Tx) => Promise<void>,
      other: () => Promise<T>,
      then: (tx: Tx) => Promise<void>
    ) => {
      let held!: () => void;
      const isHeld = new Promise<void>(r => (held = r));
      let release!: () => void;
      const released = new Promise<void>(r => (release = r));
      const holder = db.$transaction(
        async tx => {
          await first(tx);
          held();
          await released;
          await then(tx);
        },
        { timeout: 30_000, maxWait: 10_000 }
      );
      await isHeld;
      const result = other();
      await lockWaiter();
      release();
      await expect(holder).resolves.toBeUndefined();
      return result;
    };

    /** An active installation with a repository that left its selection `droppedDaysAgo` days ago. */
    const setup = async (droppedDaysAgo: number) => {
      const now = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(team.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + BigInt(++seq)),
      });
      const project = await db.supplyChainProject.create({
        data: {
          teamId: team.id,
          name: `${tag}-p${++seq}`,
          slug: `${tag}-p${seq}`,
        },
      });
      const githubRepositoryId = base + 50_000n + BigInt(++seq);
      const repo = await db.githubRepository.create({
        data: githubRepositoryData(inst.id, githubRepositoryId, {
          projectId: project.id,
          enabled: false,
          syncStatus: 'not-found',
        }),
      });
      await db.$executeRaw`
        UPDATE github_repositories SET "updatedAt" = ${new Date(now.getTime() - droppedDaysAgo * DAY).toISOString()}::timestamp
        WHERE id = ${repo.id}`;
      const known = await db.githubRepository.findUniqueOrThrow({
        where: { id: repo.id },
      });
      const reenable = (tx: Tx) =>
        applyListedRepository(tx, {
          installation: { id: inst.id, teamId: team.id, boundById: null },
          now,
          repo: {
            githubRepositoryId,
            fullName: 'octo-org/app',
            private: true,
            defaultBranch: 'main',
          },
          known,
          room: true,
        });
      return { now, team, inst, project, repo, reenable };
    };

    it('the purge does not delete a repository that the list takes back meanwhile (nor its project)', async () => {
      const s = await setup(31);
      let reenabled: unknown;
      // The list's order (syncInstallationRepositories): the installation's row FOR NO KEY UPDATE, then the rows
      const result = await race(
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM github_installations WHERE id = ${s.inst.id} FOR NO KEY UPDATE`;
        },
        () => purgeDroppedRepositories(db, () => s.now),
        async tx => {
          reenabled = await s.reenable(tx);
        }
      );
      expect(reenabled).toBe('reenabled');
      expect(result).toMatchObject({ repositories: 0, projects: 0, failed: 0 });
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.repo.id },
          })
        ).enabled
      ).toBe(true);
      expect(
        await db.supplyChainProject.count({ where: { id: s.project.id } })
      ).toBe(1);
    });

    it('the list does not switch on a row whose project a deletion holds, and waits for it', async () => {
      const s = await setup(1);
      // The deletion's order (deleteProject): the project's row FOR UPDATE, then the repository switched off
      const result = await race(
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM supply_chain_projects WHERE id = ${s.project.id} FOR UPDATE`;
          await tx.supplyChainProject.update({
            where: { id: s.project.id },
            data: { deletedAt: s.now },
          });
        },
        () => db.$transaction(tx => s.reenable(tx)),
        async tx => {
          await tx.githubRepository.updateMany({
            where: { projectId: s.project.id },
            data: { enabled: false },
          });
        }
      );
      expect(result).toBe('skipped');
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.repo.id },
          })
        ).enabled
      ).toBe(false);
    });

    it('still purges a repository that stays dropped, and still switches on one whose project is live', async () => {
      const dropped = await setup(31);
      expect(
        await purgeDroppedRepositories(db, () => dropped.now)
      ).toMatchObject({
        projects: 1,
        failed: 0,
      });
      expect(
        await db.githubRepository.count({ where: { id: dropped.repo.id } })
      ).toBe(0);
      expect(
        await db.supplyChainProject.count({ where: { id: dropped.project.id } })
      ).toBe(0);

      const back = await setup(1);
      expect(await db.$transaction(tx => back.reenable(tx))).toBe('reenabled');
    });

    it('the purge waits for a deletion that holds the project, and then leaves the row (it is no longer old)', async () => {
      const s = await setup(31);
      const result = await race(
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM supply_chain_projects WHERE id = ${s.project.id} FOR UPDATE`;
          await tx.supplyChainProject.update({
            where: { id: s.project.id },
            data: { deletedAt: s.now },
          });
        },
        () => purgeDroppedRepositories(db, () => s.now),
        async tx => {
          await tx.githubRepository.updateMany({
            where: { projectId: s.project.id },
            data: { enabled: false },
          });
        }
      );
      expect(result).toMatchObject({ repositories: 0, projects: 0, failed: 0 });
      const project = await db.supplyChainProject.findUniqueOrThrow({
        where: { id: s.project.id },
      });
      expect(project.deletedAt).not.toBeNull();
      expect(
        await db.githubRepository.count({ where: { id: s.repo.id } })
      ).toBe(1);
    });

    it('switching a repository on by hand waits for a deletion of its project, and then refuses', async () => {
      const s = await setup(1);
      const user = await db.user.create({
        data: {
          email: `${tag}-${++seq}@example.test`,
          passwordHash: 'x',
          name: 'owner',
        },
      });
      await db.teamMember.create({
        data: { userId: user.id, teamId: s.team.id, role: 'OWNER' },
      });
      const audit = {
        userId: user.id,
        ipAddress: '127.0.0.1',
        userAgent: 'test',
      };
      const result = await race(
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM supply_chain_projects WHERE id = ${s.project.id} FOR UPDATE`;
          await tx.supplyChainProject.update({
            where: { id: s.project.id },
            data: { deletedAt: s.now },
          });
        },
        () => setRepositoryEnabled(db, user.id, s.repo.id, true, audit, s.now),
        async tx => {
          await tx.githubRepository.updateMany({
            where: { projectId: s.project.id },
            data: { enabled: false },
          });
        }
      );
      expect(result).toMatchObject({ ok: false, reason: 'project-deleted' });
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.repo.id },
          })
        ).enabled
      ).toBe(false);
      await db.teamMember.deleteMany({ where: { userId: user.id } });
      await db.user.delete({ where: { id: user.id } }).catch(() => undefined);
    });
  }
);
