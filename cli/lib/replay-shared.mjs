// Constants and tiny pure helpers shared by the collector and the card of ceviora-replay. No I/O and no dependency (the
// one import is the CLI's own character set, itself without imports), so the card does not import the collector (and
// neither imports the other's YAML or HTTP code through this file).

import { UNSAFE_CLASS, logLine } from './unsafe-chars.mjs';

/** A workflow file path as GitHub reports it. One definition for the endpoint allowlist, the collector and the card. */
export const WORKFLOW_PATH_BODY = '\\.github/workflows/[A-Za-z0-9_.-]+\\.ya?ml';
export const WORKFLOW_PATH = new RegExp(`^${WORKFLOW_PATH_BODY}$`);
export const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

export const SHA40 = /^[0-9a-f]{40}$/;
/** How deep a reusable workflow may call another (the collector fetches this deep, the analysis expands this deep). */
export const MAX_REUSABLE_DEPTH = 4;
/** Runs are listed from this many days before the incident starts: a re-run in the window keeps its old created_at. */
export const LOOKBACK_DAYS = 30;
export const MAX_PERIOD_DAYS = 400;
export const DAY_MS = 86_400_000;

/**
 * The unsafe characters of unsafe-chars.mjs other than a newline: control characters could move the cursor or hide text
 * in a terminal, and bidi, zero-width and other format characters could reorder or hide it (TDA-4b). Removed, not
 * replaced: the outer net only. Removing can join what was apart (`#` U+200B `#[` becomes `##[`), and it keeps a
 * newline that a value brought in, so the lines a value fills go through `logLine` first (SEC-1, TPA-1).
 */
export const CONTROL_CHARS = new RegExp(`(?!\\n)[${UNSAFE_CLASS}]`, 'gu');
export const stripControl = value => String(value).replace(CONTROL_CHARS, '');

/**
 * Text for a terminal or a CI log, line by line: every line through `logLine` (unsafe characters become spaces, a
 * runner's `##[` / `##vso[` and leading `::` are broken), the newlines kept. For a whole message whose values can not be
 * told apart from its lines (the writers of ceviora-replay); a value that must stay on its line goes through `logLine`
 * before it is joined (SEC-1, TPA-1).
 */
export const safeLines = value =>
  String(value).split('\n').map(logLine).join('\n');

/** A fork's plain pull_request run gets no secrets in a public repository. Elsewhere that is a setting: not assumed. */
export const isPublicForkPullRequest = (run, visibility) =>
  run.fork === true && run.event === 'pull_request' && visibility === 'public';

/**
 * Did the run overlap [startMs, endMs]? From its creation (the first attempt) to its last update: a re-run changes
 * `run_started_at` to the latest attempt's time, so that cannot be the start of a run that has several attempts.
 */
export function overlaps(run, startMs, endMs) {
  const from = Date.parse(run.createdAt);
  const to = Date.parse(run.updatedAt ?? run.createdAt);
  return from <= endMs && Math.max(to, from) >= startMs;
}
