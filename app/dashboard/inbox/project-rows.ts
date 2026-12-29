/**
 * The overview's per-project table: one row per project with what needs action in it, most urgent first. Pure and
 * deterministic (no Prisma import: read from client components). Vendor incidents are not here: they belong to the
 * team, not to a project.
 */
import {
  isCovered,
  type ProjectCoverage,
} from '@/app/lib/supply-chain/coverage';
import type { ProjectCount, ProjectRef } from './api';
import { shownSeverity, type FindingItem, type WorkflowItem } from './model';

/** What a row asks for first; `clear` is a project with nothing to do. */
export type ProjectUrgency =
  'malicious' | 'vulnerable' | 'workflow' | 'workflowExisting' | 'clear';

const URGENCY_RANK: Record<ProjectUrgency, number> = {
  malicious: 0,
  vulnerable: 1,
  workflow: 2,
  workflowExisting: 3,
  clear: 4,
};

export interface ProjectRow {
  id: string;
  name: string;
  malicious: number;
  vulnerable: number;
  /** The highest copied severity (4 to 1) of the vulnerable versions: orders the rows, not shown (it can be stale). */
  vulnerableSeverity?: 1 | 2 | 3 | 4;
  /** Open workflow findings (high / critical) of the project, as far as they were read (see `workflowMore`). */
  workflow: number;
  /** The list of workflow findings was cut by the server: `workflow` is a lower bound ("n+"). */
  workflowMore: boolean;
  /** The workflow findings could not be read: `workflow` says nothing about this project. */
  workflowFailed: boolean;
  urgency: ProjectUrgency;
  /** Whether the project is really being checked; absent when the list or an older server did not say */
  coverage?: ProjectCoverage;
  /** How many packages are checked; null: no lockfile was read yet; absent when the server did not say */
  dependencyCount?: number | null;
  /**
   * High and critical workflow findings that were there when the check began (not in the inbox, not in `workflow`); null:
   * not being checked; absent when the server did not say
   */
  workflowExisting?: number | null;
}

/** The first category with something to do, in the order of the table (malicious, vulnerable, workflow: new, then existing). */
export function urgencyOf(counts: {
  malicious: number;
  vulnerable: number;
  workflow: number;
  workflowExisting?: number | null;
}): ProjectUrgency {
  if (counts.malicious > 0) return 'malicious';
  if (counts.vulnerable > 0) return 'vulnerable';
  if (counts.workflow > 0) return 'workflow';
  if (counts.workflowExisting) return 'workflowExisting';
  return 'clear';
}

/** The categories of a row other than its main one that still have something to do, in the order of the table. */
export function otherCategories(
  row: Pick<
    ProjectRow,
    'malicious' | 'vulnerable' | 'workflow' | 'workflowExisting' | 'urgency'
  >
): Exclude<ProjectUrgency, 'clear'>[] {
  return (
    ['malicious', 'vulnerable', 'workflow', 'workflowExisting'] as const
  ).filter(c => c !== row.urgency && (row[c] ?? 0) > 0);
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The rows: every project of `projects` (also those with nothing to do), and any project that has a finding but is
 * not in `projects` (the list failed or is stale: it is named from the findings that were read, else by its id).
 * Order: most urgent main category, then (vulnerable) the higher severity, then more items in it, then (nothing to do)
 * the ones that are not being checked, then name, then id.
 */
export function buildProjectRows(input: {
  projects: ProjectRef[] | null;
  byProject: ProjectCount[];
  workflow: WorkflowItem[];
  workflowTruncated: boolean;
  workflowFailed?: boolean;
  findings?: FindingItem[];
}): ProjectRow[] {
  const names = new Map<string, string>();
  for (const f of input.findings ?? []) names.set(f.project.id, f.project.name);
  for (const w of input.workflow) names.set(w.project.id, w.project.name);
  for (const p of input.projects ?? []) names.set(p.id, p.name);

  const rows = new Map<string, ProjectRow>();
  const row = (id: string): ProjectRow => {
    let r = rows.get(id);
    if (!r) {
      r = {
        id,
        name: names.get(id) ?? id,
        malicious: 0,
        vulnerable: 0,
        workflow: 0,
        workflowMore: input.workflowTruncated,
        workflowFailed: input.workflowFailed ?? false,
        urgency: 'clear',
      };
      rows.set(id, r);
    }
    return r;
  };
  for (const p of input.projects ?? []) {
    const r = row(p.id);
    if (p.coverage) r.coverage = p.coverage;
    if (p.dependencyCount !== undefined) r.dependencyCount = p.dependencyCount;
    if (p.workflowExisting !== undefined)
      r.workflowExisting = p.workflowExisting;
  }
  for (const c of input.byProject) {
    const r = row(c.projectId);
    r.malicious = c.malicious;
    r.vulnerable = c.vulnerable;
    const top = shownSeverity(c.vulnerableSeverity);
    if (top !== null && c.vulnerable > 0) r.vulnerableSeverity = top;
  }
  for (const w of input.workflow) row(w.project.id).workflow += 1;

  const list = [...rows.values()];
  for (const r of list) r.urgency = urgencyOf(r);
  return list.sort(
    (a, b) =>
      URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency] ||
      (a.urgency === 'vulnerable'
        ? (b.vulnerableSeverity ?? 0) - (a.vulnerableSeverity ?? 0)
        : 0) ||
      // a project nobody looks at comes before the ones with nothing to do
      (a.urgency === 'clear'
        ? Number(isCovered(a.coverage)) - Number(isCovered(b.coverage))
        : (b[a.urgency] ?? 0) - (a[a.urgency] ?? 0)) ||
      cmp(a.name, b.name) ||
      cmp(a.id, b.id)
  );
}

/**
 * Per-project counts taken from the findings that were read, for a server that does not send `byProject`. Same rule
 * as the server's counts: a withdrawn advisory is not counted; malicious ones count until acknowledged, vulnerable
 * ones while open. A lower bound when the list was cut.
 */
export function countByProject(findings: FindingItem[]): ProjectCount[] {
  const by = new Map<string, ProjectCount>();
  for (const f of findings) {
    if (f.advisory.withdrawn) continue;
    if (f.isMalicious ? f.acknowledgedAt !== null : f.resolvedAt !== null)
      continue;
    let c = by.get(f.project.id);
    if (!c)
      by.set(
        f.project.id,
        (c = { projectId: f.project.id, malicious: 0, vulnerable: 0 })
      );
    c[f.isMalicious ? 'malicious' : 'vulnerable'] += 1;
  }
  return [...by.values()];
}

/**
 * The row cannot say "nothing to do": its CI setup was not read (failed), not read completely (cut), or is not looked at
 * (the workflow check is off, or the project is checked from CI).
 */
export const workflowUnchecked = (row: ProjectRow): boolean =>
  row.workflowFailed ||
  row.workflowMore ||
  row.coverage?.workflowChecked === false;
