/**
 * The workflow check of the App path (ADR-0028 sections 1, 2): which files of `.github` are read, the value that says
 * whether anything the rules see has changed, and the check itself in an isolated thread (the CLI's rules, unchanged,
 * through workflow-scan-core.mjs).
 *
 * Nothing here is stored: the file texts and the listing are dropped when the sync returns. What the thread sends back
 * is checked with strict schemas (the thread is not trusted to send the right shape), and only the values that ADR-0028
 * section 3 stores pass.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  RULES,
  SEVERITIES,
  WORKFLOW_RULES_VERSION,
} from '../../../cli/lib/workflow-rules.mjs';
import { HINTS_VERSION } from '../../../cli/lib/vendor-hints.mjs';
import { findingKey } from '../../../cli/lib/finding-key.mjs';
import { SERVER_SKIPPED_RULES } from './workflow-scan-core.mjs';
import {
  ACTION_REPO_RE,
  JOB_DIGEST_RE,
  JOB_RE,
  MAX_FINDINGS,
  MAX_PATH_CHARS,
  MAX_SUBJECT_CHARS,
  MAX_USES,
  SUBJECT_RE,
} from './workflow-shapes.mjs';
import { MAX_WORKFLOW_FILE_BYTES, type RootTreeEntry } from './client';
import { runInThread, threadScript, type ThreadEnd } from './isolated-thread';

/** The version the stored findings were made with: a change starts a baseline run (ADR-0028 section 4). */
export const WORKFLOW_SCAN_VERSION = `${WORKFLOW_RULES_VERSION}/${HINTS_VERSION}`;
export const MAX_WORKFLOW_FILES = 100;
export const MAX_WORKFLOW_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_WORKFLOW_PATH_CHARS = MAX_PATH_CHARS;
/** The check's thread: its own limits (ADR-0028 section 2), equal to the lockfile parse's today but decided apart. */
export const WORKFLOW_SCAN_TIMEOUT_MS = 10_000;
export const WORKFLOW_SCAN_HEAP_MB = 192;
/** The name of the thread's script without its extension: the entry name in scripts/build-server.mjs. */
export const WORKFLOW_THREAD_ENTRY = 'workflow-scan-thread';

export type WorkflowFileKind = 'workflow' | 'action';

export interface PlannedFile {
  /** Relative to the repository root, as the CLI shows it when run from the root. */
  path: string;
  sha: string;
  kind: WorkflowFileKind;
}

export interface WorkflowPlan {
  files: PlannedFile[];
  /**
   * Every workflow / action path in the listing (also those not read), or null when the listing is not complete
   * (`truncated`): the findings of a file that left a complete listing are closed.
   */
  listed: Set<string> | null;
  /** Some file was not read (a limit, the path's shape, a mode that is not a regular file, a truncated listing). */
  partial: boolean;
}

/** The listing of `.github`: path relative to `.github`, as `git/trees/{sha}?recursive=1` returns it. */
export interface GithubListing {
  truncated: boolean;
  tree: ReadonlyArray<
    Pick<RootTreeEntry, 'path' | 'type' | 'sha' | 'size' | 'mode'>
  >;
}

const WORKFLOW_RE = /^workflows\/[^/]+\.ya?ml$/;
// .github/actions/**/action.y{a}ml: the CLI walks six directories below .github/actions
const ACTION_RE = /^actions\/(?:[^/]+\/){0,6}action\.ya?ml$/;
const ROOT_ACTION_RE = /^action\.ya?ml$/;
const REGULAR_MODES = new Set(['100644', '100755']);
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

function readable(path: string, entry: { type: string; mode?: string }) {
  return (
    entry.type === 'blob' &&
    entry.mode !== undefined &&
    REGULAR_MODES.has(entry.mode) &&
    path.length <= MAX_WORKFLOW_PATH_CHARS &&
    !CONTROL_RE.test(path)
  );
}

/** The root tree's `.github` entry, when it is a directory (the only entry `getGithubTree` takes). */
export function githubEntryOf(root: ReadonlyArray<RootTreeEntry>) {
  return root.find(e => e.path === '.github' && e.type === 'tree') ?? null;
}

/**
 * The files to read, decided from the listings before anything is fetched: the entries' `size` decides the limits, so
 * a file over a limit is never requested (ADR-0028 section 1). Sorted as the CLI reads them (workflows by name, then the
 * actions, then the root action).
 */
