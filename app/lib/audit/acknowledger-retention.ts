/**
 * Retention of the link between a confirmation and the person who made it (ADR-0023 section 5, "History").
 *
 * A response to a finding or to a vendor incident keeps its row and its `acknowledgedAt`; after the security period of
 * the audit log (AUDIT_LOG_SECURITY_RETENTION_DAYS, default 365, counted from `acknowledgedAt`) only `acknowledgedById`
 * is set to NULL. No other column changes, so the history still says that the response happened and when. Runs once a
 * day from `app/workers/acknowledger-retention-worker.ts`, under the switch of the audit log retention.
 *
 * The tables go in this order: project_findings, project_finding_periods, team_incident_notices. One batch is one
 * statement: a bounded SELECT of ids (`FOR UPDATE SKIP LOCKED`, so a row another transaction holds is left for the next
 * run) in a MATERIALIZED CTE, and an UPDATE of exactly those ids that repeats the condition (a row that was confirmed
 * again or already unlinked between the two is not touched). The repeated condition is a CASE so that no index fits it: with
 * old statistics the planner took the index of `acknowledgedById` and read every confirmed row for each batch. `due` is read first through `ARRAY(SELECT ...)`, so the
 * planner cannot run the subquery again inside the UPDATE and take more than `LIMIT` rows. One table failing does not
 * stop the others: the first failure is thrown after the last table.
 *
 * Nothing is written to the audit log and nothing about a user or a finding is logged: the log has the table, the count
 * and whether the run stopped at its limit.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { errorCode, errorName } from '@/app/lib/monitoring/error-code';
import { logger } from '@/app/lib/monitoring/logger';
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_BATCHES,
} from '@/app/lib/db/delete-in-batches';
import { resolveRetentionDays } from './retention';

const DAY_MS = 24 * 60 * 60 * 1000;

const ACKNOWLEDGER_TABLES = [
  'project_findings',
  'project_finding_periods',
  'team_incident_notices',
] as const;
type AcknowledgerTable = (typeof ACKNOWLEDGER_TABLES)[number];

export interface AcknowledgerRetentionResult {
  tables: Record<AcknowledgerTable, { updated: number; truncated: boolean }>;
}

type Db = Pick<PrismaClient, '$executeRaw'>;

/** `cutoff` is a UTC ISO string: the columns are `timestamp(3)` without a zone, written in UTC. */
const unlinkers: Record<
  AcknowledgerTable,
  (db: Db, cutoff: string, batch: number) => Promise<number>
> = {
  project_findings: (db, cutoff, batch) => db.$executeRaw`
    WITH due AS MATERIALIZED (
      SELECT s.id FROM project_findings s
      WHERE s."acknowledgedById" IS NOT NULL AND s."acknowledgedAt" < ${cutoff}::timestamp
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED)
    UPDATE project_findings d SET "acknowledgedById" = NULL
    WHERE d.id = ANY(ARRAY(SELECT id FROM due))
      AND CASE WHEN d."acknowledgedById" IS NOT NULL THEN d."acknowledgedAt" < ${cutoff}::timestamp ELSE false END`,
  project_finding_periods: (db, cutoff, batch) => db.$executeRaw`
    WITH due AS MATERIALIZED (
      SELECT s.id FROM project_finding_periods s
      WHERE s."acknowledgedById" IS NOT NULL AND s."acknowledgedAt" < ${cutoff}::timestamp
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED)
    UPDATE project_finding_periods d SET "acknowledgedById" = NULL
    WHERE d.id = ANY(ARRAY(SELECT id FROM due))
      AND CASE WHEN d."acknowledgedById" IS NOT NULL THEN d."acknowledgedAt" < ${cutoff}::timestamp ELSE false END`,
  team_incident_notices: (db, cutoff, batch) => db.$executeRaw`
    WITH due AS MATERIALIZED (
      SELECT s.id FROM team_incident_notices s
      WHERE s."acknowledgedById" IS NOT NULL AND s."acknowledgedAt" < ${cutoff}::timestamp
      LIMIT ${batch}
      FOR UPDATE SKIP LOCKED)
    UPDATE team_incident_notices d SET "acknowledgedById" = NULL
    WHERE d.id = ANY(ARRAY(SELECT id FROM due))
      AND CASE WHEN d."acknowledgedById" IS NOT NULL THEN d."acknowledgedAt" < ${cutoff}::timestamp ELSE false END`,
};

/**
 * Sets `acknowledgedById` to NULL where `acknowledgedAt` is older than the security period. Throws the first failure
 * after every table was tried.
 */
export async function unlinkOldAcknowledgers(
  db: Db,
  options: {
    now: Date;
    securityDays?: number;
    batchSize?: number;
    maxBatches?: number;
  }
): Promise<AcknowledgerRetentionResult> {
  const { securityDays } = resolveRetentionDays(
    options.securityDays !== undefined
      ? { securityDays: options.securityDays }
      : {}
  );
  const cutoff = new Date(
    options.now.getTime() - securityDays * DAY_MS
  ).toISOString();
  const batch = Math.max(
    1,
    Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE)
  );
  const max = Math.max(
    1,
    Math.floor(options.maxBatches ?? DEFAULT_MAX_BATCHES)
  );
  const tables = {} as AcknowledgerRetentionResult['tables'];
  let firstFailure: { error: unknown } | undefined;
  for (const table of ACKNOWLEDGER_TABLES) {
    let updated = 0;
    let truncated = false;
    try {
      for (let i = 0; i < max; i++) {
        const count = await unlinkers[table](db, cutoff, batch);
        updated += count;
        if (count < batch) break;
        if (i === max - 1) truncated = true;
      }
      logger.info('Acknowledger link retention', {
        metadata: { table, updated, truncated },
      });
    } catch (error) {
      firstFailure ??= { error };
      logger.error('Acknowledger link retention failed', {
        metadata: {
          table,
          updated,
          code: errorCode(error),
          kind: errorName(error),
        },
      });
    }
    tables[table] = { updated, truncated };
  }
  if (firstFailure) throw firstFailure.error;
  return { tables };
}
