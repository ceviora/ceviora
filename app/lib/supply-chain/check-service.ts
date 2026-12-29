/**
 * Server side of `POST /api/ci/check` (ADR-0023): store the submission, load the advisories that could apply, and
 * build the verdict with the pure matcher.
 *
 * Only the rows for the submitted package names are read (one `unnest` join each, no large OR lists), and the advisory
 * `raw` document is never selected (DB-3, DB-11).
 */
import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import {
  CONTRACT_VERSION,
  type CheckRequest,
  type CheckResponse,
} from './contract';
import {
  buildVerdict,
  isEvaluable,
  matchWithinLimits,
  normalizeComponents,
  uniqueComponents,
  type AdvisoryRecord,
  type Component,
  type Finding,
} from './match';
import {
  reopenFindings,
  R1_READ_TIMEOUT_MS,
  RESOLVE_VANISHED_BATCH,
  resolveVanishedFindings,
  withProjectLock,
} from './findings';
import { latestSuccessfulSync } from './osv-sync';
import { withOrigins } from './origins';
import { storedRank } from './cvss';
import {
  ecosystemByKey,
  LOCKFILE_ECOSYSTEM,
  lockfileEcosystem,
  type EcosystemKey,
} from './ecosystems';
import { isDbTimeoutError } from '@/lib/db-errors';
import { intEnv } from '@/lib/config/int-env';
import { PG_INT_MAX } from '@/lib/prisma-client';
import { logger } from '@/app/lib/monitoring/logger';
import {
  recordAnchorLost,
  recordMatchLimited,
  recordPathsDropped,
  recordSuspicious,
} from './metrics';
import { errorCode } from '@/app/lib/monitoring/error-code';
import {
  enqueueFindingNotify,
  enqueueSuspiciousNotification,
} from './notify-queue';
import {
  displayRef,
  nextAnchor,
  recordSuspiciousSubmission,
  resolveAnchor,
} from './suspicious';

export const DEFAULT_STALE_AFTER_MS = 2 * 60 * 60 * 1000;
/** Refs (branches, tags) one project may have heads for; a new ref beyond this is refused (SEC-2). */
export const MAX_REFS_PER_PROJECT = 200;
/** Storing a 20,000-component set takes a few seconds; Prisma's default of 5 s is too close. */
const STORE_TIMEOUT_MS = 30_000;
/** How long the store transaction may wait for a pooled connection: the pool's own connection timeout (Prisma's default is 2 s). */
const STORE_MAX_WAIT_MS = 10_000;
/** lock_timeout of the findings transaction (the project lock). Narrower than the API client's 10 s. */
export const FINDINGS_LOCK_TIMEOUT_MS = 2_000;

/**
 * The longest one statement of a check may run (PTL-4). `SET LOCAL`, so it ends with the transaction and never leaks
 * to the next user of the pooled connection. A check that hits it is answered 503, which the CLI reports as "could not
 * be checked" (exit code 2), never as a pass.
 */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;

/**
 * `CI_CHECK_STATEMENT_TIMEOUT_MS` (1 ms or more, default 10 s; 0 is not accepted, because the check would then run
 * with 1 ms), never above the API client's own statement_timeout (`apiLimitMs`): the check's transactions narrow the
 * API client's limits, they do not widen them.
 */
export function ciCheckStatementTimeoutMs(
  apiLimitMs: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  return Math.min(
    intEnv(
      {
        name: 'CI_CHECK_STATEMENT_TIMEOUT_MS',
        min: 1,
        max: PG_INT_MAX,
        fallback: DEFAULT_STATEMENT_TIMEOUT_MS,
      },
      env
    ),
    apiLimitMs
  );
}

/**
 * The limits a check runs with, from what the API client really runs with (`apiStatementMs`, `apiLockMs`; 0 = the app
 * sets none, so no ceiling): the statement timeout is the check's own value (default 10 s) narrowed to the API client's,
 * and the findings lock limit is the API client's lock_timeout (none for 0, then FINDINGS_LOCK_TIMEOUT_MS applies).
 */
