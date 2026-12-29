/**
 * Retention deletes of a table, in short batches (shared by the audit log and the notification retention).
 *
 * One batch is one statement: a bounded SELECT of ids (`LIMIT`, `FOR UPDATE SKIP LOCKED`, so rows another run holds
 * are left) and a DELETE of those ids that repeats the `expired` condition (a row that stopped being expired between
 * the two is kept). The SELECT is a MATERIALIZED CTE: as `id IN (SELECT ... LIMIT)` the planner may re-run the subquery
 * inside the DELETE and take more than `LIMIT` rows (seen: a batch of 25 with a limit of 10), which defeats the point of
 * batching. At most `maxBatches` batches per run, so a run is bounded; a failure keeps what earlier batches deleted.
 * The next run continues where this one stopped.
 *
 * `table` is an identifier written in code (checked, never from input). The table needs `id` and `createdAt`.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';

export const DEFAULT_BATCH_SIZE = 1000;
export const DEFAULT_MAX_BATCHES = 200;

export interface DeleteInBatchesResult {
  deleted: number;
  /** Stopped at `maxBatches` with rows left (the next run continues). */
  truncated: boolean;
}

export async function deleteInBatches(
  db: Pick<PrismaClient, '$executeRaw'>,
  options: {
    table: string;
    /** The condition of an expired row, for the alias given (the SELECT and the DELETE use different aliases). */
    expired: (alias: string) => Prisma.Sql;
    batchSize?: number;
    maxBatches?: number;
    /** For the log lines. */
    label: string;
  }
): Promise<DeleteInBatchesResult> {
  if (!/^[a-z_]+$/.test(options.table))
    throw new Error('deleteInBatches: invalid table name');
  const table = Prisma.raw(options.table);
  const batch = Math.max(
    1,
    Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE)
  );
  const max = Math.max(
    1,
    Math.floor(options.maxBatches ?? DEFAULT_MAX_BATCHES)
  );
  let deleted = 0;
  for (let i = 0; i < max; i++) {
    const count = await db.$executeRaw`
      WITH doomed AS MATERIALIZED (
        SELECT s.id FROM ${table} s
        WHERE ${options.expired('s')}
        ORDER BY s."createdAt", s.id
        LIMIT ${batch}
        FOR UPDATE SKIP LOCKED)
      DELETE FROM ${table} d
      USING doomed
      WHERE d.id = doomed.id AND ${options.expired('d')}`;
    deleted += count;
    // A short batch means the SELECT found everything
    if (count < batch) {
      logger.info(`${options.label} finished`, { metadata: { deleted } });
      return { deleted, truncated: false };
    }
  }
  logger.warn(`${options.label} stopped at the batch limit`, {
    metadata: { deleted, maxBatches: max },
  });
  return { deleted, truncated: true };
}
