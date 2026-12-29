// The workflow check of the App path (ADR-0028 section 2), in the one place that runs the CLI's rules for the server:
// `checkFiles` of cli/lib/workflow-audit.mjs (the driver `auditDirectory` uses too: parse, call graph, `checkWorkflow` /
// `checkCompositeAction` of cli/lib/workflow-rules.mjs, unchanged). Used by the scan thread
// (workflow-scan-thread.mjs) and by the in-process `scanWorkflowFiles` of the tests and the CLI parity check.
//
// What leaves this function is only what ADR-0028 section 3 stores: the rule, the severity, the path, the job part (the
// job id, `-`, or a digest of a key that is not a job id), the step index, the line, the key, and for `unpinned-action`
// the `uses:` value when it has the plain `owner/repo@ref` shape. A finding's `details` / `title` / `fix`, the file text and a parse error's message never leave it. The rules
// that read `.npmrc` (`npmrc-token`) or point at secrets (`secrets-exposure`) are not run here (User decision 1).
import { checkFiles } from '../../../cli/lib/workflow-audit.mjs';
import { findingKey } from '../../../cli/lib/finding-key.mjs';
import { extractUses } from '../../../cli/lib/vendor-hints.mjs';
import { createHash } from 'node:crypto';
import {
  ACTION_REPO_RE,
  JOB_RE,
  MAX_FINDINGS,
  MAX_FINDINGS_PER_FILE,
  MAX_SUBJECT_CHARS,
  MAX_USES,
  SUBJECT_RE,
} from './workflow-shapes.mjs';

/** Rules the server does not run: the screen says they are checked by the CLI only. */
export const SERVER_SKIPPED_RULES = Object.freeze([
  'npmrc-token',
  'secrets-exposure',
]);

const asMap = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

/**
 * The job part of a finding's key: the job id as the CLI writes it, `-` for none, and a digest for a key that is not a
 * job id (it could carry an expression or a secret's name; GitHub would not run such a job, but the file is there).
 */
export function jobPart(job) {
  if (job === null || job === undefined) return '-';
  return JOB_RE.test(job)
    ? job
    : `~${createHash('sha256').update(String(job)).digest('hex').slice(0, 16)}`;
}

/** The `uses:` a finding points at, looked up in the parsed data by job and step; null unless it has the plain shape. */
export function subjectOf(data, kind, job, step) {
  let uses;
  if (kind === 'action') {
    const steps = asMap(asMap(data)?.runs)?.steps;
    uses = Array.isArray(steps) ? asMap(steps[step])?.uses : undefined;
  } else {
    const j = asMap(asMap(asMap(data)?.jobs)?.[job]);
    uses =
      step === null || step === undefined
        ? j?.uses
        : Array.isArray(j?.steps)
          ? asMap(j.steps[step])?.uses
          : undefined;
  }
  return typeof uses === 'string' &&
    uses.length <= MAX_SUBJECT_CHARS &&
    SUBJECT_RE.test(uses)
    ? uses
    : null;
}

/**
 * The finding values that leave the thread for one file, and the `owner/repo` of its `uses:` (vendor hints).
 * Called by `checkFiles` while the parsed file is alive.
 */
function keepOf({ entry, data, findings: found }) {
  const findings = [];
  for (const f of found) {
    if (SERVER_SKIPPED_RULES.includes(f.rule)) continue;
    const part = jobPart(f.job);
    findings.push({
      key: findingKey([f.rule, entry.path, part, String(f.step ?? '-')]),
      rule: f.rule,
      severity: f.severity,
      path: entry.path,
      job: part,
      step: f.step ?? null,
      line: f.line,
      subject:
        f.rule === 'unpinned-action'
          ? subjectOf(data, entry.kind, f.job, f.step)
          : null,
    });
  }
  const uses = [];
  if (entry.kind === 'workflow')
    for (const u of extractUses(entry.text())) {
      const repo = u.split('/').slice(0, 2).join('/');
      if (ACTION_REPO_RE.test(repo) && !uses.includes(repo)) uses.push(repo);
    }
  return { findings, uses };
}

/** A file whose findings depend on other files: a workflow others can call, or one that calls a file of this repository by its full form. */
const dependsOnOthers = summary =>
  Boolean(summary?.callable || summary?.sameRepo?.length);

/**
 * Checks the files and returns `{ files: [{ path, ok }], findings, uses, callable }` (`callable`: paths of the files whose
 * findings depend on other files: workflows that others can call, and workflows that call a file of this repository by its
 * full form). `files` are `{ path, kind, text }`, `path` relative to the repository root (as the CLI shows it when run
 * from the root). A file that does not parse or cannot be analyzed is `ok: false` (the caller marks the run `partial` and
 * keeps that file's findings open). The check is the CLI's (`checkFiles`), one call, in this thread.
 */
export function scanWorkflowFiles({ files, isPrivate, hasYarnrcYml }) {
  const out = { files: [], findings: [], uses: [], callable: [] };
  const checked = checkFiles({
    entries: files.map(f => ({
      path: f.path,
      file: f.path,
      kind: f.kind,
      text: () => f.text,
    })),
    // the CLI's --public: GitHub said what the repository is on this run
    options: { public: !isPrivate },
    // as the CLI without a package.json: the package manager is unknown
    repo: { packageManager: null, hasYarnrcYml: Boolean(hasYarnrcYml) },
    keep: keepOf,
  });
  files.forEach((file, i) => {
    const r = checked[i];
    // callable: its findings depend on other files that may not be read: a workflow that another can call (its callers),
    // or one that calls a file of this repository by its full form (the callee)
    if (dependsOnOthers(r.summary)) out.callable.push(file.path);
    // A file with more findings than a repository can reasonably have, or past the total, is not kept (partial)
    if (
      !r.ok ||
      r.kept.findings.length > MAX_FINDINGS_PER_FILE ||
      out.findings.length + r.kept.findings.length > MAX_FINDINGS
    ) {
      out.files.push({ path: file.path, ok: false });
      return;
    }
    for (const repo of r.kept.uses)
      if (!out.uses.includes(repo) && out.uses.length < MAX_USES)
        out.uses.push(repo);
    out.findings.push(...r.kept.findings);
    out.files.push({ path: file.path, ok: true });
  });
  return out;
}
