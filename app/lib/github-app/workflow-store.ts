/**
 * Writing a workflow check (ADR-0028 sections 3, 4), inside the sync's result transaction, after the repository was
 * found still eligible (`writeOutcome` in repo-sync.ts).
 *
 * - Locks: the caller takes the installation's row `FOR SHARE` (`workflowScanLock`) before it touches the repository's
 *   row, in the order the purge and turning the check off use (installation, then repository). Turning the check off (an
 *   UPDATE of that row, then the deletes) waits for this transaction, or this one sees it off and writes nothing.
 * - Findings are closed per file: a file read and checked to the end closes its findings that did not come back, and a
 *   complete listing closes the findings of files that left it. A file not read keeps its findings open. A reusable
 *   workflow's findings also depend on its callers (it runs under their triggers), so in a run that did not read every
 *   file they are neither closed nor lowered (`dependent`).
 * - `baseline`: new findings of the first check, and of the first check under a new version when the input is the one
 *   the last complete check read, are baseline (the inbox does not show them). The version is written by every check that read files (also a partial one), so a repository
 *   that never gets a complete check still reports what is added later. A reopened finding is not baseline.
 * - Hints: `evidenceChangedAt` moves only when an item is added (not when one goes away or the same set is written).
 */
import type { Prisma } from '@/lib/generated/prisma/client';
import {
  isCompleteWorkflowScan,
  WorkflowSeveritySchema,
  type WorkflowScanStatus,
  WORKFLOW_INCOMPLETE_RESET,
} from './sync-status';
import {
  evidenceId,
  isEvidence,
  MAX_EVIDENCE,
  type Evidence,
} from './workflow-hints';
import { WORKFLOW_SCAN_VERSION, type ScannedFinding } from './workflow-scan';

export interface WorkflowOutcome {
  status: WorkflowScanStatus;
  /** A transient failure, or a run cut by time: the mark stays. */
  keepMark: boolean;
  /** Nothing the rules see was read again: the status stays, only the time of the check (and hints) is written. */
  unchanged?: boolean;
  /**
   * The lockfile of this run is not an npm one, and the root also has an npm lockfile whose dependency hints were kept
   * (not replaced): the hints' lockfile sha still moves to this run's lockfile, so the next run does not parse it again.
   */
  advanceHintSha?: boolean;
  /** The input of this run. Stored only with a complete check (`ok`, `no-workflows`); a partial run passes it for the baseline. */
  inputSha?: string;
  /**
   * The input of an incomplete run (partial, unsupported, error) that read the repository as it is: stored with the
   * version (and the time, see `incompleteReproducible`) as the key of the skip of the next read (`workflow-sync.ts`).
   * Absent when it is not known (a root tree GitHub cut, a failure of the check's own that waits for the mark).
   */
  incompleteInputSha?: string;
  /**
   * What made the run incomplete is a property of the input (a limit, a file over its cap, a rule's failure, a
   * response that cannot be read), so the same input gives the same result: the time is written at once. Absent for a
   * cause that the input does not decide (a file or listing gone or refused, a check that took too long): the time is
   * written only when the previous run left the same input and version with no time (two in a row).
   */
  incompleteReproducible?: boolean;
  /** The commit the findings' lines come from. */
  headSha?: string;
  /** False for a run cut by time: its findings do not set the version (and so the baseline) yet. */
  writeVersion?: boolean;
  /** What was checked (absent for `error` and `unsupported`: nothing is closed or opened). */
  scan?: {
    checked: ReadonlySet<string>;
    /** All workflow / action paths of a complete listing; null when the listing was not complete. */
    listed: ReadonlySet<string> | null;
    findings: ReadonlyArray<ScannedFinding>;
    /**
     * Checked workflows whose findings depend on other files (callees of reusable calls), in a run that did not read
     * every file: their findings are not closed and their severity does not go down; new ones may be added.
     */
    dependent?: ReadonlySet<string>;
  };
  /**
   * The vendor evidence by slug. `all` replaces the stored items, `add` keeps the stored items that are not
   * dependencies and adds to them (a partial run; the dependency items are replaced when the lockfile was parsed),
   * and `dependencies` replaces the dependency items only (the lockfile was parsed, nothing else was read).
   */
  hints?: {
    bySlug: ReadonlyMap<string, Evidence[]>;
    scope: 'all' | 'add' | 'dependencies';
    /** The dependency items are not known on this run (the lockfile was not parsed): the stored ones are kept. */
    keepDependencies: boolean;
  };
}

