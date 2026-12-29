/**
 * Mirrors OSV advisories of one ecosystem into the local tables (ADR-0023).
 *
 * Reconciliation, not a watermark: every run reads the whole index (`modified_id.csv`) and compares it with what is
 * stored. A record is fetched when it is not stored yet or the index says it is newer. Nothing can be skipped for good:
 * - a record that shows up late with an old `modified` (an upstream import delay) is still "not stored";
 * - a record that failed to download or to store is still "not stored" or "older" on the next run;
 * - a future-dated or reordered index line cannot move any cursor.
 *
 * A run is `succeeded` only when nothing it should have stored is left (records rejected as invalid data are counted
 * and logged but do not hold the mirror back). Only succeeded runs count for `dataSyncedAt`, and the time used is the
 * start of the run (when the index was read), so the mirror never looks fresher than its data.
 *
 * Several ecosystems (ADR-0032): `ecosystem` is a registry key (`npm`, `pypi`, `crates.io`). The OSV bucket is the registry's OSV
 * name, and everything a run compares or replaces is scoped by the key through `osv_advisory_ecosystems`: the stored
 * count, the pending list, the stale-copy check, and the ranges and versions it replaces. An advisory shared by two
 * ecosystems is one `osv_advisories` row with one mapping row per ecosystem.
 */
import type { Prisma, PrismaClient } from '@/lib/generated/prisma/client';
import { errorCode } from '@/app/lib/monitoring/error-code';
import {
  normalizeOsvRecord,
  storableText,
  addRecordCounts,
  zeroRecordCounts,
  type NormalizedAdvisory,
  type RecordCounts,
} from './osv-record';
import { advisorySeverity } from './cvss';
import {
  PermanentFetchError,
  type ModifiedEntry,
  type OsvSource,
} from './osv-source';
import { ecosystemByKey, type EcosystemDescriptor } from './ecosystems';

export type SyncStatus =
  'running' | 'succeeded' | 'partial' | 'failed' | 'skipped';

/** The per-record counters summed over the run (what each is: `RECORD_COUNT_KEYS` in osv-record.ts). */
export interface SyncResult extends RecordCounts {
  runId: string;
  status: SyncStatus;
  /** Records in the index. */
  listed: number;
  /** Records that needed fetching (not stored, or newer in the index). */
  pending: number;
  stored: number;
  /** Records rejected as invalid data (logged; fetched again next run). */
  invalid: number;
  /** Records that could not be fetched or stored this time (transient; fetched again next run). */
  retry: number;
  /** Pending records left for later runs (beyond maxRecords, or `retry`). */
  remaining: number;
  /** True when the run stopped taking records because it reached its time budget (the rest is in `remaining`). */
  budgetReached: boolean;
}

export interface SyncOptions {
  db: PrismaClient;
  source: OsvSource;
  ecosystem: string;
  /** Records fetched per run; the rest is left for the next run (default 25 000). */
  maxRecords?: number;
  /** Parallel downloads and transactions; kept well under the connection pool (default 4). */
  concurrency?: number;
  now?: () => Date;
  onSkip?: (id: string, reason: string) => void;
  /** Attempts per record within a run for transient failures (default 3). */
  attempts?: number;
  /** A run still marked running after this long is considered dead (default 1 hour). */
  staleRunMs?: number;
  /**
   * Time a run spends on records before it stops taking new ones (default 20 minutes, ADR-0032 section 5). A run that
   * reaches it ends `partial` and the next run goes on from the pending list.
   */
  budgetMs?: number;
}

/** ADR-0032 section 5: one run stores at most this many records (the rest stays pending). */
export const OSV_SYNC_MAX_RECORDS = 25_000;

/**
 * The status of a finished run: `partial` while records are left (pending or to retry), or when so many records were
 * invalid that the format probably changed (nothing new was really stored, so the run must not count as caught up; the
 * same 1% bound as for the index).
 */
export function runStatus(counts: {
  pending: number;
  handled: number;
  invalid: number;
  retry: number;
}): { status: 'succeeded' | 'partial'; remaining: number } {
  const remaining = counts.pending - counts.handled + counts.retry;
  const formatSuspect =
    counts.invalid > 10 && counts.invalid / Math.max(1, counts.handled) > 0.01;
  return {
    status: remaining === 0 && !formatSuspect ? 'succeeded' : 'partial',
    remaining,
  };
}

