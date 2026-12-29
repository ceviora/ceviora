/**
 * Types and pure rules of the inbox: one list of what needs action, whatever pillar it came from (ADR-0023 pillar 1
 * findings, ADR-0024 pillar 2 vendor incidents). No Prisma import: this file is read from client components.
 */
import type { InboxWorkflowFinding } from '@/app/lib/github/workflow-findings';
import type { Wire } from '../_shared/http';
import type { IncidentItem } from '../vendors/model';

/** Wire shape of GET /api/teams/[teamId]/findings (dates are ISO strings). */
export interface FindingItem {
  id: string;
  ecosystem: string;
  name: string;
  version: string;
  isMalicious: boolean;
  openedAt: string;
  firstSeenAt: string;
  /** The version left every lockfile of the project (a malicious one stays listed until acknowledged). */
  resolvedAt: string | null;
  /** A member confirmed the response (for a malicious version: the secrets were revoked). */
  acknowledgedAt: string | null;
  project: { id: string; name: string; slug: string };
  /** The head row's advisory (the most urgent of the version). */
  advisory: {
    id: string;
    summary: string | null;
    withdrawn: boolean;
  };
  /** Advisories folded into this version (absent in an answer of an older server: the one in `advisory`). */
  advisoryCount?: number;
  /** The head first, at most 50 (absent in an answer of an older server). */
  advisories?: Array<{
    id: string;
    summary: string | null;
    withdrawn: boolean;
    isMalicious: boolean;
    /** 4 Critical to 1 Low; null or absent when unknown (absent in an answer of an older server). */
    severity?: number | null;
    /** `ghsa`: the GitHub label. `cvss`: computed by Ceviora from the advisory's newest CVSS vector. */
    severitySource?: 'ghsa' | 'cvss' | null;
    /** CVSS vectors with the base score Ceviora computed, one per version (absent in an answer of an older server). */
    cvss?: Array<{ version: string; vector: string; baseScore: number }>;
  }>;
  /** How the version came into the project (absent when it is not in the lockfile shown, and from an older server). */
  dependency?: {
    relation: 'direct' | 'transitive' | 'unknown';
    /** The direct dependencies it comes from (absent when not recorded; no name: only through what is not checked). */
    via?: { names: string[]; more: boolean };
  };
}

/**
 * The advisories of a finding item and how many there are. An answer of an older server has no list: the one advisory
 * of the item.
 */
export function findingAdvisories(f: FindingItem): {
  advisories: NonNullable<FindingItem['advisories']>;
  count: number;
} {
  const advisories = f.advisories ?? [
    { ...f.advisory, isMalicious: f.isMalicious },
  ];
  return { advisories, count: f.advisoryCount ?? advisories.length };
}

/** The message of "what to do" for a finding item: withdrawn, removed (malicious, left the lockfiles), malicious, vulnerable. */
export function findingTodoKey(
  item: Extract<InboxItem, { kind: 'finding' }>
): 'todoWithdrawn' | 'removed' | 'todoMalicious' | 'todoVulnerable' {
  if (category(item) === 'withdrawn') return 'todoWithdrawn';
  if (!item.finding.isMalicious) return 'todoVulnerable';
  return item.finding.resolvedAt ? 'removed' : 'todoMalicious';
}

/** What a finding item is: a version of a project (the list folds the advisories of one version into one item). */
export const findingGroupKey = (f: FindingItem): string =>
  JSON.stringify([f.project.id, f.ecosystem, f.name, f.version]);

/**
 * Wire shape of GET /api/teams/[teamId]/workflow-findings (ADR-0028 section 5): a high or critical finding of the
 * workflow check that appeared after the install and is still open. It closes itself when a check no longer finds it,
 * so there is nothing to acknowledge.
 */
export type WorkflowItem = Wire<InboxWorkflowFinding>;

export type InboxItem =
  | { kind: 'finding'; key: string; at: string; finding: FindingItem }
  | { kind: 'incident'; key: string; at: string; incident: IncidentItem }
  | { kind: 'workflow'; key: string; at: string; workflow: WorkflowItem };

/** What an item is. Used for the label, the colour, the counts and `data-kind`; the order comes from RANK. */
export type Category =
  | 'malicious'
  | 'vendorConfirmed'
  | 'vulnerable'
  | 'workflow'
  | 'vendorSuspected'
  | 'withdrawn';

/**
 * How urgent each category is (smaller first):
 * a malicious version was installed — secrets in that environment may already be gone;
 * a confirmed breach at a vendor the team uses; a known vulnerable version; a suspected vendor breach (from news);
 * last, a finding whose advisory was withdrawn (nothing to do; the next re-match closes it).
 * A workflow finding (ADR-0028 section 5) comes after the dependency findings and before the suspected vendor breaches:
 * 2.5 leaves the other ranks as they are.
 */
export const RANK: Record<Category, number> = {
  malicious: 0,
  vendorConfirmed: 1,
  vulnerable: 2,
  workflow: 2.5,
  vendorSuspected: 3,
  withdrawn: 4,
};

export function category(item: InboxItem): Category {
  if (item.kind === 'workflow') return 'workflow';
  if (item.kind === 'finding') {
    if (item.finding.advisory.withdrawn) return 'withdrawn';
    return item.finding.isMalicious ? 'malicious' : 'vulnerable';
  }
  return item.incident.confidence === 'confirmed'
    ? 'vendorConfirmed'
    : 'vendorSuspected';
}

/** An incident needs action while the team has a notice for it that nobody acknowledged. */
export const isOpenIncident = (incident: IncidentItem): boolean =>
  !!incident.notice && !incident.notice.acknowledgedAt;