export function ciCheckApiLimits(
  apiStatementMs: number,
  apiLockMs: number,
  env: NodeJS.ProcessEnv = process.env
): { statementTimeoutMs: number; lockTimeoutLimitMs: number | undefined } {
  return {
    statementTimeoutMs: ciCheckStatementTimeoutMs(
      apiStatementMs || Infinity,
      env
    ),
    lockTimeoutLimitMs: apiLockMs || undefined,
  };
}

/** A statement of the check hit the statement timeout or the lock timeout (PostgreSQL 57014 / 55P03). */
export class DbTimeoutError extends Error {}

/**
 * Only for the GitHub App's submitter: the submission was stored but its findings were not recorded (the project lock
 * timed out, or the write failed). A CI token's check still answers with the verdict (the next check or re-match makes
 * up for it); the App has no next answer to wait for, so its sync must see the failure and try again.
 */
export class FindingsNotRecordedError extends Error {}

/**
 * Only for the GitHub App's submitter: the project is deleted, or belongs to another team than the installation, so
 * nothing is written (checked in the store transaction, before the first write).
 */
export class GithubAppSubmissionRefused extends Error {}

/** The project already has MAX_REFS_PER_PROJECT refs and this submission names a new one. */
export class RefLimitError extends Error {}

/**
 * The ref's head is a lockfile of another ecosystem (ADR-0032 section 4, one project one ecosystem): taking this one as
 * the head would resolve every open finding of the other ecosystem on the ref (R1) and report the drop as suspicious,
 * then reopen and notify them again on the next submission of the first lockfile. Refused before anything moves.
 */
export class EcosystemMismatchError extends Error {}

/**
 * The key of one ref's head lock: the first 64 bits of SHA-256('scrf:<project>:<ref>'), in the one-key (bigint) space of
 * advisory locks. That space is shared with fixed keys (the vendor-incident run) and with other hashed keys
 * (finding-delivery, the news feed registry, the suspicious-drop lock); a ref is chosen by the submitter, so a
 * non-cryptographic hash (hashtext / hashtextextended) could be steered onto one of them on purpose (SEC-10, SEC-12 of
 * ADR-0032 PR-3). A SHA-256 key meets another only by chance. The two-key (int, int) locks are a separate space.
 * The app and the worker (the GitHub App's submissions) must run the same key: deploy and roll back both together, or
 * their submissions of one ref are not serialized for that window (TPA-1).
 */
export function refLockKey(projectId: string, ref: string): bigint {
  return createHash('sha256')
    .update(`scrf:${projectId}:${ref}`)
    .digest()
    .readBigInt64BE(0);
}