export function planWorkflowFiles(
  root: ReadonlyArray<RootTreeEntry>,
  github: GithubListing | null
): WorkflowPlan {
  let partial = Boolean(github?.truncated);
  const candidates: Array<PlannedFile & { size?: number; ok: boolean }> = [];
  const listed = new Set<string>();
  for (const entry of github?.tree ?? []) {
    const kind = WORKFLOW_RE.test(entry.path)
      ? 'workflow'
      : ACTION_RE.test(entry.path)
        ? 'action'
        : null;
    if (!kind) continue;
    const path = `.github/${entry.path}`;
    listed.add(path);
    candidates.push({
      path,
      sha: entry.sha,
      kind,
      size: entry.size,
      ok: readable(path, entry),
    });
  }
  for (const entry of root)
    if (ROOT_ACTION_RE.test(entry.path)) {
      listed.add(entry.path);
      candidates.push({
        path: entry.path,
        sha: entry.sha,
        kind: 'action',
        size: entry.size,
        ok: readable(entry.path, entry),
      });
    }
  const order = (f: PlannedFile) =>
    f.kind === 'workflow' ? 0 : f.path.startsWith('.github/') ? 1 : 2;
  candidates.sort((a, b) => order(a) - order(b) || (a.path < b.path ? -1 : 1));

  const files: PlannedFile[] = [];
  let total = 0;
  for (const c of candidates) {
    const size = c.size ?? MAX_WORKFLOW_FILE_BYTES + 1;
    if (
      !c.ok ||
      size > MAX_WORKFLOW_FILE_BYTES ||
      files.length >= MAX_WORKFLOW_FILES ||
      total + size > MAX_WORKFLOW_TOTAL_BYTES
    ) {
      partial = true;
      continue;
    }
    total += size;
    files.push({ path: c.path, sha: c.sha, kind: c.kind });
  }
  // No listing (over its cap) or a cut one: nothing may be closed for having left it
  return {
    files,
    listed: github === null || github.truncated ? null : listed,
    partial: partial || github === null,
  };
}

/**
 * Everything the rules see, as one value (ADR-0028 section 2): the `.github` tree, the root action files, whether the
 * root has `.yarnrc.yml` (the `install-scripts` rule), and the visibility (`self-hosted-runner`). The same value and the
 * same version mean nothing needs to be fetched or checked.
 */
export function workflowInputSha(input: {
  githubTreeSha: string | null;
  root: ReadonlyArray<RootTreeEntry>;
  isPrivate: boolean;
}): string {
  const rootActions = input.root
    .filter(e => ROOT_ACTION_RE.test(e.path))
    .map(e => `${e.path}=${e.sha}`)
    .sort();
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.githubTreeSha,
        rootActions,
        hasYarnrcYml(input.root),
        input.isPrivate,
      ])
    )
    .digest('hex');
}

export const hasYarnrcYml = (root: ReadonlyArray<RootTreeEntry>) =>
  root.some(e => e.path === '.yarnrc.yml' && e.type === 'blob');

/** One finding as it is stored (ADR-0028 section 3). A value outside its shape is dropped or nulled here. */
const STORED_RULES = Object.keys(RULES).filter(
  r => !SERVER_SKIPPED_RULES.includes(r)
) as [string, ...string[]];

/**
 * One finding as the thread sends it. `job` is the job part of the key (the id, `-` or a digest); the key must be the
 * one the CLI builds from the rule, the path, that part and the step, so it can carry nothing else.
 */
const ThreadFindingSchema = z
  .strictObject({
    key: z.string().min(1).max(200),
    // the two rules the server does not run are refused here too (the thread is not trusted to leave them out)
    rule: z.enum(STORED_RULES),
    severity: z.enum(SEVERITIES as ['low', 'medium', 'high', 'critical']),
    path: z.string().min(1).max(MAX_WORKFLOW_PATH_CHARS),
    job: z
      .string()
      .refine(v => v === '-' || JOB_RE.test(v) || JOB_DIGEST_RE.test(v)),
    step: z.number().int().min(0).max(10_000).nullable(),
    line: z.number().int().min(1).max(10_000_000),
    subject: z.string().nullable(),
  })
  .refine(
    f => f.key === findingKey([f.rule, f.path, f.job, String(f.step ?? '-')]),
    { message: 'key' }
  )
  .transform(f => ({
    key: f.key,
    rule: f.rule,
    severity: f.severity,
    path: f.path,
    // the column holds a job id only (a digest or `-` is null; the key carries the identity)
    job: JOB_RE.test(f.job) ? f.job : null,
    step: f.step,
    line: f.line,
    subject:
      f.subject !== null &&
      f.subject.length <= MAX_SUBJECT_CHARS &&
      SUBJECT_RE.test(f.subject)
        ? f.subject
        : null,
  }));
