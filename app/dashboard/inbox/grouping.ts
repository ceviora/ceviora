/**
 * What the inbox does with a long list on the screen: one card for the same vulnerable version in several projects, and
 * the filter by kind. Pure; the order of the list is kept.
 */
import {
  category,
  findingAdvisories,
  headSeverity,
  isDone,
  type FindingItem,
  type InboxItem,
} from './model';

export type GroupedItem = InboxItem & {
  /** The same version with the same advisories in other projects (in the order of the list); absent when there is none */
  also?: FindingItem[];
};

/** Only what is handled the same way in every project: an open, vulnerable version. A malicious one is acknowledged per project. */
const groupKey = (item: InboxItem): string | null =>
  item.kind === 'finding' && category(item) === 'vulnerable' && !isDone(item)
    ? JSON.stringify([
        item.finding.ecosystem,
        item.finding.name,
        item.finding.version,
        findingAdvisories(item.finding).count,
        findingAdvisories(item.finding)
          .advisories.map(a => a.id)
          .sort(),
      ])
    : null;

export function groupItems(items: InboxItem[]): GroupedItem[] {
  const heads = new Map<string, GroupedItem>();
  const out: GroupedItem[] = [];
  for (const item of items) {
    const key = groupKey(item);
    const head = key === null ? undefined : heads.get(key);
    if (head && item.kind === 'finding') {
      head.also = [...(head.also ?? []), item.finding];
      continue;
    }
    const card: GroupedItem = { ...item };
    if (key !== null) heads.set(key, card);
    out.push(card);
  }
  return out;
}

export const INBOX_FILTERS = [
  'all',
  'urgent',
  'malicious',
  'vulnerable',
  'workflow',
  'vendor',
] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

/** A value from the address bar; anything else shows everything. */
export const readFilter = (raw: string | null | undefined): InboxFilter =>
  INBOX_FILTERS.find(f => f === raw) ?? 'all';

/** Urgent: a compromised version, a confirmed vendor breach, a critical / high vulnerable version, a workflow finding (all are high or critical). */
const isUrgent = (item: InboxItem): boolean => {
  const c = category(item);
  if (c === 'malicious' || c === 'vendorConfirmed' || c === 'workflow')
    return true;
  return (
    item.kind === 'finding' &&
    c === 'vulnerable' &&
    (headSeverity(item.finding) ?? 0) >= 3
  );
};

export function matchesFilter(item: InboxItem, filter: InboxFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'urgent':
      return isUrgent(item);
    case 'vendor':
      return item.kind === 'incident';
    default:
      return category(item) === filter;
  }
}