/** Takes the transaction-level lock of one ref's head (refLockKey). */
export async function lockRef(
  tx: Prisma.TransactionClient,
  projectId: string,
  ref: string
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${refLockKey(projectId, ref)}::bigint)`;
}

/**
 * After the head's upsert: when it moved nothing, the head is newer (a submission with a later time, kept as it is).
 * Its ecosystem is checked again, fail-closed, in case a writer that does not take the ref's lock moved it; one of
 * another ecosystem throws EcosystemMismatchError and rolls the submission back.
 */
async function confirmHeadEcosystem(
  tx: Prisma.TransactionClient,
  projectId: string,
  request: CheckRequest,
  moved: number
): Promise<void> {
  if (moved > 0) return;
  const head = await tx.projectRefHead.findUnique({
    where: { projectId_ref: { projectId, ref: request.ref } },
    select: { snapshot: { select: { lockfileKind: true } } },
  });
  if (head) assertSameEcosystem(head.snapshot.lockfileKind, request);
}

/** Throws EcosystemMismatchError when the head's lockfile kind is of another ecosystem (an unknown kind is, fail-closed). */
function assertSameEcosystem(
  headKind: string,
  request: Pick<CheckRequest, 'lockfileKind'>
): void {
  if (lockfileEcosystem(headKind) !== LOCKFILE_ECOSYSTEM[request.lockfileKind])
    throw new EcosystemMismatchError();
}

interface CheckContextBase {
  projectId: string;
  now: Date;
  staleAfterMs?: number;
  /** Per-statement limit inside the check's transactions; DEFAULT_STATEMENT_TIMEOUT_MS when absent. */
  statementTimeoutMs?: number;
  /** The API client's lock_timeout: the findings transaction waits for its lock no longer than this (never widened). */
  lockTimeoutLimitMs?: number;
}

/** A submission with a CI token (`POST /api/ci/check`). */
export interface TokenCheckContext extends CheckContextBase {
  tokenId: string;
  ipAddress?: string | null;
  githubApp?: undefined;
}

/**
 * A submission read by the GitHub App's sync worker (ADR-0026 section 6): no token, and no suspicious-submission
 * detection (that guards against a stolen token). The ids are GitHub's numeric ids, as strings.
 */
export interface GithubAppCheckContext extends CheckContextBase {
  githubApp: { installationId: string; repositoryId: string };
  tokenId?: undefined;
  ipAddress?: undefined;
}

/** Who submitted: a CI token or the GitHub App. */
export type CheckContext = TokenCheckContext | GithubAppCheckContext;

export const isGithubAppContext = (
  context: CheckContext
): context is GithubAppCheckContext => context.githubApp !== undefined;

/** `dependency_snapshots.submitterSubject` of a GitHub App submission; null for a token. */
export function submitterSubjectOf(context: CheckContext): string | null {
  return context.githubApp
    ? `github-app:${context.githubApp.installationId}:${context.githubApp.repositoryId}`
    : null;
}

/** lock_timeout of the findings transaction: FINDINGS_LOCK_TIMEOUT_MS, or the API client's when that is shorter. */
export const findingsLockTimeoutMs = (context: CheckContext): number =>
  Math.min(
    FINDINGS_LOCK_TIMEOUT_MS,
    context.lockTimeoutLimitMs ?? FINDINGS_LOCK_TIMEOUT_MS
  );

/**
 * First statement of a transaction of the check: `SET LOCAL statement_timeout` (and `lock_timeout` when given), as
 * set_config(..., is_local = true).
 */
export async function limitStatements(
  tx: Prisma.TransactionClient,
  context: CheckContext,
  lockTimeoutMs?: number
): Promise<void> {
  const ms = Math.max(
    1,
    Math.trunc(context.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS)
  );
  // One round trip for both settings
  if (lockTimeoutMs === undefined)
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(ms)}, true)`;
  else
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(ms)}, true),
      set_config('lock_timeout', ${String(Math.max(1, Math.trunc(lockTimeoutMs)))}, true)`;
}

const codePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The identity of a dependency set: the same components (and flags) always give the same digest. */
export function componentsDigest(components: readonly Component[]): string {
  const rows = components
    .map(
      c =>
        [
          c.ecosystem.toLowerCase(),
          c.name,
          c.version,
          c.direct ? 1 : 0,
          c.dev ? 1 : 0,
          // Only when recorded: what an older CLI sends keeps its digest (ADR-0033 section 2)
          ...(c.originState ? [c.originState, ...(c.origins ?? [])] : []),
        ] as const
    )
    .sort(
      (a, b) =>
        codePoint(a[0], b[0]) || codePoint(a[1], b[1]) || codePoint(a[2], b[2])
    );
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/**
 * The rows of a new set, in one statement: the columns arrive as arrays and are unnested (`createMany` sends 6
 * parameters per row, and 20,000 rows took about 0.7 s). The origins of a row are one text: no package name has a comma. The set is new, so every row must go in: a repeated
 * component (the callers pass `uniqueComponents`) would make `componentCount` larger than the rows and the loss ratio
 * of a later comparison smaller, so fewer rows than components throws (fail-closed) instead of being skipped.
 */
export async function insertSetComponents(
  tx: Prisma.TransactionClient,
  componentSetId: string,
  components: readonly Component[]
): Promise<void> {
  if (components.length === 0) return;
  const inserted = await tx.$executeRaw`
    INSERT INTO set_components ("componentSetId", ecosystem, name, version, direct, dev, origins, "originState")
    SELECT ${componentSetId}, c.ecosystem, c.name, c.version, c.direct, c.dev, string_to_array(c.origins, ','), c.state
    FROM unnest(${components.map(c => c.ecosystem.toLowerCase())}::text[], ${components.map(c => c.name)}::text[],
                ${components.map(c => c.version)}::text[], ${components.map(c => c.direct ?? false)}::boolean[],
                ${components.map(c => c.dev ?? false)}::boolean[], ${components.map(c => (c.origins ?? []).join(','))}::text[],
                ${components.map(c => c.originState ?? 0)}::smallint[])
      AS c(ecosystem, name, version, direct, dev, origins, state)
    ON CONFLICT ("componentSetId", ecosystem, name, version) DO NOTHING`;
  if (inserted !== components.length) {
    throw new Error(
      `set_components: ${components.length - inserted} of ${components.length} components were repeated or already stored`
    );
  }
}

async function storeSubmission(
  db: PrismaClient,
  context: CheckContext,
  request: CheckRequest,
  components: Component[],
  osvSyncId: string | null
) {
  const digest = componentsDigest(components);
  return db.$transaction(
    async tx => {
      await limitStatements(tx, context);
      if (isGithubAppContext(context)) await assertAppMayWrite(tx, context);
      let set = await tx.componentSet.findUnique({
        where: { projectId_digest: { projectId: context.projectId, digest } },
      });
      if (!set) {
        try {
          set = await tx.componentSet.create({
            data: {
              projectId: context.projectId,
              digest,
              componentCount: components.length,
            },
          });
          await insertSetComponents(tx, set.id, components);
        } catch (error) {
          // A concurrent submission of the same set created it first: the transaction is aborted, so retry outside it
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2002'
          )
            throw new SetRace();
          throw error;
        }
      }
      let snapshot: Awaited<ReturnType<typeof tx.dependencySnapshot.create>>;
      try {
        snapshot = await tx.dependencySnapshot.create({
          data: {
            projectId: context.projectId,
            componentSetId: set.id,
            ref: request.ref,
            commitSha: request.commitSha ?? null,
            lockfileKind: request.lockfileKind,
            submittedByTokenId: context.githubApp ? null : context.tokenId,
            submitterSubject: submitterSubjectOf(context),
            osvSyncId,
          },
        });
      } catch (error) {
        // The retention job (DB-1) deleted the unused set between the lookup above and this insert: start over,
        // which creates the set again
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2003' &&
          isSetForeignKey(error)
        )
          throw new SetRace();
        throw error;
      }
      // One submission per ref from here to the commit: the head read below is the head the upsert replaces, so its
      // ecosystem check holds, and a later submission waits instead of acting on a head it cannot see yet (an upsert
      // that waited on the row would read other tables at its own start). Taken after the set and the snapshot are
      // written, so it is not held while 20 000 components are inserted
      await lockRef(tx, context.projectId, request.ref);
      // A new ref is refused once the project has MAX_REFS_PER_PROJECT of them (a pipeline that names a ref per commit,
      // or a stolen token, would otherwise grow the heads without bound)
      const known = await tx.projectRefHead.findUnique({
        where: {
          projectId_ref: { projectId: context.projectId, ref: request.ref },
        },
        select: {
          snapshotId: true,
          anchorSetId: true,
          anchorAt: true,
          snapshot: { select: { lockfileKind: true } },
        },
      });
      let refs = 0;
      if (!known) {
        refs = await tx.projectRefHead.count({
          where: { projectId: context.projectId },
        });
        if (refs >= MAX_REFS_PER_PROJECT) throw new RefLimitError();
      } else assertSameEcosystem(known.snapshot.lockfileKind, request);
      // Not for the GitHub App: the detection is about a stolen CI token. Nor does the App move the anchor (SEC-1b):
      // it only writes one with the head of a new ref
      const anchor =
        context.githubApp || !known
          ? null
          : await resolveAnchor(tx, {
              projectId: context.projectId,
              ref: request.ref,
              snapshotId: snapshot.id,
              componentSetId: set.id,
              head: { setId: known.anchorSetId, at: known.anchorAt },
            });
      const suspicious = context.githubApp
        ? null
        : await recordSuspiciousSubmission(tx, {
            projectId: context.projectId,
            ref: request.ref,
            tokenId: context.tokenId,
            ipAddress: context.ipAddress,
            now: context.now,
            snapshotId: snapshot.id,
            componentSetId: set.id,
            currentCount: components.length,
            headSnapshotId: known?.snapshotId ?? null,
            projectRefs: refs,
            anchor,
          });
      const moveAnchor = nextAnchor({
        app: isGithubAppContext(context),
        componentSetId: set.id,
        now: context.now,
        suspicious,
        anchor,
      });
      // One head per (project, ref). It only moves forward: when two jobs for the same ref finish out of order, the
      // submission that started later stays the head, and the anchor moves only with it. The anchor's two columns are
      // written by this one statement and always together: a new ref is anchored to its first set (the App's too)
      const anchorUpdate = moveAnchor
        ? Prisma.sql`, "anchorSetId" = ${moveAnchor.setId}, "anchorAt" = ${moveAnchor.at}`
        : Prisma.empty;
      // Nor to another ecosystem: `known` was read under the ref's lock, so the head is the one checked above
      const moved = await tx.$executeRaw`
      INSERT INTO project_ref_heads ("projectId", ref, "snapshotId", "lastSeenAt", "anchorSetId", "anchorAt")
      VALUES (${context.projectId}, ${request.ref}, ${snapshot.id}, ${context.now}, ${set.id}, ${context.now})
      ON CONFLICT ("projectId", ref) DO UPDATE
        SET "snapshotId" = EXCLUDED."snapshotId", "lastSeenAt" = EXCLUDED."lastSeenAt"${anchorUpdate}
        WHERE project_ref_heads."lastSeenAt" <= EXCLUDED."lastSeenAt"`;
      await confirmHeadEcosystem(tx, context.projectId, request, moved);
      return {
        snapshotId: snapshot.id,
        suspicious,
        anchorLost: anchor?.lost ?? false,
      };
    },
    { timeout: STORE_TIMEOUT_MS, maxWait: STORE_MAX_WAIT_MS }
  );
}

class SetRace extends Error {}

/** SEC-2 (ADR-0026 section 4): the project is live and of the installation's own team, re-read where it is written. */
async function assertAppMayWrite(
  tx: Prisma.TransactionClient,
  context: GithubAppCheckContext
): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ ok: boolean }>>`
    SELECT TRUE AS ok
    FROM supply_chain_projects p
    JOIN github_installations i ON i."githubInstallationId" = ${BigInt(context.githubApp.installationId)}::bigint
    WHERE p.id = ${context.projectId} AND p."deletedAt" IS NULL AND p."teamId" = i."teamId"`;
  if (rows.length !== 1) throw new GithubAppSubmissionRefused();
}

/**
 * A foreign key violation on the set of the snapshot (and not on the project, which would be a real error to
 * surface). With the pg adapter the constraint is `dependency_snapshots_componentSetId_fkey`; other drivers report the
 * column in `field_name`.
 */
function isSetForeignKey(error: Prisma.PrismaClientKnownRequestError): boolean {
  const meta = error.meta as
    | {
        field_name?: unknown;
        driverAdapterError?: { cause?: { constraint?: { index?: unknown } } };
      }
    | undefined;
  const where = [
    meta?.field_name,
    meta?.driverAdapterError?.cause?.constraint?.index,
  ];
  return where.some(
    value => typeof value === 'string' && value.includes('componentSetId')
  );
}

const inflightNotifications = new Set<Promise<void>>();

/**
 * Resolves when the hand-overs to the notification queue started in this process have finished. One still in flight
 * when the process exits is not lost (the worker's sweep finds the undelivered audit row), but a graceful shutdown
 * can call this to save it the wait.
 */
export async function flushSuspiciousNotifications(): Promise<void> {
  while (inflightNotifications.size > 0)
    await Promise.allSettled([...inflightNotifications]);
}

/**
 * The advisory rows that can apply to the submitted packages, grouped per advisory for the matcher: the listed versions
 * that name a component (the registry's listedNames: for a PyPI version with a local label, its public part too) and the
 * ranges of the range type of each package's ecosystem. The lookups are made distinct before the join, so many
 * components that share a lookup (local builds of one public version) read each row once.
 */
export async function loadCandidateAdvisories(
  db: Prisma.TransactionClient,
  components: Component[]
): Promise<AdvisoryRecord[]> {
  // One lookup per listed version that can name a component (the registry's listedNames, which the matcher uses too)
  // and the range type of its ecosystem; a component of an ecosystem the registry does not know reads nothing
  const lookups = components.flatMap(c => {
    const descriptor = ecosystemByKey(c.ecosystem.toLowerCase());
    return descriptor
      ? descriptor.listedNames(c.version).map(version => ({
          ecosystem: descriptor.key,
          name: c.name,
          version,
          rangeType: descriptor.rangeType,
        }))
      : [];
  });
  if (lookups.length === 0) return [];
  const ecosystems = lookups.map(l => l.ecosystem);
  const names = lookups.map(l => l.name);
  const versions = lookups.map(l => l.version);
  const rangeTypes = lookups.map(l => l.rangeType);

  const listed = await db.$queryRaw<
    Array<{
      advisoryId: string;
      ecosystem: string;
      name: string;
      version: string;
    }>
  >`
    SELECT v."advisoryId", v.ecosystem, v.name, v.version
    FROM osv_affected_versions v
    JOIN (SELECT DISTINCT * FROM unnest(${ecosystems}::text[], ${names}::text[], ${versions}::text[]))
      AS c(ecosystem, name, version)
      ON v.ecosystem = c.ecosystem AND v.name = c.name AND v.version = c.version
    ORDER BY v."advisoryId", v.name, v.version`;

  const ranges = await db.$queryRaw<
    Array<{
      advisoryId: string;
      ecosystem: string;
      name: string;
      rangeType: string;
      introduced: string;
      fixed: string | null;
      lastAffected: string | null;
    }>
  >`
    SELECT r."advisoryId", r.ecosystem, r.name, r."rangeType", r.introduced, r.fixed, r."lastAffected"
    FROM osv_affected_ranges r
    JOIN (SELECT DISTINCT * FROM unnest(${ecosystems}::text[], ${names}::text[], ${rangeTypes}::text[]))
      AS c(ecosystem, name, "rangeType")
      ON r.ecosystem = c.ecosystem AND r.name = c.name AND r."rangeType" = c."rangeType"
    ORDER BY r."advisoryId", r.name, r.introduced`;

  const ids = [
    ...new Set([
      ...listed.map(r => r.advisoryId),
      ...ranges.map(r => r.advisoryId),
    ]),
  ];
  if (ids.length === 0) return [];
  const meta = await db.osvAdvisory.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      isMalicious: true,
      withdrawn: true,
      summary: true,
      aliases: true,
      severity: true,
    },
  });

  const byId = new Map<string, AdvisoryRecord>(
    meta.map(a => [a.id, { ...a, versions: [], ranges: [] }])
  );
  for (const row of listed) byId.get(row.advisoryId)?.versions.push(row);
  for (const row of ranges) byId.get(row.advisoryId)?.ranges.push(row);
  return [...byId.values()];
}

/**
 * The rows a submission creates (P1-B, ADR-0023 section 5). A malicious finding is left for the notification
 * (`notifiedAt` null: it may already be installed); a vulnerable one is created as notified, because the answer of this
 * CI check is the notice.
 */
export function newFindingRows(
  projectId: string,
  findings: ReturnType<typeof buildVerdict>['findings'],
  now: Date,
  severityById: ReadonlyMap<string, number | null> = new Map()
): Prisma.ProjectFindingCreateManyInput[] {
  return findings.map(f => ({
    projectId,
    advisoryId: f.advisoryId,
    ecosystem: f.ecosystem,
    name: f.name,
    version: f.version,
    isMalicious: f.isMalicious,
    // The same clock for both: `openedAt` defaults to the database's now(), which is later than the request's `now`,
    // and a vulnerable finding (notifiedAt = now) would then look "notified before it opened" and be told again
    openedAt: now,
    notifiedAt: f.isMalicious ? null : now,
    // The advisory's rank at this write, for the inbox order only (ADR-0023 section 5); never for a malicious finding
    // (FINDING_SEVERITY in findings.ts is the same rule for the SQL writers)
    severity: f.isMalicious ? null : (severityById.get(f.advisoryId) ?? null),
  }));
}

/**
 * Records the findings of this submission and returns how many were reopened. A finding seen again after it was
 * resolved is reopened: `openedAt` moves to now and `notifiedAt` stays (ADR-0023 section 5): the notification reads
 * `notifiedAt < openedAt` as "told before the reopen".
 */
async function recordFindings(
  db: Prisma.TransactionClient,
  projectId: string,
  verdict: ReturnType<typeof buildVerdict>,
  now: Date,
  severityById: ReadonlyMap<string, number | null>
): Promise<number> {
  if (verdict.findings.length === 0) return 0;
  await db.projectFinding.createMany({
    data: newFindingRows(projectId, verdict.findings, now, severityById),
    skipDuplicates: true,
  });
  // Reopen, in one statement, the findings of this submission that had been resolved
  return reopenFindings(
    db,
    projectId,
    verdict.findings.map(f => ({
      advisoryId: f.advisoryId,
      ecosystem: f.ecosystem,
      name: f.name,
      version: f.version,
    })),
    now
  );
}

/**
 * After the lock's transaction has committed the findings: tells the
 * worker to look at the project, not awaited. Only when there is something to tell: a malicious finding (new, or seen
 * again), or a finding that was reopened. A new vulnerable finding was created as notified (the response is its notice).
 */
function signalFindings(
  projectId: string,
  verdict: ReturnType<typeof buildVerdict>,
  reopened: number
): void {
  if (reopened < 1 && !verdict.findings.some(f => f.isMalicious)) return;
  const pending = enqueueFindingNotify(projectId)
    .then(() => undefined)
    .finally(() => inflightNotifications.delete(pending));
  inflightNotifications.add(pending);
}

export async function runCheck(
  db: PrismaClient,
  context: CheckContext,
  request: CheckRequest
): Promise<CheckResponse> {
  try {
    return await runCheckUnbounded(db, context, request);
  } catch (error) {
    if (isDbTimeoutError(error))
      throw new DbTimeoutError('the check hit a database timeout', {
        cause: error,
      });
    throw error;
  }
}

/**
 * The findings of a submission within the limits of one match (ADR-0023 section 7), and how many versions count as
 * unknown: the versions that are not of the ecosystem, or every version when the match left advisories out (the
 * verdict then fails; a malicious finding that was evaluated still makes it compromised). R1 still runs on the head:
 * it closes only findings whose version left every head, never one that was not evaluated.
 */
async function matchSubmission(
  db: PrismaClient,
  context: CheckContext,
  components: Component[],
  ecosystem: EcosystemKey
): Promise<{
  findings: Finding[];
  unknown: number;
  severityById: ReadonlyMap<string, number | null>;
  limited?: Pick<CheckResponse, 'limit' | 'notEvaluated'>;
}> {
  const advisories = await loadCandidateAdvisories(db, components);
  const severityById = new Map(
    advisories.map(a => [a.id, a.severity ?? null] as const)
  );
  const matched = matchWithinLimits(components, advisories);
  if (matched.limit === null)
    return {
      findings: matched.findings,
      severityById,
      unknown: components.filter(c => !isEvaluable(c.version, c.ecosystem))
        .length,
    };
  recordMatchLimited(ecosystem, matched.limit, 'check');
  logger.warn('Supply chain: a check reached the limits of one match', {
    metadata: {
      projectId: context.projectId,
      ecosystem,
      limit: matched.limit,
      notEvaluated: matched.notEvaluated,
      components: components.length,
    },
  });
  return {
    findings: matched.findings,
    severityById,
    unknown: components.length,
    // The response says the list is not whole, so that a CLI does not close Issues from it (ADR-0023 section 7)
    limited: {
      limit: matched.limit,
      // A limit always leaves something out ('none' never comes with one); anything but the vulnerable group is all
      notEvaluated:
        matched.notEvaluated === 'vulnerable' ? 'vulnerable' : 'all',
    },
  };
}

async function runCheckUnbounded(
  db: PrismaClient,
  context: CheckContext,
  request: CheckRequest
): Promise<CheckResponse> {
  // The lockfile kind decides the ecosystem (the schema refused a component of another): its sync answers freshness
  const ecosystem = LOCKFILE_ECOSYSTEM[request.lockfileKind];
  const located = withOrigins(
    normalizeComponents(request.components),
    request.paths
  );
  if (located.dropped) {
    recordPathsDropped(ecosystem);
    logger.warn('Supply chain: the origins of a submission were dropped', {
      metadata: {
        projectId: context.projectId,
        lockfileKind: request.lockfileKind,
        source: context.tokenId ? 'token' : 'app',
      },
    });
  }
  const components = uniqueComponents(located.components);
  const sync = await latestSuccessfulSync(db, ecosystem);

  let stored: Awaited<ReturnType<typeof storeSubmission>>;
  try {
    stored = await storeSubmission(
      db,
      context,
      request,
      components,
      sync?.id ?? null
    );
  } catch (error) {
    if (!(error instanceof SetRace)) throw error;
    stored = await storeSubmission(
      db,
      context,
      request,
      components,
      sync?.id ?? null
    );
  }
  if (stored.anchorLost) {
    // SEC-1b: the ref's anchor set was deleted. The submission was compared with the oldest set the ref still has.
    // The ref is the token holder's choice: one line and bounded (displayRef)
    recordAnchorLost();
    logger.warn('Supply chain: the anchor of a ref was lost', {
      metadata: { projectId: context.projectId, ref: displayRef(request.ref) },
    });
  }
  // After the commit, and not awaited: the hand-over to the queue (Redis) must neither delay nor fail the check
  if (stored.suspicious) {
    recordSuspicious(stored.suspicious.kind);
    const pending = enqueueSuspiciousNotification(db, stored.suspicious)
      .then(() => undefined)
      .finally(() => inflightNotifications.delete(pending));
    inflightNotifications.add(pending);
  }

  // Not in a transaction: the pool's own statement_timeout (API_STATEMENT_TIMEOUT_MS, 15 s) bounds these reads, and a
  // transaction would add Prisma's maxWait for a connection (P2028 -> 503 when the pool is busy)
  const matched = await matchSubmission(db, context, components, ecosystem);
  const verdict = buildVerdict(matched.findings, {
    syncId: sync?.id ?? null,
    dataSyncedAt: sync?.dataSyncedAt ?? null,
    now: context.now,
    staleAfterMs: context.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    failOnVulnerable: request.failOnVulnerable,
    // The rank column only, read for this check (ADR-0023 section 6): never the copy on the project's findings
    failOn: request.failOn,
    rankOf: id => storedRank(matched.severityById.get(id)),
    unknown: matched.unknown,
    ecosystem,
  });
  // The head moved: record this submission's findings and close the ones whose version is in no head any more (R1),
  // under the project lock so that a re-match or the retention job on the same project cannot interleave.
  // The verdict is already computed, and the submission is stored: a lock that cannot be taken in time (lock_timeout of
  // the API client) or a failed write must not turn it into a 500. The failure is logged (project and error code only)
  // and the answer goes out; findings that were not recorded are made up for by the next check of the project or the
  // next re-match of an advisory (both write findings under the same lock), and R1 by the next head switch.
  let reopened = 0;
  let recorded = false;
  try {
    await withProjectLock(
      db,
      context.projectId,
      async tx => {
        reopened = await recordFindings(
          tx,
          context.projectId,
          verdict,
          context.now,
          matched.severityById
        );
        await resolveVanishedFindings(
          tx,
          [context.projectId],
          context.now,
          RESOLVE_VANISHED_BATCH,
          R1_READ_TIMEOUT_MS
        );
      },
      // Before the lock is taken, so that the wait for it is bounded too (a lock held by a re-match, the retention job
      // or another check of the project must not hold this request, and its slot, for the API client's 10 s)
      {
        before: tx =>
          limitStatements(tx, context, findingsLockTimeoutMs(context)),
      }
    );
    recorded = true;
  } catch (error) {
    logger.error('Supply-chain findings were not recorded for a check', {
      metadata: {
        projectId: context.projectId,
        code: errorCode(error) ?? 'unknown',
        timeout: isDbTimeoutError(error),
      },
    });
  }
  // After the lock's transaction has committed (not inside it): the worker reads the rows, so they must be visible
  if (recorded) signalFindings(context.projectId, verdict, reopened);
  else if (context.githubApp) throw new FindingsNotRecordedError();

  return { contractVersion: CONTRACT_VERSION, ...verdict, ...matched.limited };
}
