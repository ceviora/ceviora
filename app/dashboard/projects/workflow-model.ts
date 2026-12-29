/**
 * Wire shape and reader of GET /api/supply-chain/projects/[id]/workflow (ADR-0028 section 5). The shapes come from
 * app/lib/github/workflow-findings.ts (types only: dates are ISO strings). No Prisma import: read from client code.
 * The vocabulary (severities, states) is that of app/lib/github-app/sync-status.ts, checked with its Zod schemas.
 *
 * What the reader decides: a state that is not one of ours reads as `error`, never as a complete check, and a
 * finding of an unexpected shape makes the whole answer an error (a screen that dropped it would look cleaner than
 * the truth).
 */
import type { ProjectWorkflowView } from '@/app/lib/github/workflow-findings';
import {
  InstallationStateSchema,
  WorkflowScanStatusSchema,
  WorkflowSeveritySchema,
  isCompleteWorkflowScan,
} from '@/app/lib/github-app/sync-status';
import { isObject, type Wire } from '../_shared/http';

export type ProjectWorkflow = Wire<ProjectWorkflowView>;
export type WorkflowFindingItem = ProjectWorkflow['findings'][number];

const SCREEN_STATES = [
  'stopped',
  'no-repository',
  'repository-off',
  'not-enabled',
] as const;

const obj = (v: unknown): Record<string, unknown> | null =>
  isObject(v) ? v : null;
const isStr = (v: unknown): v is string => typeof v === 'string';
const strOrNull = (v: unknown): string | null => (isStr(v) ? v : null);
const intOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) ? v : null;

export function readFinding(raw: unknown): WorkflowFindingItem | null {
  const f = obj(raw);
  const severity = WorkflowSeveritySchema.safeParse(f?.['severity']);
  if (
    !f ||
    !severity.success ||
    !isStr(f['id']) ||
    !isStr(f['rule']) ||
    !isStr(f['title']) ||
    !isStr(f['path']) ||
    !isStr(f['openedAt'])
  )
    return null;
  return {
    id: f['id'],
    rule: f['rule'],
    title: f['title'],
    fix: strOrNull(f['fix']),
    severity: severity.data,
    path: f['path'],
    job: strOrNull(f['job']),
    step: intOrNull(f['step']),
    line: intOrNull(f['line']),
    href: githubHref(f['href']),
    openedAt: f['openedAt'],
  };
}

/** A link the screen may follow: only https://github.com/…, as the server builds it (checked again where it is shown). */
export function githubHref(value: unknown): string | null {
  if (!isStr(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      url.hostname === 'github.com' &&
      url.port === '' &&
      url.username === '' &&
      url.password === ''
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function readState(value: unknown): ProjectWorkflow['state'] {
  const screen = SCREEN_STATES.find(s => s === value);
  if (screen) return screen;
  const scan = WorkflowScanStatusSchema.safeParse(value);
  return scan.success ? scan.data : 'error';
}

export function readProjectWorkflow(
  body: unknown
): ProjectWorkflow | undefined {
  const w = obj(obj(body)?.['workflow']);
  if (!w || !Array.isArray(w['findings'])) return undefined;
  const findings: WorkflowFindingItem[] = [];
  for (const raw of w['findings']) {
    const f = readFinding(raw);
    if (!f) return undefined;
    findings.push(f);
  }
  const repo = obj(w['repository']);
  const installation = InstallationStateSchema.safeParse(w['installation']);
  const cliOnly = Array.isArray(w['cliOnly'])
    ? w['cliOnly']
        .map(obj)
        .filter(
          (r): r is Record<string, unknown> =>
            r !== null && isStr(r['id']) && isStr(r['title'])
        )
        .map(r => ({ id: r['id'] as string, title: r['title'] as string }))
    : [];
  return {
    state: readState(w['state']),
    repository:
      repo && isStr(repo['fullName']) ? { fullName: repo['fullName'] } : null,
    installation: installation.success ? installation.data : null,
    lastScanAt: strOrNull(w['lastScanAt']),
    lineMayShift: w['lineMayShift'] === true,
    findings,
    truncated: w['truncated'] === true,
    cliOnly,
  };
}

/** Only these two mean every file was read and checked (the one rule of sync-status.ts). */
export const isCompleteState = (state: ProjectWorkflow['state']): boolean =>
  isCompleteWorkflowScan(state);