/** First key of `pg_advisory_xact_lock(int, int)` for one advisory id's store ('osva'). */
export const OSV_ADVISORY_LOCK_NAMESPACE = 0x6f737661;

/** ADR-0032 section 5: one run spends at most this long on records. */
export const OSV_SYNC_BUDGET_MS = 20 * 60 * 1000;

const MAX_DETAILS = 4096;

/** The start of the latest run that caught up: the `dataSyncedAt` of a verdict. Null until the first such run. */
export async function latestSuccessfulSync(
  db: Pick<PrismaClient, 'osvSyncRun'>,
  ecosystem: string
): Promise<{ id: string; dataSyncedAt: Date } | null> {
  const run = await db.osvSyncRun.findFirst({
    where: { ecosystem, status: 'succeeded', finishedAt: { not: null } },
    orderBy: { startedAt: 'desc' },
    select: { id: true, startedAt: true },
  });
  return run ? { id: run.id, dataSyncedAt: run.startedAt } : null;
}

/**
 * The one definition of `dataSyncedAt` for every ecosystem at once (the admin screen's route and the metrics): the
 * start of the latest run that is `succeeded` and finished. Same rule as `latestSuccessfulSync`.
 */
export async function latestSuccessByEcosystem(
  db: Pick<PrismaClient, 'osvSyncRun'>
): Promise<Map<string, Date>> {
  const rows = await db.osvSyncRun.groupBy({
    by: ['ecosystem'],
    where: { status: 'succeeded', finishedAt: { not: null } },
    _max: { startedAt: true },
  });
  const out = new Map<string, Date>();
  for (const row of rows)
    if (row._max.startedAt) out.set(row.ecosystem, row._max.startedAt);
  return out;
}

/**
 * JSON for jsonb: no NUL characters and no lone surrogates (PostgreSQL rejects both; see `storableText`) and `details`
 * cut on a code point boundary. Strings and keys are cleaned as values, not in the JSON text: there `\u0000` can also be
 * the end of `\\u0000`, an escaped backslash followed by the text "u0000" (records about null-byte bugs quote it), and
 * cutting it out leaves JSON that does not parse.
 */
function storableRaw(raw: Record<string, unknown>): Prisma.InputJsonValue {
  const details =
    typeof raw['details'] === 'string'
      ? Array.from(raw['details'] as string)
          .slice(0, MAX_DETAILS)
          .join('')
      : undefined;
  const json = JSON.stringify(
    details === undefined ? raw : { ...raw, details },
    (_key, value: unknown) => {
      if (typeof value === 'string') return storableText(value);
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.keys(value).some(k => storableText(k) !== k)
      ) {
        return Object.fromEntries(
          Object.entries(value).map(([k, v]) => [storableText(k), v])
        );
      }
      return value;
    }
  );
  return JSON.parse(json) as Prisma.InputJsonValue;
}

