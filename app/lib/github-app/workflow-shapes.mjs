// The shapes and limits of what the workflow check may store (ADR-0028 section 3), in one place for the scan thread
// (workflow-scan-core.mjs) and the parent that checks the thread's message again (workflow-scan.ts, workflow-hints.ts).
// No imports: the thread loads it as it is.

/** A GitHub job id; anything else is not stored (the column is null, and the key carries a digest instead). */
export const JOB_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
/** `owner/repo[/path]@ref` of a remote action; anything else (an expression, `docker://`, userinfo) is not stored. */
export const SUBJECT_RE =
  /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}(\/[A-Za-z0-9._/-]{1,200})?@[A-Za-z0-9._/-]{1,255}$/;
export const MAX_SUBJECT_CHARS = 512;
/** `owner/repo` of a `uses:` (lower case, as `extractUses` returns it). */
export const ACTION_REPO_RE = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}$/;
/** The digest that stands for a job key that is not a job id (`~` + 16 hex: never a job id itself). */
export const JOB_DIGEST_RE = /^~[0-9a-f]{16}$/;
export const MAX_PATH_CHARS = 512;
export const MAX_USES = 200;
/** Findings of one file beyond this make the file unread (`partial`): no repository writes thousands of rows. */
export const MAX_FINDINGS_PER_FILE = 200;
/** Findings of one check in all. */
export const MAX_FINDINGS = 2000;
