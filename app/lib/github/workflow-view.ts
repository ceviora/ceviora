/**
 * Pure rules of how a workflow finding is shown (ADR-0028 sections 3 and 5): the text of a rule from its id, the
 * link to the line on GitHub, and what each state of the check may be called. No database and no Prisma import.
 *
 * The database keeps only the rule id, the place and the key. The title and the way to fix it come from `RULES` of the
 * CLI (`cli/lib/workflow-rules.mjs`), which is the one place that text lives. The file content, expressions and secret
 * names are not stored and never appear in an answer.
 */
import { RULES } from '../../../cli/lib/workflow-rules.mjs';
import {
  WorkflowSeveritySchema,
  isCompleteWorkflowScan,
  readWorkflowScanStatus,
  type WorkflowScanStatus,
  type WorkflowSeverity,
} from '@/app/lib/github-app/sync-status';

// The vocabulary (severities, states, "complete") lives in sync-status.ts; the server and the screens read the same one
export {
  WorkflowSeveritySchema,
  readWorkflowScanStatus,
  type WorkflowSeverity,
};
export const isCompleteScan = isCompleteWorkflowScan;

/** The severities the inbox shows. */
export const INBOX_SEVERITIES = ['high', 'critical'] as const;

/**
 * Rules that only the CLI (`ceviora-workflows`) runs: the server neither reads `.npmrc` nor keeps the names of
 * secrets (ADR-0028 section 1 and User decision 1). The screen says so, so that "no finding" is not read as "checked".
 */
export const CLI_ONLY_RULES = ['secrets-exposure', 'npmrc-token'] as const;

interface RuleText {
  title: string;
  fix: string;
}

const RULE_TEXT = RULES as Record<string, Partial<RuleText> | undefined>;

/** The CLI's title and fix for a rule id; a rule this version does not know is shown by its id, without a fix. */
export function ruleText(rule: string): { title: string; fix: string | null } {
  const known = Object.hasOwn(RULE_TEXT, rule) ? RULE_TEXT[rule] : undefined;
  return {
    title: known?.title ?? rule,
    fix: known?.fix ?? null,
  };
}

export const cliOnlyRules = (): { id: string; title: string }[] =>
  CLI_ONLY_RULES.map(id => ({ id, title: ruleText(id).title }));

const FULL_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40,64}$/;

/**
 * `https://github.com/<fullName>/blob/<sha>/<path>#L<line>`, or null when a part does not have the form it must (the
 * values come from the database, but a link is built only from values that look right). The path is encoded segment
 * by segment, so a `#`, `?` or `..` in a name cannot change where the link goes.
 */
export function workflowBlobUrl(
  fullName: string,
  sha: string | null,
  path: string,
  line: number | null
): string | null {
  if (!sha || !SHA.test(sha) || !FULL_NAME.test(fullName)) return null;
  const segments = path.split('/');
  if (segments.some(s => s === '' || s === '.' || s === '..')) return null;
  const anchor =
    line !== null && Number.isSafeInteger(line) && line > 0 ? `#L${line}` : '';
  return `https://github.com/${fullName}/blob/${sha}/${segments.map(encodeURIComponent).join('/')}${anchor}`;
}

/** Line numbers come from the commit of the last complete read; after a partial one they may have moved. */
export const lineMayShift = (status: WorkflowScanStatus): boolean =>
  status === 'partial';

/** The state of the check as the project screen shows it. */
export type WorkflowScreenState =
  | 'stopped'
  | 'no-repository'
  | 'repository-off'
  | 'not-enabled'
  | WorkflowScanStatus;
