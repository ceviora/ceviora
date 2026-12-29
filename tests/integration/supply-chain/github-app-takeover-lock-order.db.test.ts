// @vitest-environment node
/**
 * The lock order of a reinstall that takes a project over (installation-sync.ts `applyListedRepository`) against the
 * other writers of the same project (tracked CRO-4 of ADR-0028 stage 2). The takeover wrote the old repository row and
 * then locked the project through the new row's foreign key; a project's deletion locks the project and then switches
 * the repository off. Taken in those orders, the two deadlock. The takeover now locks the project first (FOR NO KEY
 * UPDATE), reads it again, and makes a new project when the old one was deleted meanwhile.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { applyListedRepository } from '@/app/lib/github-app/installation-sync';
import { purgeRemovedInstallations } from '@/app/lib/github-app/maintenance';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_700_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(!url)(
  'lock order of a project takeover and the other writers of the project',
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

    /** A team, its removed installation with a row of the project, and the new installation that lists the repo. */
    const setup = async (removedDaysAgo: number) => {
      const now = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(team.id);
      const removed = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + BigInt(++seq), {
          removedAt: new Date(now.getTime() - removedDaysAgo * DAY),
        }),
      });
      const fresh = await db.githubInstallation.create({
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
      const old = await db.githubRepository.create({
        data: githubRepositoryData(removed.id, githubRepositoryId, {
          projectId: project.id,
          enabled: false,
        }),
      });
      const takeover = () =>
        db.$transaction(
          tx =>
            applyListedRepository(tx, {
              installation: {
                id: fresh.id,
                teamId: team.id,
                boundById: null,
              },
              now,
              repo: {
                githubRepositoryId,
                fullName: 'octo-org/app',
                private: true,
                defaultBranch: 'main',
              },
              known: undefined,
              room: true,
            }),
          { timeout: 30_000, maxWait: 10_000 }
        );
      const newRow = () =>
        db.githubRepository.findUniqueOrThrow({
          where: {
            installationId_githubRepositoryId: {
              installationId: fresh.id,
              githubRepositoryId,
            },
          },
        });
      return { now, team, removed, fresh, project, old, takeover, newRow };
    };

    /** Holds `first` in a transaction, lets `other` start and queue on a lock, then runs `then` and commits. */
    const race = async <T>(
      first: (
        tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]
      ) => Promise<void>,
      other: () => Promise<T>,
      then: (
        tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]
      ) => Promise<void>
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

    it('waits for a deletion that holds the project, and then makes a new project (no deadlock)', async () => {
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
        s.takeover,
        async tx => {
          await tx.githubRepository.updateMany({
            where: { projectId: s.project.id },
            data: { enabled: false },
          });
        }
      );
      expect(result).toBe('created');
      // the deleted project is not taken over: the new row has a project of its own, the old row keeps its project
      const row = await s.newRow();
      expect(row.projectId).not.toBeNull();
      expect(row.projectId).not.toBe(s.project.id);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.old.id },
          })
        ).projectId
      ).toBe(s.project.id);
    });

    it('waits for a purge that holds the project (FOR NO KEY UPDATE), and then makes a new project (no deadlock)', async () => {
      const s = await setup(31);
      // The purge's order (maintenance.ts purgeRemovedInstallations): the installation, the project FOR NO KEY UPDATE,
      // the repository rows FOR UPDATE, then the project and the installation deleted
      const result = await race(
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM github_installations WHERE id = ${s.removed.id} FOR UPDATE`;
          await tx.$queryRaw`
            SELECT id FROM supply_chain_projects WHERE id = ${s.project.id} FOR NO KEY UPDATE`;
        },
        s.takeover,
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM github_repositories WHERE "installationId" = ${s.removed.id} FOR UPDATE`;
          await tx.supplyChainProject.delete({ where: { id: s.project.id } });
          await tx.githubInstallation.delete({ where: { id: s.removed.id } });
        }
      );
      expect(result).toBe('created');
      const row = await s.newRow();
      expect(row.projectId).not.toBeNull();
      expect(row.projectId).not.toBe(s.project.id);
    });

    it('still takes a live project over when nothing else holds it', async () => {
      const s = await setup(1);
      expect(await s.takeover()).toBe('created');
      expect((await s.newRow()).projectId).toBe(s.project.id);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.old.id },
          })
        ).projectId
      ).toBeNull();
    });

    it('does not move the vendor hints of a project deleted meanwhile (the old row keeps them and its project)', async () => {
      const s = await setup(1);
      const vendor = await db.saasVendor.upsert({
        where: { slug: `${tag}-v` },
        create: { slug: `${tag}-v`, displayName: `${tag}-v` },
        update: {},
      });
      await db.githubRepositoryVendorHint.create({
        data: {
          repositoryId: s.old.id,
          vendorId: vendor.id,
          evidence: [],
          evidenceChangedAt: s.now,
        },
      });
      const result = await race(
        async tx => {
          await tx.$queryRaw`
            SELECT id FROM supply_chain_projects WHERE id = ${s.project.id} FOR UPDATE`;
          await tx.supplyChainProject.update({
            where: { id: s.project.id },
            data: { deletedAt: s.now },
          });
        },
        s.takeover,
        async tx => {
          await tx.githubRepository.updateMany({
            where: { projectId: s.project.id },
            data: { enabled: false },
          });
        }
      );
      expect(result).toBe('created');
      const row = await s.newRow();
      expect(
        await db.githubRepositoryVendorHint.count({
          where: { repositoryId: row.id },
        })
      ).toBe(0);
      expect(
        await db.githubRepositoryVendorHint.count({
          where: { repositoryId: s.old.id },
        })
      ).toBe(1);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.old.id },
          })
        ).projectId
      ).toBe(s.project.id);
      await db.saasVendor
        .delete({ where: { id: vendor.id } })
        .catch(() => undefined);
    });

    it('takes two repositories of one removed installation over while its purge runs (no deadlock)', async () => {
      const s = await setup(31);
      // a second repository of the same removed installation, with its own project
      const project2 = await db.supplyChainProject.create({
        data: {
          teamId: s.team.id,
          name: `${tag}-p${++seq}`,
          slug: `${tag}-p${seq}`,
        },
      });
      const githubRepositoryId2 = base + 60_000n + BigInt(++seq);
      await db.githubRepository.create({
        data: githubRepositoryData(s.removed.id, githubRepositoryId2, {
          projectId: project2.id,
          enabled: false,
        }),
      });
      const listed = (id: bigint, name: string) => ({
        githubRepositoryId: id,
        fullName: name,
        private: true,
        defaultBranch: 'main',
      });
      let first!: () => void;
      const firstTaken = new Promise<void>(r => (first = r));
      let release!: () => void;
      const released = new Promise<void>(r => (release = r));
      // One list transaction that takes the second repository over, pauses, then takes the first. The purge locks the
      // projects in its scan order (the first project first): it takes the free one and waits for the one the list holds
      const list = db.$transaction(
        async tx => {
          const installation = {
            id: s.fresh.id,
            teamId: s.team.id,
            boundById: null,
          };
          const one = await applyListedRepository(tx, {
            installation,
            now: s.now,
            repo: listed(githubRepositoryId2, 'octo-org/other'),
            known: undefined,
            room: true,
          });
          first();
          await released;
          const two = await applyListedRepository(tx, {
            installation,
            now: s.now,
            repo: listed(s.old.githubRepositoryId, 'octo-org/app'),
            known: undefined,
            room: true,
          });
          return [one, two];
        },
        { timeout: 30_000, maxWait: 10_000 }
      );
      await firstTaken;
      const purge = purgeRemovedInstallations(db, () => s.now);
      // the purge queues on a row the list holds
      await lockWaiter();
      release();
      await expect(list).resolves.toEqual(['created', 'created']);
      const result = await purge;
      expect(result.failed).toBe(0);
      // both projects moved to the new installation and are kept
      expect(
        await db.supplyChainProject.count({
          where: { id: { in: [s.project.id, project2.id] } },
        })
      ).toBe(2);
    });
  }
);
