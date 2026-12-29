/**
 * The one place for the sync status codes of `github_repositories.syncStatus` (ADR-0026 section 4, 7). The schema comment
 * points here. A value read back from the database is validated with `SyncStatusSchema` (a closed set), and an
 * unchecked repository is never shown as "no problem": only `ok` means the lockfile was read and matched.
 */
import { z } from 'zod';

/**
 * How long a removed installation, or a repository that left the selection, stays before it is deleted with its project
 * (the purge of maintenance.ts). Here, so that the web side can say the date without importing the worker's modules.
 */
export const REMOVED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const SYNC_STATUS = {
  pending: 'pending',
  ok: 'ok',
  noLockfile: 'no-lockfile',
  unsupportedLockfile: 'unsupported-lockfile',
  tooLarge: 'too-large',
  notFound: 'not-found',
  forbidden: 'forbidden',
  error: 'error',
} as const;

export const SyncStatusSchema = z.enum([
  SYNC_STATUS.pending,
  SYNC_STATUS.ok,
  SYNC_STATUS.noLockfile,
  SYNC_STATUS.unsupportedLockfile,
  SYNC_STATUS.tooLarge,
  SYNC_STATUS.notFound,
  SYNC_STATUS.forbidden,
  SYNC_STATUS.error,
]);

export type SyncStatus = z.infer<typeof SyncStatusSchema>;

/**
 * The one place for `github_repositories.workflowScanStatus` (ADR-0028 section 4), a column of its own: the workflow
 * check runs whether or not the repository has a lockfile. Only `ok` and `no-workflows` are complete checks; `pending`,
 * `partial`, `unsupported` and `error` are never shown as "no problem".
 */
export const WORKFLOW_SCAN_STATUS = {
  pending: 'pending',
  ok: 'ok',
  noWorkflows: 'no-workflows',
  partial: 'partial',
  unsupported: 'unsupported',
  error: 'error',
} as const;

export const WorkflowScanStatusSchema = z.enum([
  WORKFLOW_SCAN_STATUS.pending,
  WORKFLOW_SCAN_STATUS.ok,
  WORKFLOW_SCAN_STATUS.noWorkflows,
  WORKFLOW_SCAN_STATUS.partial,
  WORKFLOW_SCAN_STATUS.unsupported,
  WORKFLOW_SCAN_STATUS.error,
]);

export type WorkflowScanStatus = z.infer<typeof WorkflowScanStatusSchema>;

/** Only `ok` and `no-workflows` mean every file was read and checked: the one rule for the worker and for the screens. */
export const isCompleteWorkflowScan = (status: string): boolean =>
  status === WORKFLOW_SCAN_STATUS.ok ||
  status === WORKFLOW_SCAN_STATUS.noWorkflows;

/** A stored or received state that is not one of ours reads as `error`: it is never shown as a complete check. */
export function readWorkflowScanStatus(value: unknown): WorkflowScanStatus {
  const parsed = WorkflowScanStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : WORKFLOW_SCAN_STATUS.error;
}

/** SEVERITIES of cli/lib/workflow-rules.mjs (a test keeps the two equal). Not the Prisma `Severity` enum. */
export const WorkflowSeveritySchema = z.enum([
  'low',
  'medium',
  'high',
  'critical',
]);
export type WorkflowSeverity = z.infer<typeof WorkflowSeveritySchema>;

/** The state of an installation as the screens name it (`installationState` of app/lib/github/connections.ts). */
export const InstallationStateSchema = z.enum([
  'active',
  'suspended',
  'removed',
]);
export type InstallationState = z.infer<typeof InstallationStateSchema>;

/**
 * The shape of one piece of vendor evidence (ADR-0028 section 3), for the worker that writes it and the screens that
 * read it. The worker also checks that a `file` is one the hint table names (workflow-hints.ts).
 */
export const NPM_NAME_RE =
  /^(?:@[a-z0-9][a-z0-9._-]{0,212}\/)?[a-z0-9][a-z0-9._-]{0,213}$/;
/** `owner/repo` of a `uses:` (the same expression as ACTION_REPO_RE of workflow-shapes.mjs; a test keeps them equal). */
export const EVIDENCE_ACTION_RE = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
/** At most this many items per (repository, vendor) are kept. */
export const MAX_EVIDENCE = 20;
export const EVIDENCE_KINDS = ['dependency', 'file', 'action'] as const;

export const EvidenceItemSchema = z
  .strictObject({
    kind: z.enum(EVIDENCE_KINDS),
    value: z.string().min(1).max(300),
    weak: z.literal(true).optional(),
  })
  .refine(e =>
    e.kind === 'dependency'
      ? e.value.length <= 214 && NPM_NAME_RE.test(e.value)
      : e.kind === 'action'
        ? EVIDENCE_ACTION_RE.test(e.value)
        : true
  );
export const EvidenceSchema = z.array(EvidenceItemSchema).max(MAX_EVIDENCE);
export type Evidence = z.infer<typeof EvidenceItemSchema>;

/**
 * A transient failure is retried, and a workflow check in `error` / `partial` is picked up again, this long after the
 * last attempt (a newer push does not wait). Here, not in repo-sync.ts, so that the metrics of the web process read the
 * same value without importing the sync.
 */
export const ERROR_RETRY_AFTER_MS = 10 * 60 * 1000;

/**
 * The three columns of the skip of an incomplete check (the input, the version and the time of the last incomplete
 * check): null when the last run was not one, when what the rules see changes without a read, and when the check is off.
 */
export const WORKFLOW_INCOMPLETE_RESET = {
  workflowIncompleteInputSha: null,
  workflowIncompleteVersion: null,
  workflowIncompleteAt: null,
} as const;

/**
 * The columns that key a skip of the check by its input (the complete one and the incomplete one): back to null when
 * what the rules see changes without a read (a new visibility), and with the rest when the check is off.
 */
export const WORKFLOW_INPUT_RESET = {
  workflowInputSha: null,
  ...WORKFLOW_INCOMPLETE_RESET,
} as const;
