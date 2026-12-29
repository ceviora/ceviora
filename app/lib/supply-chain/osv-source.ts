/**
 * Download of OSV data for the local mirror (ADR-0023). One fixed host, no redirects, a timeout and a size limit on
 * every response; ids are validated before they are put into a URL. The index is checked strictly: a changed format or
 * an empty answer fails the run instead of looking like "nothing new".
 */
import { readLimitedResponse } from '@/lib/http/read-limited-response';
import { OSV_ID } from './osv-record';

export const OSV_BUCKET = 'https://osv-vulnerabilities.storage.googleapis.com';

const ECOSYSTEM = /^[A-Za-z0-9._-]{1,32}$/;
// Strict RFC 3339 in UTC as OSV writes it (fractional seconds optional)
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
/** Share of index lines that may be unreadable before the index as a whole is distrusted. */
const MAX_INVALID_SHARE = 0.01;

export interface ModifiedEntry {
  modified: Date;
  id: string;
}

/** A failure that will not go away by asking again (too large, not JSON, a 4xx): the record is invalid data. */
export class PermanentFetchError extends Error {}

export interface OsvSource {
  /** Every record of the ecosystem in the index, oldest first. */
  listIndex(ecosystem: string): Promise<ModifiedEntry[]>;
  /**
   * The record, or null when it is not there (yet). Throws PermanentFetchError for a record that cannot be used.
   * `modified` is its time in the index: with it, a record that changed is not answered from an old cached copy.
   */
  fetchRecord(
    ecosystem: string,
    id: string,
    modified?: Date
  ): Promise<unknown | null>;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

async function readLimited(response: Response, limit: number): Promise<string> {
  const bytes = await readLimitedResponse(
    response,
    limit,
    () => new PermanentFetchError(`response larger than ${limit} bytes`)
  );
  return new TextDecoder().decode(bytes);
}

/**
 * Parses `modified_id.csv` (`<RFC 3339 time>,<id>` per line). Throws when the content does not look like the index
 * any more (no valid line, or too many unreadable ones), so a format change fails the run.
 */
export function parseIndex(
  csv: string,
  now: Date = new Date()
): ModifiedEntry[] {
  const entries: ModifiedEntry[] = [];
  let invalid = 0;
  for (const raw of csv.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const comma = line.indexOf(',');
    const time = comma > 0 ? line.slice(0, comma) : '';
    const id = comma > 0 ? line.slice(comma + 1) : '';
    const modified = RFC3339.test(time) ? new Date(time) : null;
    if (
      !modified ||
      Number.isNaN(modified.getTime()) ||
      !OSV_ID.test(id) ||
      modified.getTime() > now.getTime() + FUTURE_SKEW_MS
    ) {
      invalid += 1;
      continue;
    }
    entries.push({ modified, id });
  }
  if (entries.length === 0) throw new Error('the index has no valid line');
  if (invalid / (entries.length + invalid) > MAX_INVALID_SHARE) {
    throw new Error(
      `the index has ${invalid} unreadable line(s) out of ${entries.length + invalid}`
    );
  }
  return entries.sort(
    (a, b) =>
      a.modified.getTime() - b.modified.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** Names the software to the operator of the bucket; nothing about the instance or who runs it. */
const USER_AGENT = 'Ceviora-OSV-Sync';

/**
 * The bucket serves everything with `max-age=3600`, so the same URL can answer with a copy that is up to an hour old,
 * and a request header does not avoid that. `now` (epoch ms) makes the URL of the index new on every read; a record gets
 * its `modified` time from the index, so a version added to an existing record is read at once, and the same state keeps
 * the same URL. The last index is kept per ecosystem and asked for with `If-None-Match`: an unchanged one is not sent
 * again. That needs a source that lives as long as the process.
 */
export function createOsvSource(
  fetchImpl: FetchLike = fetch,
  now: () => number = Date.now
): OsvSource {
  const indexes = new Map<string, { etag: string; csv: string }>();
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetchImpl(`${OSV_BUCKET}/${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: 'application/json, text/csv',
        'user-agent': USER_AGENT,
        ...headers,
      },
    });

  return {
    async listIndex(ecosystem) {
      if (!ECOSYSTEM.test(ecosystem)) throw new Error('invalid ecosystem');
      const kept = indexes.get(ecosystem);
      const response = await get(
        `${encodeURIComponent(ecosystem)}/modified_id.csv?t=${now()}`,
        kept ? { 'if-none-match': kept.etag } : {}
      );
      if (kept && response.status === 304) return parseIndex(kept.csv);
      if (!response.ok)
        throw new Error(`modified_id.csv: HTTP ${response.status}`);
      const csv = await readLimited(response, MAX_INDEX_BYTES);
      const entries = parseIndex(csv);
      // Kept only once it parsed: a broken answer must not come back as "unchanged"
      const etag = response.headers.get('etag');
      if (etag) indexes.set(ecosystem, { etag, csv });
      else indexes.delete(ecosystem);
      return entries;
    },

    async fetchRecord(ecosystem, id, modified) {
      if (!ECOSYSTEM.test(ecosystem)) throw new Error('invalid ecosystem');
      if (!OSV_ID.test(id)) throw new PermanentFetchError('invalid OSV id');
      const path = `${encodeURIComponent(ecosystem)}/${encodeURIComponent(id)}.json`;
      const response = await get(
        modified ? `${path}?m=${modified.getTime()}` : path
      );
      if (response.status === 404) return null;
      // 4xx other than 404 / 429 will not change on retry; 429 and 5xx are transient
      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 429
      ) {
        throw new PermanentFetchError(`HTTP ${response.status}`);
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await readLimited(response, MAX_RECORD_BYTES);
      try {
        return JSON.parse(text);
      } catch {
        throw new PermanentFetchError('not JSON');
      }
    },
  };
}