export const isCompleteScan = isCompleteWorkflowScan;

/**
 * The installation's row `FOR SHARE`, first in the transaction: whether the check is still on. Taken before the
 * repository's row is written (the lock order of the purge and of turning the check off).
 */
export async function workflowScanLock(
  tx: Prisma.TransactionClient,
  installationId: string
): Promise<boolean> {
  const on = await tx.$queryRaw<Array<{ on: boolean }>>`
    SELECT ("workflowScanEnabledAt" IS NOT NULL) AS on
    FROM github_installations WHERE id = ${installationId} FOR SHARE`;
  return on[0]?.on === true;
}

/**
 * Writes the outcome for the repository as it is now in the transaction (its project, its version), not as the sync
 * read it at the start. Call only after `workflowScanLock` returned true.
 */
export async function writeWorkflowOutcome(
  tx: Prisma.TransactionClient,
  repositoryId: string,
  outcome: WorkflowOutcome,
  now: Date,
  /** What the lockfile part of this run read: the head the part ran on, and the lockfile's blob sha (none: no lockfile). */
  lockfile: { headSha?: string; blobSha?: string } = {}
): Promise<boolean> {
  // The row is locked here (after the installation's FOR SHARE: the same order as everywhere), so whatever the caller
  // did before, a switch-off that committed meanwhile (the team turned the repository off, which deleted what the check
  // kept) is seen, and one that comes later waits for this transaction: nothing is written back for a repository that
  // is off
  const [row] = await tx.$queryRaw<
    Array<{
      id: string;
      projectId: string | null;
      enabled: boolean;
      workflowScanVersion: string | null;
      workflowInputSha: string | null;
      workflowIncompleteInputSha: string | null;
      workflowIncompleteVersion: string | null;
      workflowIncompleteAt: Date | null;
    }>
  >`
    SELECT id, "projectId", enabled, "workflowScanVersion", "workflowInputSha",
      "workflowIncompleteInputSha", "workflowIncompleteVersion", "workflowIncompleteAt"
    FROM github_repositories WHERE id = ${repositoryId} FOR UPDATE`;
  if (!row?.projectId || !row.enabled) return false;

  const complete = isCompleteScan(outcome.status);
  await tx.githubRepository.update({
    where: { id: row.id },
    data: {
      lastWorkflowScanAt: now,
      ...lockfileColumns(outcome, lockfile),
      ...(outcome.unchanged ? {} : { workflowScanStatus: outcome.status }),
      // The shortcut's key: written by a complete check; cleared by a run that read files (partial) and by error /
      // unsupported; kept by a run that read nothing (postponed) or was cut by time (it is not a read of a changed input).
      // The shortcut and `workflowCurrent` also need a complete status, so a kept value is never taken for a complete
      // check, and the first complete check after a version bump can still tell an unchanged input (baseline).
      ...(outcome.unchanged || keepsInput(outcome)
        ? {}
        : {
            workflowInputSha:
              complete && outcome.inputSha ? outcome.inputSha : null,
          }),
      ...(outcome.unchanged
        ? {}
        : incompleteColumns(outcome, complete, row, now)),
      ...(outcome.scan && outcome.writeVersion !== false
        ? { workflowScanVersion: WORKFLOW_SCAN_VERSION }
        : {}),
      ...(outcome.scan && outcome.headSha
        ? { lastWorkflowScanSha: outcome.headSha }
        : {}),
    },
  });
  if (outcome.scan)
    await writeFindings(
      tx,
      row.projectId,
      outcome.scan,
      isBaselineRun(row, outcome),
      now
    );
  if (outcome.hints) await writeHints(tx, row.id, outcome.hints, now);
  return true;
}

/**
 * The columns of the lockfile part of this run. The head it saw is written for an unchanged run too (the same-head skip
 * needs it to be the stored head). A run that replaces the dependency hints (the lockfile was parsed, or there is none)
 * writes the lockfile they are those of, and none when there is none; a run that kept them leaves the column.
 */
export function lockfileColumns(
  outcome: Pick<WorkflowOutcome, 'hints' | 'advanceHintSha'>,
  lockfile: { headSha?: string; blobSha?: string }
) {
  return {
    ...(lockfile.headSha ? { lastWorkflowSeenSha: lockfile.headSha } : {}),
    ...((outcome.hints && !outcome.hints.keepDependencies) ||
    outcome.advanceHintSha === true
      ? { lastHintLockfileSha: lockfile.blobSha ?? null }
      : {}),
  };
}