/**
 * Only a malicious finding whose version left the lockfiles (resolved) is acknowledged by hand (ADR-0023 §5): while it
 * is installed, an acknowledgement would not cover later installs. A vulnerable one closes itself when the version
 * changes.
 */
export const canAcknowledgeFinding = (finding: FindingItem): boolean =>
  finding.isMalicious &&
  !finding.advisory.withdrawn &&
  finding.resolvedAt !== null &&
  finding.acknowledgedAt === null;

/** Done: acknowledged (incident or finding). Done items are listed only with "show acknowledged", after the rest. */
export const isDone = (item: InboxItem): boolean =>
  item.kind === 'workflow'
    ? false // the list holds only open findings; one that is fixed leaves it at the next check
    : item.kind === 'incident'
      ? !isOpenIncident(item.incident)
      : item.finding.acknowledgedAt !== null;

const time = (iso: string) => {
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
};

/** Within the workflow kind the more serious finding comes first (critical, then high); other kinds are all 0. */
const workflowSeverityRank = (item: InboxItem): number =>
  item.kind === 'workflow'
    ? item.workflow.severity === 'critical'
      ? 0
      : 1
    : 0;

/**
 * The severity of a finding item: the highest current rank of its listed advisories that are neither withdrawn nor
 * malicious (the server picks the head by the copied rank, which can be older than the advisory's).
 */
export const headSeverity = (f: FindingItem): 1 | 2 | 3 | 4 | null => {
  let top: 1 | 2 | 3 | 4 | null = null;
  for (const a of findingAdvisories(f).advisories) {
    if (a.withdrawn || a.isMalicious) continue;
    const s = shownSeverity(a.severity);
    if (s !== null && (top === null || s > top)) top = s;
  }
  return top;
};

/**
 * Within the vulnerable category the more severe version comes first, then unknown (ADR-0023 section 5): the head
 * advisory's rank, 4 to 1 kept and anything else 0. Other items are all 0.
 */
export const findingSeverityRank = (item: InboxItem): number =>
  item.kind === 'finding' && category(item) === 'vulnerable'
    ? (headSeverity(item.finding) ?? 0)
    : 0;

/**
 * The inbox: findings and incidents that need action, most urgent first (a vulnerable version by severity), then newest, then by key (a stable order
 * for the same input). Acknowledged items are left out unless `includeDone`, and then come last. An incident without
 * a notice of the team is never listed.
 */
export function buildInbox(
  findings: FindingItem[],
  incidents: IncidentItem[],
  options: { includeDone?: boolean; workflow?: WorkflowItem[] } = {}
): InboxItem[] {
  const items: InboxItem[] = [
    ...(options.workflow ?? []).map(workflow => ({
      kind: 'workflow' as const,
      key: `workflow:${workflow.id}`,
      at: workflow.openedAt,
      workflow,
    })),
    ...findings.map(finding => ({
      kind: 'finding' as const,
      key: `finding:${finding.id}`,
      at: finding.openedAt,
      finding,
    })),
    ...incidents
      .filter(incident => incident.notice)
      .map(incident => ({
        kind: 'incident' as const,
        key: `incident:${incident.id}`,
        at: incident.publishedAt,
        incident,
      })),
  ].filter(item => options.includeDone || !isDone(item));
  return items.sort(
    (a, b) =>
      Number(isDone(a)) - Number(isDone(b)) ||
      RANK[category(a)] - RANK[category(b)] ||
      workflowSeverityRank(a) - workflowSeverityRank(b) ||
      findingSeverityRank(b) - findingSeverityRank(a) ||
      time(b.at) - time(a.at) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

export type InboxCounts = Record<
  Exclude<Category, 'withdrawn' | 'workflow'>,
  number
> & {
  total: number;
  /** Workflow findings that need action; present only when there are some (they are part of `total`). */
  workflow?: number;
};

/**
 * Counts of the items that need action (done and withdrawn are not counted). `findingCounts` from the server replaces
 * the counts of findings taken from the list, which the server cuts at its limit (CRO-1).
 */
export function countInbox(
  items: InboxItem[],
  findingCounts?: { malicious: number; vulnerable: number }
): InboxCounts {
  const counts = {
    malicious: 0,
    vulnerable: 0,
    vendorConfirmed: 0,
    vendorSuspected: 0,
  };
  let workflow = 0;
  for (const item of items) {
    if (isDone(item)) continue;
    const c = category(item);
    if (c === 'workflow') workflow += 1;
    else if (c !== 'withdrawn') counts[c] += 1;
  }
  if (findingCounts) {
    counts.malicious = findingCounts.malicious;
    counts.vulnerable = findingCounts.vulnerable;
  }
  return {
    ...counts,
    ...(workflow > 0 ? { workflow } : {}),
    total:
      counts.malicious +
      counts.vulnerable +
      counts.vendorConfirmed +
      counts.vendorSuspected +
      workflow,
  };
}

/**
 * The public page of an advisory on osv.dev, or null when the id has characters an OSV id never has (the id comes
 * from mirrored data, so it is checked before it becomes part of a URL).
 */
export function advisoryHref(id: string): string | null {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)
    ? `https://osv.dev/vulnerability/${encodeURIComponent(id)}`
    : null;
}

/** A severity rank the screens show: 4 to 1; anything else is unknown (null). */
export const shownSeverity = (rank: unknown): 1 | 2 | 3 | 4 | null =>
  rank === 1 || rank === 2 || rank === 3 || rank === 4 ? rank : null;
