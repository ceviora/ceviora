/**
 * Wire shape and reader of GET /api/supply-chain/projects/[id]/history (ADR-0023 section 5, "History"). Types only from
 * the server module (dates are ISO strings): no Prisma import, read from client code. An answer of an unexpected shape
 * is an error, never an empty history.
 */
import type {
  HistoryActor,
  HistoryAdvisory,
  HistoryItem as ServerItem,
} from '@/app/lib/supply-chain/finding-history';
import { isObject } from '../_shared/http';

export type { HistoryActor };
export type HistoryItem = Omit<
  ServerItem,
  | 'firstSeenAt'
  | 'openedAt'
  | 'resolvedAt'
  | 'acknowledgedAt'
  | 'recurred'
  | 'acknowledgerUnlinked'
> & {
  /** The row is a closed period of a finding that opened again (absent: the current state). */
  recurred?: boolean;
  /** Confirmed, and the link to the person is gone (absent: the person is known, or the user was deleted). */
  acknowledgerUnlinked?: boolean;
  firstSeenAt: string;
  openedAt: string;
  resolvedAt: string;
  acknowledgedAt: string | null;
};
export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrOrNull = (v: unknown): v is string | null => v === null || isStr(v);

function readActor(raw: unknown): HistoryActor | null | undefined {
  if (raw === null) return null;
  if (!isObject(raw)) return undefined;
  if (raw['kind'] === 'deleted') return { kind: 'deleted' };
  if (typeof raw['former'] !== 'boolean') return undefined;
  if (raw['kind'] === 'unnamed')
    return { kind: 'unnamed', former: raw['former'] };
  if (raw['kind'] === 'named' && isStr(raw['name']))
    return { kind: 'named', name: raw['name'], former: raw['former'] };
  return undefined;
}

function readAdvisory(raw: unknown): HistoryAdvisory | null {
  if (
    !isObject(raw) ||
    !isStr(raw['id']) ||
    !isStrOrNull(raw['summary']) ||
    typeof raw['withdrawn'] !== 'boolean' ||
    typeof raw['isMalicious'] !== 'boolean'
  )
    return null;
  return {
    id: raw['id'],
    summary: raw['summary'],
    withdrawn: raw['withdrawn'],
    isMalicious: raw['isMalicious'],
  };
}

function readItem(raw: unknown): HistoryItem | null {
  if (
    !isObject(raw) ||
    !isStr(raw['id']) ||
    !isStr(raw['ecosystem']) ||
    !isStr(raw['name']) ||
    !isStr(raw['version']) ||
    !isStr(raw['firstSeenAt']) ||
    !isStr(raw['openedAt']) ||
    !isStr(raw['resolvedAt']) ||
    typeof raw['isMalicious'] !== 'boolean' ||
    !isStrOrNull(raw['acknowledgedAt']) ||
    (raw['recurred'] !== undefined && typeof raw['recurred'] !== 'boolean') ||
    (raw['acknowledgerUnlinked'] !== undefined &&
      typeof raw['acknowledgerUnlinked'] !== 'boolean') ||
    typeof raw['advisoryCount'] !== 'number' ||
    !Number.isInteger(raw['advisoryCount']) ||
    !Array.isArray(raw['advisories'])
  )
    return null;
  const acknowledgedBy = readActor(raw['acknowledgedBy']);
  if (acknowledgedBy === undefined) return null;
  const advisories = raw['advisories'].map(readAdvisory);
  if (advisories.some(a => a === null)) return null;
  return {
    id: raw['id'],
    ecosystem: raw['ecosystem'],
    name: raw['name'],
    version: raw['version'],
    firstSeenAt: raw['firstSeenAt'],
    openedAt: raw['openedAt'],
    resolvedAt: raw['resolvedAt'],
    isMalicious: raw['isMalicious'],
    ...(raw['recurred'] === true ? { recurred: true } : {}),
    ...(raw['acknowledgerUnlinked'] === true
      ? { acknowledgerUnlinked: true }
      : {}),
    acknowledgedAt: raw['acknowledgedAt'],
    acknowledgedBy,
    advisoryCount: raw['advisoryCount'],
    advisories: advisories as HistoryAdvisory[],
  };
}

/** The page, or undefined when any part of the body is not of the shape the server promises. */
export function readHistoryPage(body: unknown): HistoryPage | undefined {
  if (
    !isObject(body) ||
    !Array.isArray(body['items']) ||
    !isStrOrNull(body['nextCursor'])
  )
    return undefined;
  const items = body['items'].map(readItem);
  if (items.some(i => i === null)) return undefined;
  return { items: items as HistoryItem[], nextCursor: body['nextCursor'] };
}