/**
 * The skip's key: an incomplete run that is not tried again soon and knows its input writes the input and the version;
 * the time (which switches the skip on) is written at once for a cause the input decides, and otherwise on the second
 * run in a row with the same input and version. Every other run that read the repository (a complete one, one cut by
 * time or by a transient failure, one that read nothing before the time ran out) clears the three. A run that read
 * nothing again (`unchanged`) leaves them, so the time of the check that was really made does not move.
 */
function incompleteColumns(
  outcome: WorkflowOutcome,
  complete: boolean,
  row: {
    workflowIncompleteInputSha?: string | null;
    workflowIncompleteVersion?: string | null;
    workflowIncompleteAt?: Date | null;
  },
  now: Date
) {
  const sha = outcome.incompleteInputSha;
  if (complete || outcome.keepMark || !sha) return WORKFLOW_INCOMPLETE_RESET;
  const again =
    row.workflowIncompleteInputSha === sha &&
    row.workflowIncompleteVersion === WORKFLOW_SCAN_VERSION &&
    row.workflowIncompleteAt === null;
  return {
    workflowIncompleteInputSha: sha,
    workflowIncompleteVersion: WORKFLOW_SCAN_VERSION,
    workflowIncompleteAt: outcome.incompleteReproducible || again ? now : null,
  };
}

/** A partial run that read no file, or one cut by time: its input is not a read of the repository. */
function keepsInput(outcome: WorkflowOutcome): boolean {
  return (
    outcome.status === 'partial' &&
    (!outcome.scan || outcome.writeVersion === false)
  );
}

/**
 * The first check is baseline. A check under a new version is baseline only when the input is the one the last complete
 * check read (`workflowInputSha` carries no version): then every difference is the new rules'. When the input changed, the
 * push brought its findings, and a repository whose last check was not complete (no stored input) has no input to compare.
 */
function isBaselineRun(
  row: { workflowScanVersion: string | null; workflowInputSha: string | null },
  outcome: WorkflowOutcome
): boolean {
  if (row.workflowScanVersion === null) return true;
  if (row.workflowScanVersion === WORKFLOW_SCAN_VERSION) return false;
  return (
    row.workflowInputSha !== null &&
    row.workflowInputSha !== undefined &&
    row.workflowInputSha === outcome.inputSha
  );
}

const SEVERITY_RANK: readonly string[] = WorkflowSeveritySchema.options;

const FIELDS = [
  'rule',
  'severity',
  'path',
  'job',
  'step',
  'line',
  'subject',
] as const;

async function writeFindings(
  tx: Prisma.TransactionClient,
  projectId: string,
  scan: NonNullable<WorkflowOutcome['scan']>,
  baseline: boolean,
  now: Date
) {
  const existing = await tx.workflowFinding.findMany({
    where: { projectId },
    select: {
      id: true,
      key: true,
      resolvedAt: true,
      rule: true,
      severity: true,
      path: true,
      job: true,
      step: true,
      line: true,
      subject: true,
    },
  });
  const byKey = new Map(existing.map(f => [f.key, f]));
  const seen = new Set<string>();
  const fresh: Prisma.WorkflowFindingCreateManyInput[] = [];
  // Open and unchanged: one statement for all of them (only `lastSeenAt` moves)
  const touched: string[] = [];
  for (const f of scan.findings) {
    if (seen.has(f.key)) continue;
    seen.add(f.key);
    const fields = {
      rule: f.rule,
      severity: f.severity,
      path: f.path,
      job: f.job,
      step: f.step,
      line: f.line,
      subject: f.subject,
    };
    const old = byKey.get(f.key);
    if (
      old &&
      old.resolvedAt === null &&
      scan.dependent?.has(f.path) &&
      SEVERITY_RANK.indexOf(f.severity) < SEVERITY_RANK.indexOf(old.severity)
    )
      // a run that could not see every caller does not lower an open finding (a closed one reopens at what was found now)
      fields.severity = old.severity as typeof fields.severity;
    if (!old)
      fresh.push({
        projectId,
        key: f.key,
        ...fields,
        lastSeenAt: now,
        firstSeenAt: now,
        openedAt: now,
        baseline,
      });
    else if (old.resolvedAt) {
      // back again: a new opening, reported as new. Conditional on the row still being closed: the daily purge of
      // closed findings may have deleted it since it was read, and then the finding is created as a new row
      const reopened = await tx.workflowFinding.updateMany({
        where: { id: old.id, resolvedAt: { not: null } },
        data: {
          ...fields,
          lastSeenAt: now,
          openedAt: now,
          resolvedAt: null,
          baseline: false,
        },
      });
      if (reopened.count === 0)
        fresh.push({
          projectId,
          key: f.key,
          ...fields,
          lastSeenAt: now,
          firstSeenAt: now,
          openedAt: now,
          baseline: false,
        });
    } else if (FIELDS.some(k => old[k] !== fields[k]))
      await tx.workflowFinding.update({
        where: { id: old.id },
        data: { ...fields, lastSeenAt: now },
      });
    else touched.push(old.id);
  }
  if (touched.length > 0)
    await tx.workflowFinding.updateMany({
      where: { id: { in: touched } },
      data: { lastSeenAt: now },
    });
  if (fresh.length > 0)
    await tx.workflowFinding.createMany({ data: fresh, skipDuplicates: true });
  const close = existing
    .filter(
      f =>
        f.resolvedAt === null &&
        !seen.has(f.key) &&
        !scan.dependent?.has(f.path) &&
        (scan.checked.has(f.path) ||
          (scan.listed !== null && !scan.listed.has(f.path)))
    )
    .map(f => f.id);
  if (close.length > 0)
    await tx.workflowFinding.updateMany({
      where: { id: { in: close }, resolvedAt: null },
      data: { resolvedAt: now },
    });
}

