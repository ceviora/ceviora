// @vitest-environment node
/**
 * The operations around the partial index `project_findings_open_key`:
 *  - the preflight before `migrate` (scripts/db-preflight-open-key.ts) refuses a table with rows and no valid index,
 *    and lets an empty table (or no table) through;
 *  - the CREATE INDEX CONCURRENTLY of the runbook (docs/docker.md, read from the file) builds an index that
 *    `prisma migrate diff` finds equal to schema.prisma, so the push that follows it is a no-op.
 *
 * It drops and rebuilds the index of the database, so it assumes a throwaway one and `--no-file-parallelism`.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/open-key-index-ops.db.test.ts
 *   (set up the database as in rematch.db.test.ts; DATABASE_URL must point at the same database; no superuser is needed)
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  checkOpenKeyIndex,
  main,
  OPEN_KEY_INDEX,
} from '../../../scripts/db-preflight-open-key';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const run = promisify(execFile);

/** The statement of the runbook, exactly as written in docs/docker.md (the first sql block, up to its semicolon). */
const runbookCreate = (): string => {
  const doc = readFileSync(resolve(process.cwd(), 'docs/docker.md'), 'utf8');
  const m =
    /```sql\n(CREATE INDEX CONCURRENTLY IF NOT EXISTS project_findings_open_key[^;]*;)/.exec(
      doc
    );
  if (!m)
    throw new Error('the CREATE INDEX of the runbook is not in docs/docker.md');
  return m[1]!;
};

describe.skipIf(!url)(
  'project_findings_open_key: preflight and runbook',
  () => {
    let db: PrismaClient;
    let teamId: string | undefined;
    const stamp = Date.now();
    const advisoryId = `GHSA-okops-${stamp}`;

    const dropIndex = () =>
      db.$executeRawUnsafe(`DROP INDEX IF EXISTS ${OPEN_KEY_INDEX}`);
    const rebuild = async () => {
      await dropIndex();
      await db.$executeRawUnsafe(runbookCreate());
    };

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 2 });
      teamId = (
        await db.team.create({
          data: { name: `okops-${stamp}`, slug: `okops-${stamp}` },
        })
      ).id;
      const project = await db.supplyChainProject.create({
        data: { teamId, name: `okops-${stamp}`, slug: `okops-${stamp}` },
      });
      await db.osvAdvisory.create({
        data: {
          id: advisoryId,
          modified: new Date(),
          isMalicious: false,
          aliases: [],
          raw: {},
        },
      });
      // The table has a row, whatever else is in the database
      await db.projectFinding.create({
        data: {
          projectId: project.id,
          advisoryId,
          ecosystem: 'npm',
          name: 'okops',
          version: '1.0.0',
        },
      });
    }, 60_000);

    afterAll(async () => {
      // Nothing to clean up when beforeAll failed before the team was made
      if (!db || !teamId) return;
      await rebuild(); // leave the index valid for the files that run after this one
      await db.projectFinding.deleteMany({ where: { advisoryId } });
      await db.osvAdvisory.deleteMany({ where: { id: advisoryId } });
      await db.supplyChainProject.deleteMany({ where: { teamId } });
      await db.team.delete({ where: { id: teamId } });
      await db.$disconnect();
    }, 60_000);

    it('rows and a valid index: the preflight passes', async () => {
      await rebuild();
      await expect(checkOpenKeyIndex(db)).resolves.toMatch(
        /exists and is valid/
      );
    });

    it('rows and no index: the preflight fails and names the runbook', async () => {
      await dropIndex();
      try {
        await expect(checkOpenKeyIndex(db)).rejects.toThrow(
          /does not exist.*CREATE INDEX CONCURRENTLY.*docs\/docker\.md/
        );
      } finally {
        await rebuild();
      }
    });

    it('rows and an INVALID index (a failed CONCURRENTLY build): the preflight fails', async () => {
      // As in production, without a superuser: a unique CONCURRENTLY build over two open rows fails on the second and
      // leaves an INVALID index of that name (outside a transaction, as the runbook builds it)
      await dropIndex();
      const second = await db.supplyChainProject.create({
        data: {
          teamId: teamId!,
          name: `okops2-${stamp}`,
          slug: `okops2-${stamp}`,
        },
      });
      await db.projectFinding.create({
        data: {
          projectId: second.id,
          advisoryId,
          ecosystem: 'npm',
          name: 'okops2',
          version: '1.0.0',
        },
      });
      try {
        await expect(
          db.$executeRawUnsafe(
            `CREATE UNIQUE INDEX CONCURRENTLY ${OPEN_KEY_INDEX} ON project_findings ((1)) WHERE "resolvedAt" IS NULL`
          )
        ).rejects.toThrow();
        const [row] = await db.$queryRawUnsafe<Array<{ indisvalid: boolean }>>(
          `SELECT indisvalid FROM pg_index WHERE indexrelid = '${OPEN_KEY_INDEX}'::regclass`
        );
        expect(row?.indisvalid).toBe(false);
        await expect(checkOpenKeyIndex(db)).rejects.toThrow(/INVALID/);
      } finally {
        await dropIndex();
        await db.projectFinding.deleteMany({ where: { projectId: second.id } });
        await rebuild();
      }
    });

    it('rows and a VALID index of the same name with another definition: the preflight fails', async () => {
      await dropIndex();
      // the columns in another order: valid, but not the index the code reads
      await db.$executeRawUnsafe(
        `CREATE INDEX CONCURRENTLY ${OPEN_KEY_INDEX} ON project_findings ("projectId", "advisoryId", name, ecosystem, version) WHERE "resolvedAt" IS NULL`
      );
      try {
        await expect(checkOpenKeyIndex(db)).rejects.toThrow(
          /definition differs/
        );
      } finally {
        await rebuild();
      }
    });

    it('an empty table, or no table: the preflight passes whatever the index', async () => {
      const schema = `okops_${stamp}`;
      await db.$executeRawUnsafe(`CREATE SCHEMA ${schema}`);
      try {
        // no table in the schema (the first push)
        await db.$transaction(async tx => {
          await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${schema}`);
          await expect(checkOpenKeyIndex(tx)).resolves.toMatch(/empty/);
        });
        // a table with no rows and no index
        await db.$executeRawUnsafe(
          `CREATE TABLE ${schema}.project_findings (LIKE public.project_findings)`
        );
        await db.$transaction(async tx => {
          await tx.$executeRawUnsafe(`SET LOCAL search_path TO ${schema}`);
          await expect(checkOpenKeyIndex(tx)).resolves.toMatch(/empty/);
        });
      } finally {
        await db.$executeRawUnsafe(`DROP SCHEMA ${schema} CASCADE`);
      }
    });

    it('main() exits 0 for a valid index and 1 for a missing one', async () => {
      await rebuild();
      expect(await main([])).toBe(0);
      await dropIndex();
      try {
        expect(await main([])).toBe(1);
      } finally {
        await rebuild();
      }
    });

    it('the index of the runbook is the one schema.prisma describes (migrate diff finds no difference)', async () => {
      await rebuild();
      // exit code 0: no difference; 2: a difference (the promise rejects with it)
      const result = await run(
        resolve(process.cwd(), 'node_modules/.bin/prisma'),
        [
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          'prisma/schema.prisma',
          '--exit-code',
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, DATABASE_URL: url, CHECKPOINT_DISABLE: '1' },
          timeout: 90_000,
        }
      );
      expect(result.stdout).toMatch(/No difference detected/);
    }, 120_000);
  }
);