export const ScannedFindingSchema = ThreadFindingSchema;
export type ScannedFinding = z.infer<typeof ScannedFindingSchema>;

const ScanMessageSchema = z.strictObject({
  files: z
    .array(
      z.strictObject({
        path: z.string().max(MAX_WORKFLOW_PATH_CHARS),
        ok: z.boolean(),
      })
    )
    .max(MAX_WORKFLOW_FILES),
  findings: z.array(ScannedFindingSchema).max(MAX_FINDINGS),
  uses: z.array(z.string().regex(ACTION_REPO_RE)).max(MAX_USES),
  // the workflows that others can call (their findings depend on the callers), and the workflows that call a file of this
  // repository by its full form (their findings depend on the callee). The thread always sends it; a message without it
  // is read as "every file is callable" (fail closed)
  callable: z
    .array(z.string().max(MAX_WORKFLOW_PATH_CHARS))
    .max(MAX_WORKFLOW_FILES)
    .optional(),
});

export type WorkflowScanResult =
  | {
      ok: true;
      /** Paths read and checked to the end (their findings may be closed). */
      checked: Set<string>;
      /**
       * Checked paths that other workflows can call (`workflow_call`): their findings depend on the callers, so they are
       * closed, and their severity lowered, only in a run that read every file.
       */
      callable: Set<string>;
      /** Some file did not parse or could not be analyzed. */
      failedFiles: boolean;
      findings: ScannedFinding[];
      /** `owner/repo` of the workflows' `uses:` (vendor hints). */
      uses: string[];
    }
  | {
      ok: false;
      /** `timeout` and `thread-failed` are not the input's doing; `invalid` is (a heap that ran out, a bad message). */
      reason: 'timeout' | 'thread-failed' | 'invalid';
      detail?: string;
    };

export interface ScanOptions {
  timeoutMs?: number;
  heapMb?: number;
  signal?: AbortSignal;
  /** Tests only: the thread's script. */
  script?: string;
}

/** The thread's result to `WorkflowScanResult`; issue codes and paths only would be logged (never a value). */
export function workflowResultOfThread(
  end: ThreadEnd,
  files: ReadonlyArray<PlannedFile>
): WorkflowScanResult {
  switch (end.kind) {
    case 'timeout':
      return { ok: false, reason: 'timeout' };
    case 'heap':
      return { ok: false, reason: 'invalid', detail: 'heap' };
    case 'thread-failed':
      return { ok: false, reason: 'thread-failed', detail: end.detail };
  }
  const parsed = ScanMessageSchema.safeParse(end.message);
  if (!parsed.success)
    return {
      ok: false,
      reason: 'invalid',
      detail: parsed.error.issues
        .slice(0, 3)
        .map(i => `${i.code}@${i.path.slice(0, 3).join('.')}`)
        .join(','),
    };
  const asked = new Set(files.map(f => f.path));
  const checked = new Set(
    parsed.data.files.filter(f => f.ok && asked.has(f.path)).map(f => f.path)
  );
  return {
    ok: true,
    checked,
    callable: new Set(
      parsed.data.callable === undefined
        ? checked
        : parsed.data.callable.filter(p => checked.has(p))
    ),
    failedFiles: parsed.data.files.some(f => !f.ok),
    // a finding of a file that was not asked about, or not checked to the end, is not kept
    findings: parsed.data.findings.filter(f => checked.has(f.path)),
    uses: parsed.data.uses,
  };
}

/** The CLI's rules over the files' texts, in their own thread (10 seconds, 192 MB, no environment). */
export async function scanWorkflowsIsolated(
  files: ReadonlyArray<PlannedFile & { text: string }>,
  context: { isPrivate: boolean; hasYarnrcYml: boolean },
  options: ScanOptions = {}
): Promise<WorkflowScanResult> {
  const end = await runInThread(
    options.script ??
      threadScript(WORKFLOW_THREAD_ENTRY, 'workflow-scan-thread.mjs'),
    {
      files: files.map(f => ({ path: f.path, kind: f.kind, text: f.text })),
      isPrivate: context.isPrivate,
      hasYarnrcYml: context.hasYarnrcYml,
    },
    {
      timeoutMs: options.timeoutMs ?? WORKFLOW_SCAN_TIMEOUT_MS,
      heapMb: options.heapMb ?? WORKFLOW_SCAN_HEAP_MB,
      signal: options.signal,
    }
  );
  return workflowResultOfThread(end, files);
}
