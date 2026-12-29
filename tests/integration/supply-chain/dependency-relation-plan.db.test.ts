// @vitest-environment node
/**
 * The inbox reads how each version came into its project by one probe per row of the page, whatever the statistics say
 * and however many other sets have the same packages (ADR-0033 section 1), against a real PostgreSQL. With statistics
 * that count `set_components` as empty (an ANALYZE right after a large delete) a plain join compares every row of the
 * table with every row of the page; with the index on (ecosystem, name, version) a probe goes over the sets of everyone.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/dependency-relation-plan.db.test.ts
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { listTeamFindings } from '@/app/lib/supply-chain/team-findings';
import { planNodesOf, rowsReadOf } from './plan-test-helpers';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const PACKAGES = 20_000;
const FINDINGS = 200;
const OTHER_SETS = 200;
class Undo extends Error {}

let db: PrismaClient;
beforeAll(async () => {
  if (!url) return;
  process.env['DATABASE_URL'] = url;
  const { createPrismaClient } = await import('@/lib/prisma-client');
  db = createPrismaClient({}, { connectionString: url, max: 2 });
});
afterAll(async () => {
  if (!url) return;
  // (the row count that ANALYZE wrote is not undone with the transaction)
  await db.$executeRaw`ANALYZE set_components`;
  await db.$disconnect();
});

it.skipIf(!url).each(['count the table as empty', 'are fresh'])(
  'reads one row of set_components per finding when the statistics %s',
  { timeout: 60_000 },
  async statistics => {
    const stamp = `${Date.now()}`;
    let read = -1;
    let answered = 0;
    await db
      .$transaction(
        async tx => {
          const { id: teamId } = await tx.team.create({
            data: { name: `rp-${stamp}`, slug: `rp-${stamp}` },
          });
          const { id: userId } = await tx.user.create({
            data: { email: `rp-${stamp}@example.test`, passwordHash: 'x' },
          });
          await tx.teamMember.create({
            data: { teamId, userId, role: 'OWNER' },
          });
          const { id: projectId } = await tx.supplyChainProject.create({
            data: { teamId, name: 'p', slug: `rp-${stamp}` },
          });
          await tx.osvAdvisory.create({
            data: {
              id: `GHSA-rp-${stamp}`,
              modified: new Date(),
              isMalicious: false,
              aliases: [],
              raw: {},
            },
          });
          await tx.$executeRaw`DELETE FROM set_components`;
          await tx.$executeRaw`ANALYZE set_components`;
          const { id: setId } = await tx.componentSet.create({
            data: { projectId, digest: stamp, componentCount: PACKAGES },
          });
          await tx.$executeRaw`
            INSERT INTO set_components ("componentSetId", ecosystem, name, version, direct, dev)
            SELECT ${setId}, 'npm', 'p' || g, '1.0.' || g, g = 1, false FROM generate_series(1, ${PACKAGES}::int) g`;
          await tx.$executeRaw`
            INSERT INTO component_sets (id, "projectId", digest, "componentCount")
            SELECT 'rp-' || ${stamp} || '-' || s, ${projectId}, 'other-' || s, ${FINDINGS}::int
            FROM generate_series(1, ${OTHER_SETS}::int) s`;
          await tx.$executeRaw`
            INSERT INTO set_components ("componentSetId", ecosystem, name, version, direct, dev)
            SELECT 'rp-' || ${stamp} || '-' || s, 'npm', 'p' || g, '1.0.' || g, false, false
            FROM generate_series(1, ${OTHER_SETS}::int) s, generate_series(1, ${FINDINGS}::int) g`;
          if (statistics === 'are fresh')
            await tx.$executeRaw`ANALYZE set_components`;
          const { id: snapshotId } = await tx.dependencySnapshot.create({
            data: {
              projectId,
              componentSetId: setId,
              ref: 'main',
              lockfileKind: 'pnpm-lock',
            },
          });
          await tx.projectRefHead.create({
            data: { projectId, ref: 'main', snapshotId },
          });
          await tx.projectFinding.createMany({
            data: Array.from({ length: FINDINGS }, (_, i) => ({
              projectId,
              advisoryId: `GHSA-rp-${stamp}`,
              ecosystem: 'npm',
              name: `p${i + 1}`,
              version: `1.0.${i + 1}`,
            })),
          });
          // The same client, and the plan of the one statement that joins the page with the sets
          const watching = new Proxy(tx, {
            get(target, prop) {
              const value = Reflect.get(target, prop) as unknown;
              if (prop !== '$queryRaw')
                return typeof value === 'function' ? value.bind(target) : value;
              return async (first: unknown, ...rest: unknown[]) => {
                const sql = first as Prisma.Sql;
                if (sql.text?.includes('WITH ORDINALITY AS w('))
                  read = rowsReadOf(
                    planNodesOf(
                      await target.$queryRawUnsafe(
                        `EXPLAIN (ANALYZE, FORMAT JSON) ${sql.text}`,
                        ...sql.values
                      )
                    ),
                    'set_components'
                  );
                return target.$queryRaw(first as never, ...(rest as never[]));
              };
            },
          });
          const result = await listTeamFindings(
            watching as never,
            userId,
            teamId
          );
          if (!result || result === 'project-not-found')
            throw new Error('no list');
          answered = result.findings.filter(f => f.dependency).length;
          throw new Undo();
        },
        { timeout: 50_000 }
      )
      .catch(error => {
        if (!(error instanceof Undo)) throw error;
      });
    expect(answered).toBe(FINDINGS);
    expect(read).toBe(FINDINGS);
  }
);
