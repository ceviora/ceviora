// @vitest-environment node
/**
 * R2 of the re-match reads and closes one project at a time (ADR-0023 section 5): one enumeration of the projects that
 * have open findings of the batch's advisories, then for each project (in id order) its page and its close, and only
 * then the page of the next project. The enumeration (`... GROUP BY "projectId"`) is told apart from the page reads
 * (`SELECT id, "projectId", ...`) by what each selects, not by the table's spelling.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/rematch-read-order.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { rematchRun } from '@/app/lib/supply-chain/rematch';

const events = vi.hoisted(() => [] as string[]);
vi.mock('@/app/lib/supply-chain/findings', async importOriginal => {
  const real =
    await importOriginal<typeof import('@/app/lib/supply-chain/findings')>();
  return {
    ...real,
    resolveFindingsById: ((
      ...args: Parameters<typeof real.resolveFindingsById>
    ) => {
      if (args[2].length > 0) events.push(`resolve:${args[1]}`);
      return real.resolveFindingsById(...args);
    }) as typeof real.resolveFindingsById,
  };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const NOW = new Date('2095-08-09T12:00:00Z');
const ECO = 'rematch-order-test';

describe.skipIf(!url)(
  're-match R2: the order of the reads and the closes',
  () => {
    let db: PrismaClient;
    let teamId: string;
    const stamp = Date.now();

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
      teamId = (
        await db.team.create({
          data: { name: `ro-${stamp}`, slug: `ro-${stamp}` },
        })
      ).id;
      const { setNotifyQueueForTesting } =
        await import('@/app/lib/supply-chain/notify-queue');
      setNotifyQueueForTesting({ add: (async () => undefined) as never });
    });
    afterAll(async () => {
      const { setNotifyQueueForTesting } =
        await import('@/app/lib/supply-chain/notify-queue');
      setNotifyQueueForTesting(null);
      if (!db) return;
      await db.projectFinding.deleteMany({
        where: { advisoryId: { startsWith: `GHSA-ro-${stamp}` } },
      });
      await db.osvAdvisory.deleteMany({
        where: { id: { startsWith: `GHSA-ro-${stamp}` } },
      });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.osvSyncRun.deleteMany({ where: { ecosystem: ECO } });
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    });

    // 1,001 findings are more than a page: a project of that size is read alone, a page at a time. 3 findings are a small
    // project: the three projects are read together as a group, and closed one by one
    for (const perProject of [1001, 3])
      it(`enumeration, then each project read and closed before the next one (${perProject} findings each)`, async () => {
        const advisoryId = `GHSA-ro-${stamp}-${perProject}`;
        const pkg = `ro-pkg-${stamp}`;
        const range = {
          ecosystem: 'npm',
          name: pkg,
          rangeType: 'SEMVER',
          introduced: '0',
          fixed: '9.0.0',
        };
        await db.osvAdvisory.create({
          data: {
            id: advisoryId,
            modified: NOW,
            syncedAt: NOW,
            isMalicious: false,
            aliases: [],
            raw: {},
            ranges: { create: [range] },
          },
        });
        const ids: string[] = [];
        for (let i = 0; i < 3; i++) {
          const project = await db.supplyChainProject.create({
            data: {
              teamId,
              name: `ro-${stamp}-${perProject}-${i}`,
              slug: `ro-${stamp}-${perProject}-${i}`,
            },
          });
          ids.push(project.id);
          // fixed versions: stale, R2 closes them
          await db.projectFinding.createMany({
            data: Array.from({ length: perProject }, (_, i) => `9.1.${i}`).map(
              version => ({
                projectId: project.id,
                advisoryId,
                ecosystem: 'npm',
                name: pkg,
                version,
              })
            ),
          });
        }
        ids.sort();
        const run = await db.osvSyncRun.create({
          data: {
            ecosystem: ECO,
            status: 'succeeded',
            startedAt: NOW,
            finishedAt: new Date(NOW.getTime() + 1000),
          },
        });
        events.length = 0;
        const recording = new Proxy(db, {
          get(target, prop) {
            const v = Reflect.get(target, prop) as unknown;
            if (prop !== '$queryRaw')
              return typeof v === 'function' ? v.bind(target) : v;
            return (strings: TemplateStringsArray, ...values: unknown[]) => {
              const text = strings.join(' ');
              if (text.includes('GROUP BY "projectId"'))
                events.push('enumerate');
              else if (text.includes('SELECT id, "projectId"'))
                events.push(`page:${values[0]}`);
              return (v as (...a: unknown[]) => unknown).call(
                target,
                strings,
                ...values
              );
            };
          },
        });

        const result = await rematchRun(recording, run.id, { now: () => NOW });

        expect(result.resolved).toBe(3 * perProject);
        expect(events).toEqual(
          perProject > 1000
            ? [
                'enumerate',
                // a page of 1,000, closed, then the last one, closed: one project before the next
                ...ids.flatMap(id => [
                  `page:${id}`,
                  `resolve:${id}`,
                  `page:${id}`,
                  `resolve:${id}`,
                ]),
              ]
            : [
                'enumerate',
                `page:${ids.join(',')}`,
                ...ids.map(id => `resolve:${id}`),
              ]
        );
      });

    it('lists the projects a page at a time: page 2 and 5 projects are 3 listings, and each project is read once', async () => {
      const id = `GHSA-ro-page-${stamp}`;
      const pkg = `ro-page-pkg-${stamp}`;
      const later = new Date(NOW.getTime() + 60_000);
      await db.osvAdvisory.create({
        data: {
          id,
          modified: later,
          syncedAt: later,
          isMalicious: false,
          aliases: [],
          raw: {},
          ranges: {
            create: [
              {
                ecosystem: 'npm',
                name: pkg,
                rangeType: 'SEMVER',
                introduced: '0',
                fixed: '9.0.0',
              },
            ],
          },
        },
      });
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const project = await db.supplyChainProject.create({
          data: { teamId, name: `rp-${stamp}-${i}`, slug: `rp-${stamp}-${i}` },
        });
        ids.push(project.id);
        await db.projectFinding.create({
          data: {
            projectId: project.id,
            advisoryId: id,
            ecosystem: 'npm',
            name: pkg,
            version: '9.1.0',
          },
        });
      }
      ids.sort();
      // only this test's advisory is newer than this run's start
      const run = await db.osvSyncRun.create({
        data: {
          ecosystem: ECO,
          status: 'succeeded',
          startedAt: later,
          finishedAt: new Date(later.getTime() + 1000),
        },
      });
      events.length = 0;
      const listings: string[] = [];
      const recording = new Proxy(db, {
        get(target, prop) {
          const v = Reflect.get(target, prop) as unknown;
          if (prop !== '$queryRaw')
            return typeof v === 'function' ? v.bind(target) : v;
          return (strings: TemplateStringsArray, ...values: unknown[]) => {
            const text = strings.join(' ');
            if (text.includes('GROUP BY "projectId"'))
              listings.push(String(values[1]));
            else if (text.includes('SELECT id, "projectId"'))
              events.push(`page:${values[0]}`);
            return (v as (...a: unknown[]) => unknown).call(
              target,
              strings,
              ...values
            );
          };
        },
      });

      const result = await rematchRun(recording, run.id, {
        now: () => new Date(later.getTime() + 2000),
        projectPage: 2,
      });

      expect(result.resolved).toBe(5);
      // after '', after the 2nd project, after the 4th project
      expect(listings).toEqual(['', ids[1], ids[3]]);
      // the listed projects are small, so they are read in groups: every project is in one read, and in one only
      expect(
        events
          .filter(e => e.startsWith('page:'))
          .flatMap(e => e.slice(5).split(','))
      ).toEqual(ids);
      await db.projectFinding.deleteMany({ where: { advisoryId: id } });
      await db.osvAdvisory.delete({ where: { id } });
    });
  }
);