async function store(
  db: PrismaClient,
  ecosystem: string,
  value: NormalizedAdvisory,
  rawStored: Prisma.InputJsonValue,
  syncedAt: Date
) {
  const { advisory, ranges, versions } = value;
  // ADR-0023 section 5: computed from the stored record (the only writer, through a strict schema)
  const severity = advisorySeverity(rawStored);
  await db.$transaction(async tx => {
    // One store of an id at a time, whichever ecosystem's run it is: the read of the shared advisory row below and its
    // upsert are then not interleaved with another ecosystem's, so an older copy never overwrites a newer one
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${OSV_ADVISORY_LOCK_NAMESPACE}::int, hashtext(${advisory.id}))`;
    // A concurrent or older copy of this ecosystem's sync never overwrites a newer one (judged by the mapping row:
    // ADR-0032 section 2 (b))
    const mapped = await tx.osvAdvisoryEcosystem.findUnique({
      where: { ecosystem_advisoryId: { ecosystem, advisoryId: advisory.id } },
      select: { modified: true },
    });
    if (mapped && mapped.modified.getTime() > advisory.modified.getTime())
      return;
    const existing = await tx.osvAdvisory.findUnique({
      where: { id: advisory.id },
      select: { modified: true },
    });
    // The advisory row is shared by the ecosystems that list the id: an older copy (another ecosystem stored a newer
    // one) leaves it as it is; this ecosystem's ranges, versions and mapping row are still written below
    if (
      !existing ||
      existing.modified.getTime() <= advisory.modified.getTime()
    ) {
      // Updated in place: findings reference the advisory (Restrict) and must survive every sync
      await tx.osvAdvisory.upsert({
        where: { id: advisory.id },
        create: { ...advisory, ...severity, raw: rawStored, syncedAt },
        update: { ...advisory, ...severity, raw: rawStored, syncedAt },
      });
    }
    // Only this ecosystem's rows are replaced: a shared id's other ecosystem keeps its own
    await tx.osvAffectedRange.deleteMany({
      where: { advisoryId: advisory.id, ecosystem },
    });
    await tx.osvAffectedVersion.deleteMany({
      where: { advisoryId: advisory.id, ecosystem },
    });
    if (ranges.length > 0) {
      await tx.osvAffectedRange.createMany({
        data: ranges.map(r => ({ ...r, advisoryId: advisory.id })),
      });
    }
    if (versions.length > 0) {
      await tx.osvAffectedVersion.createMany({
        data: versions.map(v => ({ ...v, advisoryId: advisory.id })),
        skipDuplicates: true,
      });
    }
    // In the same transaction as the replacement: the mapping row says which copy this ecosystem holds
    await tx.osvAdvisoryEcosystem.upsert({
      where: { ecosystem_advisoryId: { ecosystem, advisoryId: advisory.id } },
      create: {
        ecosystem,
        advisoryId: advisory.id,
        modified: advisory.modified,
      },
      update: { modified: advisory.modified },
    });
  });
}

type Outcome = 'stored' | 'invalid' | 'retry';
type Counts = RecordCounts;

/**
 * Runs `take` over the batch with `concurrency` workers. A record already taken is finished; no new one is taken once
 * `now()` reaches `deadline` (the rest stays pending for the next run).
 */
async function processBatch(
  batch: ModifiedEntry[],
  options: {
    concurrency: number;
    deadline: number;
    now: () => Date;
    take: (entry: ModifiedEntry) => Promise<Outcome>;
  }
): Promise<{
  stored: number;
  invalid: number;
  retry: number;
  handled: number;
  budgetReached: boolean;
}> {
  const outcomes: Outcome[] = [];
  let next = 0;
  let budgetReached = false;
  await Promise.all(
    Array.from(
      { length: Math.min(options.concurrency, batch.length) },
      async () => {
        for (let i = next++; i < batch.length; i = next++) {
          if (options.now().getTime() >= options.deadline) {
            budgetReached = true;
            return;
          }
          outcomes.push(await options.take(batch[i]!));
        }
      }
    )
  );
  const count = (o: Outcome) => outcomes.filter(x => x === o).length;
  return {
    stored: count('stored'),
    invalid: count('invalid'),
    retry: count('retry'),
    handled: outcomes.length,
    budgetReached,
  };
}

const MISSING_FOR_GOOD_MS = 24 * 60 * 60 * 1000;

// Prisma codes for values the column or the schema cannot take, and the PostgreSQL SQLSTATEs for bad text and values.
// "JSON Error" is Prisma failing to encode a value (e.g. a lone surrogate in text[]): no code, and it repeats every run
const DETERMINISTIC_PRISMA = new Set([
  'P2000',
  'P2005',
  'P2006',
  'P2007',
  'P2009',
  'P2011',
  'P2012',
  'P2019',
  'P2020',
  'P2023',
]);
const DETERMINISTIC_SQLSTATE =
  /\b(22001|22003|22007|22008|22021|22P02|22P05|23502|23514)\b|invalid byte sequence|value too long|JSON Error/i;

export function isDeterministicDbError(error: unknown): boolean {
  const code = errorCode(error);
  if (code !== undefined && DETERMINISTIC_PRISMA.has(code)) return true;
  const text = `${(error as { message?: unknown })?.message ?? ''} ${JSON.stringify((error as { meta?: unknown })?.meta ?? '')}`;
  return DETERMINISTIC_SQLSTATE.test(text);
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function handle(
  entry: ModifiedEntry,
  options: SyncOptions,
  descriptor: EcosystemDescriptor,
  syncedAt: Date,
  counts: Counts
): Promise<Outcome> {
  const attempts = Math.max(1, options.attempts ?? 3);
  let raw: unknown = undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      raw = await options.source.fetchRecord(
        descriptor.osvName,
        entry.id,
        entry.modified
      );
      break;
    } catch (error) {
      if (error instanceof PermanentFetchError) {
        options.onSkip?.(entry.id, error.message);
        return 'invalid';
      }
      if (attempt === attempts) return 'retry';
      await pause(200 * 2 ** (attempt - 1));
    }
  }
  // Listed in the index but not (yet) downloadable: not stored, so the next run asks again
  if (raw === null) {
    // Briefly absent right after publication is normal; listed but missing for a day will not fix itself
    if (syncedAt.getTime() - entry.modified.getTime() > MISSING_FOR_GOOD_MS) {
      options.onSkip?.(
        entry.id,
        'listed in the index but missing for over a day'
      );
      return 'invalid';
    }
    return 'retry';
  }

  const normalized = normalizeOsvRecord(raw, descriptor);
  // Explicit `=== false`: the narrowing on `!ok` needs strictNullChecks, which this project does not enable yet
  if (normalized.ok === false) {
    options.onSkip?.(entry.id, normalized.reason);
    return 'invalid';
  }
  if (normalized.value.advisory.id !== entry.id) {
    options.onSkip?.(entry.id, 'record id does not match the index');
    return 'invalid';
  }
  // Depends on the record alone: a record that cannot be turned into JSON for jsonb never will be (not a retry)
  let rawStored: Prisma.InputJsonValue;
  try {
    rawStored = storableRaw(normalized.record as Record<string, unknown>);
  } catch {
    options.onSkip?.(entry.id, 'cannot be stored as JSON');
    return 'invalid';
  }
  try {
    await store(
      options.db,
      descriptor.key,
      normalized.value,
      rawStored,
      syncedAt
    );
    addRecordCounts(counts, normalized.value);
    return 'stored';
  } catch (error) {
    // The database refusing these values will refuse them every time: invalid data, not a reason to hold the mirror
    if (isDeterministicDbError(error)) {
      options.onSkip?.(entry.id, 'refused by the database');
      return 'invalid';
    }
    // Anything else (connection lost, pool timeout, lock timeout...) is transient: the record stays pending
    return 'retry';
  }
}

/** Index entries this ecosystem has not stored yet, or newer than the copy it stored; oldest first. */
async function pendingEntries(
  db: PrismaClient,
  ecosystem: string,
  index: ModifiedEntry[]
): Promise<ModifiedEntry[]> {
  const stored = new Map<string, number>();
  const rows = await db.osvAdvisoryEcosystem.findMany({
    where: { ecosystem },
    select: { advisoryId: true, modified: true },
  });
  for (const row of rows) stored.set(row.advisoryId, row.modified.getTime());
  // `modified` in the index has nanoseconds; stored times have milliseconds
  return index.filter(e => {
    const have = stored.get(e.id);
    return have === undefined || Math.floor(e.modified.getTime()) > have;
  });
}

/**
 * Fills `osv_advisory_ecosystems` from the advisories stored before it existed, all of them npm (ADR-0032 section 2).
 * Only while the table is empty, as one statement with the emptiness in its condition, under a table lock that runs of
 * other ecosystems also take: a PyPI row committed between a separate check and the insert would otherwise be entered
 * as npm. To be removed two releases after the table is filled everywhere. Returns the rows inserted.
 */
export async function backfillAdvisoryEcosystems(
  db: PrismaClient
): Promise<number> {
  // Once the table has a row it never becomes empty again (advisories are not deleted in production, and a resync
  // keeps the rows), so a run after the first one does not take the lock. With no advisory there is nothing written
  // before the table to fill: every advisory from now on is stored with its mapping row
  const [mapped, advisory] = await Promise.all([
    db.osvAdvisoryEcosystem.findFirst({ select: { ecosystem: true } }),
    db.osvAdvisory.findFirst({ select: { id: true } }),
  ]);
  if (mapped !== null || advisory === null) return 0;
  return fillAdvisoryEcosystemsIfEmpty(db);
}

/**
 * The backfill itself: under the table lock, one statement that inserts only while the table is empty (exported for the
 * test of that condition; the sync calls `backfillAdvisoryEcosystems`).
 */
export async function fillAdvisoryEcosystemsIfEmpty(
  db: PrismaClient
): Promise<number> {
  return db.$transaction(
    async tx => {
      // The API client's statement_timeout (15 s) is near the measured 7 s for 235 thousand rows: more room here only
      await tx.$executeRaw`SET LOCAL statement_timeout = '120s'`;
      await tx.$executeRaw`LOCK TABLE osv_advisory_ecosystems IN SHARE ROW EXCLUSIVE MODE`;
      return tx.$executeRaw`
        INSERT INTO osv_advisory_ecosystems (ecosystem, "advisoryId", modified)
        SELECT 'npm', a.id, a.modified FROM osv_advisories a
        WHERE NOT EXISTS (SELECT 1 FROM osv_advisory_ecosystems)
        ON CONFLICT DO NOTHING`;
    },
    { timeout: 150_000, maxWait: 30_000 }
  );
}

export async function runOsvSync(options: SyncOptions): Promise<SyncResult> {
  const { db, source } = options;
  // An unknown ecosystem is refused before a run is recorded (never folded into npm; ADR-0032 section 1)
  const descriptor = ecosystemByKey(options.ecosystem);
  if (!descriptor)
    throw new Error(`unsupported ecosystem: ${options.ecosystem}`);
  const ecosystem = descriptor.key;
  const now = options.now ?? (() => new Date());
  const budgetMs = options.budgetMs ?? OSV_SYNC_BUDGET_MS;
  const maxRecords = options.maxRecords ?? OSV_SYNC_MAX_RECORDS;
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const startedAt = now();

  // A run killed mid-way stays "running": mark old ones failed, and do nothing while a live run is in progress
  await db.osvSyncRun.updateMany({
    where: {
      ecosystem,
      status: 'running',
      startedAt: {
        lt: new Date(startedAt.getTime() - (options.staleRunMs ?? 3_600_000)),
      },
    },
    data: {
      status: 'failed',
      finishedAt: startedAt,
      error: 'abandoned (worker stopped)',
    },
  });
  const live = await db.osvSyncRun.findFirst({
    where: { ecosystem, status: 'running' },
    select: { id: true },
  });
  const run = await db.osvSyncRun.create({
    data: { ecosystem, status: live ? 'skipped' : 'running', startedAt },
  });
  if (live) {
    await db.osvSyncRun.update({
      where: { id: run.id },
      data: { finishedAt: now(), error: `run ${live.id} in progress` },
    });
    return {
      runId: run.id,
      status: 'skipped',
      listed: 0,
      pending: 0,
      stored: 0,
      invalid: 0,
      retry: 0,
      remaining: 0,
      ...zeroRecordCounts(),
      budgetReached: false,
    };
  }

  try {
    await backfillAdvisoryEcosystems(db);
    const index = await source.listIndex(descriptor.osvName);
    // This ecosystem's stored count: another ecosystem's records must not make a small index look shrunken
    const storedCount = await db.osvAdvisoryEcosystem.count({
      where: { ecosystem },
    });
    // A truncated or replaced index would make new records look absent and the run look complete
    if (storedCount > 1000 && index.length < storedCount * 0.9) {
      throw new Error(
        `index has ${index.length} records, ${storedCount} are stored: refusing a shrunken index`
      );
    }

    const pending = await pendingEntries(db, ecosystem, index);
    const batch = pending.slice(0, maxRecords);
    const counts: Counts = zeroRecordCounts();
    const { stored, invalid, retry, handled, budgetReached } =
      await processBatch(batch, {
        concurrency,
        deadline: startedAt.getTime() + budgetMs,
        now,
        take: entry => handle(entry, options, descriptor, startedAt, counts),
      });
    const { status, remaining } = runStatus({
      pending: pending.length,
      handled,
      invalid,
      retry,
    });

    await db.osvSyncRun.update({
      where: { id: run.id },
      data: {
        status,
        finishedAt: now(),
        advisoryCount: stored,
        skippedCount: invalid,
        error:
          retry > 0
            ? `${retry} record(s) will be fetched again next run`
            : null,
      },
    });
    return {
      runId: run.id,
      status,
      listed: index.length,
      pending: pending.length,
      stored,
      invalid,
      retry,
      remaining,
      ...counts,
      budgetReached,
    };
  } catch (error) {
    await db.osvSyncRun.update({
      where: { id: run.id },
      data: {
        status: 'failed',
        finishedAt: now(),
        error: String((error as Error).message ?? error).slice(0, 1000),
      },
    });
    throw error;
  }
}
