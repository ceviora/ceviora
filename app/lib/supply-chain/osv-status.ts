/**
 * What the admin OSV screen may show of the sync, and the freshness rules shared with the CI check. No Prisma import:
 * the screen (a client component) takes the response type from here.
 */
import { intEnv } from '@/lib/config/int-env';
import { DEFAULT_STALE_AFTER_MS } from './check-service';

/** `SUPPLY_CHAIN_STALE_AFTER_MS` (default 2 h): how old the mirror may be before a verdict says `stale`. */
export function staleAfterMs(): number {
  return intEnv({
    name: 'SUPPLY_CHAIN_STALE_AFTER_MS',
    min: 1,
    fallback: DEFAULT_STALE_AFTER_MS,
  });
}

/**
 * The texts `osv-sync.ts` and `osv-source.ts` write into `osv_sync_runs.error` themselves. Anything else is the message
 * of an exception (a connection error carries a host and a port: CWE-209) and is not shown to an admin.
 */
const KNOWN_SYNC_ERRORS: readonly RegExp[] = [
  /^abandoned \(worker stopped\)$/,
  /^run [0-9a-f-]{36} in progress$/,
  /^\d{1,9} record\(s\) will be fetched again next run$/,
  /^(modified_id\.csv: )?HTTP \d{3}$/,
  /^response larger than \d{1,12} bytes$/,
  /^the index has no valid line$/,
  /^the index has \d{1,9} unreadable line\(s\) out of \d{1,9}$/,
  /^index has \d{1,9} records, \d{1,9} are stored: refusing a shrunken index$/,
  /^invalid ecosystem$/,
  /^invalid OSV id$/,
  /^not JSON$/,
];

/** `error` is the known text, or null; `redacted` is true when there was one that is withheld. */
export function publicSyncError(raw: string | null): {
  error: string | null;
  redacted: boolean;
} {
  if (raw === null) return { error: null, redacted: false };
  return KNOWN_SYNC_ERRORS.some(pattern => pattern.test(raw))
    ? { error: raw, redacted: false }
    : { error: null, redacted: true };
}

export interface OsvRunView {
  id: string;
  ecosystem: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  advisoryCount: number;
  skippedCount: number;
  error: string | null;
  /** The run has an error text that is not one of the known ones (withheld; the server log has the cause). */
  errorRedacted: boolean;
  rematchedAt: string | null;
}

export interface OsvStatusResponse {
  staleAfterMs: number;
  ecosystems: {
    ecosystem: string;
    dataSyncedAt: string | null;
    /** No succeeded run yet, or the last one is older than `staleAfterMs`. */
    stale: boolean;
  }[];
  runs: OsvRunView[];
}