function storedEvidence(value: Prisma.JsonValue): Evidence[] {
  return Array.isArray(value) ? (value as unknown[]).filter(isEvidence) : [];
}

async function writeHints(
  tx: Prisma.TransactionClient,
  repositoryId: string,
  hints: NonNullable<WorkflowOutcome['hints']>,
  now: Date
) {
  // One query at a time: a transaction's client runs one statement at a time
  const vendors = await tx.saasVendor.findMany({
    // a slug that is not in the catalog is not a candidate
    where: { slug: { in: [...hints.bySlug.keys()] } },
    select: { id: true, slug: true },
  });
  const stored = await tx.githubRepositoryVendorHint.findMany({
    where: { repositoryId },
    select: { id: true, vendorId: true, evidence: true },
  });
  const storedByVendor = new Map(stored.map(h => [h.vendorId, h]));
  // What of a stored item survives this run
  const survives = (e: Evidence) => {
    switch (hints.scope) {
      case 'add':
        return e.kind !== 'dependency' || hints.keepDependencies;
      case 'dependencies':
        return e.kind !== 'dependency';
      default:
        return hints.keepDependencies && e.kind === 'dependency';
    }
  };
  const seenVendors = new Set<string>();

  for (const { id: vendorId, slug } of vendors) {
    seenVendors.add(vendorId);
    const old = storedByVendor.get(vendorId);
    const before = old ? storedEvidence(old.evidence) : [];
    const items = new Map<string, Evidence>();
    for (const e of hints.bySlug.get(slug) ?? []) items.set(evidenceId(e), e);
    for (const e of before)
      if (!items.has(evidenceId(e)) && survives(e)) items.set(evidenceId(e), e);
    await putHint(tx, { repositoryId, vendorId, old, before, now }, [
      ...items.values(),
    ]);
  }
  for (const h of stored) {
    if (seenVendors.has(h.vendorId)) continue;
    const before = storedEvidence(h.evidence);
    await putHint(
      tx,
      { repositoryId, vendorId: h.vendorId, old: h, before, now },
      before.filter(survives)
    );
  }
}

/** Creates, updates or deletes one hint row; `evidenceChangedAt` moves only when an item was added. */
async function putHint(
  tx: Prisma.TransactionClient,
  at: {
    repositoryId: string;
    vendorId: string;
    old: { id: string } | undefined;
    before: Evidence[];
    now: Date;
  },
  after: Evidence[]
) {
  const { repositoryId, vendorId, old, before, now } = at;
  const next = after.slice(0, MAX_EVIDENCE);
  const beforeIds = new Set(before.map(evidenceId));
  const added = next.some(e => !beforeIds.has(evidenceId(e)));
  if (next.length === 0) {
    if (old)
      await tx.githubRepositoryVendorHint.delete({ where: { id: old.id } });
    return;
  }
  const evidence = next as unknown as Prisma.InputJsonValue;
  if (!old) {
    await tx.githubRepositoryVendorHint.create({
      data: { repositoryId, vendorId, evidence, evidenceChangedAt: now },
    });
    return;
  }
  if (added || next.length !== before.length)
    await tx.githubRepositoryVendorHint.update({
      where: { id: old.id },
      data: { evidence, ...(added ? { evidenceChangedAt: now } : {}) },
    });
}
