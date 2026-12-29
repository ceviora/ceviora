/**
 * Validation and normalization of OSV records (https://ossf.github.io/osv-schema/) for the local mirror (ADR-0023).
 *
 * OSV data is external input: every record is validated before anything is stored, bounded in size, and reduced to
 * the rows the matcher needs. A record that does not fit is skipped and counted by the caller; it never stops a sync.
 */
import { z } from 'zod';
import { MAX_STORED_NAME, type EcosystemDescriptor } from './ecosystems';

/** OSV ids are used as row keys and in download URLs: only the documented shape is accepted (no `/`, no `..`). */
// At most 64 characters in all: the length of the id columns (a longer one could never be stored)
export const OSV_ID = /^(?=.{3,64}$)[A-Z][A-Z0-9]{1,15}-[A-Za-z0-9._:-]{1,60}$/;

const MAX_TEXT = 4096;

// PostgreSQL text cannot hold NUL: a key column with one could never be stored, so the record is invalid data
const KEY_TEXT = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(v => !v.includes('\u0000'), 'contains NUL');
const stripNul = (v: string) => v.replace(/\u0000/g, '');
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/**
 * Text PostgreSQL can store: a lone surrogate becomes U+FFFD (what `String.prototype.toWellFormed` does; ES2024 is not
 * in this project's lib) and NUL is removed. Otherwise a text[] value fails in Prisma ("JSON Error", no code) and
 * jsonb refuses the record (22P02).
 */
export const storableText = (v: string) =>
  stripNul(v.replace(LONE_SURROGATE, '�'));
const MAX_LIST = 10_000;

const event = z
  .object({
    introduced: KEY_TEXT(256).optional(),
    fixed: KEY_TEXT(256).optional(),
    last_affected: KEY_TEXT(256).optional(),
    limit: KEY_TEXT(256).optional(),
  })
  .passthrough();

const OsvRecordSchema = z
  .object({
    id: z.string().regex(OSV_ID),
    modified: z.string().datetime({ offset: true }),
    published: z.string().datetime({ offset: true }).optional(),
    withdrawn: z.string().datetime({ offset: true }).optional(),
    aliases: z.array(z.string().max(128)).max(100).optional(),
    summary: z.string().optional(),
    affected: z
      .array(
        z
          .object({
            // OSV: an entry of GIT ranges "should use no package field" (some records write null); it has no package
            // of any ecosystem, so it is skipped below
            package: z
              .object({
                ecosystem: KEY_TEXT(64),
                name: KEY_TEXT(512),
              })
              .passthrough()
              .nullish(),
            ranges: z
              .array(
                z
                  .object({
                    type: z.string().max(16),
                    events: z.array(event).max(MAX_LIST),
                  })
                  .passthrough()
              )
              .max(MAX_LIST)
              .optional(),
            versions: z.array(KEY_TEXT(256)).max(MAX_LIST).optional(),
          })
          .passthrough()
      )
      .max(1000)
      .optional(),
  })
  .passthrough();

export type OsvRecord = z.infer<typeof OsvRecordSchema>;

/**
 * The per-record counters, observed and never matched. One list: the record, the run and its result all read it, so a
 * counter added here cannot be left at 0 by one of them.
 * - packagelessRanges: non-GIT ranges of entries without a package (no package to match).
 * - oversizedNames: packages left out because their stored name is longer than the name column.
 * - unmatchableNames: packages left out because the CI input cannot carry their name (EcosystemDescriptor.isName).
 * - informationalEntries: entries left out because the ecosystem marks them informational: RustSec `unmaintained` always;
 *   `notice` only while it has no fixed / last_affected event and no listed version.
 * - unreadRanges: ranges that cannot be read as written, counted once each, in any ecosystem and of any range type: an
 *   ECOSYSTEM range of an ecosystem that reads SEMVER that was not converted (a bound that is not semver), and any range
 *   with an event of two or more bounds. The first is stored as SEMVER with the events as written, so a bound the matcher
 *   cannot read counts a version as affected; an event with two closing bounds closes nothing, so the range stays open.
 */
const RECORD_COUNT_KEYS = [
  'packagelessRanges',
  'oversizedNames',
  'unmatchableNames',
  'informationalEntries',
  'unreadRanges',
] as const;
export type RecordCounts = Record<(typeof RECORD_COUNT_KEYS)[number], number>;

/** Adds the counters of one entry or record into a total: the one place that walks `RECORD_COUNT_KEYS`. */
export function addRecordCounts(
  into: RecordCounts,
  from: Partial<RecordCounts>
): void {
  for (const key of RECORD_COUNT_KEYS) into[key] += from[key] ?? 0;
}

export const zeroRecordCounts = (): RecordCounts => ({
  packagelessRanges: 0,
  oversizedNames: 0,
  unmatchableNames: 0,
  informationalEntries: 0,
  unreadRanges: 0,
});

export interface NormalizedAdvisory extends RecordCounts {
  advisory: {
    id: string;
    modified: Date;
    published: Date | null;
    withdrawn: Date | null;
    isMalicious: boolean;
    aliases: string[];
    summary: string | null;
  };
  ranges: Array<{
    ecosystem: string;
    name: string;
    rangeType: string;
    introduced: string;
    fixed: string | null;
    lastAffected: string | null;
  }>;
  versions: Array<{ ecosystem: string; name: string; version: string }>;
}

export type NormalizeResult =
  | { ok: true; value: NormalizedAdvisory; record: OsvRecord }
  | { ok: false; reason: string };

/**
 * Turns the events of one OSV range into introduced/fixed or introduced/last_affected pairs. Events are in order; an
 * `introduced` without a closing event is open-ended.
 */
/** Version order of an event (introduced '0' first); events that are not versions keep their place. */
function eventVersion(e: z.infer<typeof event>): string | undefined {
  return e.introduced ?? e.fixed ?? e.last_affected ?? e.limit;
}

type Compare = (a: string, b: string) => number | null;

const prerelease = (v: string) => /^\d+\.\d+\.\d+-/.test(v);

function sortedEvents(events: Array<z.infer<typeof event>>, compare?: Compare) {
  // An ecosystem with its own order (PEP 440 for PyPI): sorted by it when every event is a version it can read, the
  // OSV order kept otherwise ('0' is before everything)
  if (compare) {
    const versions = events.map(eventVersion);
    const readable = (v: string | undefined) =>
      v !== undefined && (v === '0' || compare(v, v) !== null);
    if (!versions.every(readable)) return events;
    const order = (a: string, b: string) =>
      a === b ? 0 : a === '0' ? -1 : b === '0' ? 1 : (compare(a, b) ?? 0);
    return events
      .map((e, i) => ({ e, v: versions[i]!, i }))
      .sort((a, b) => order(a.v, b.v) || a.i - b.i)
      .map(x => x.e);
  }
  const parse = (v: string | undefined) =>
    v === '0'
      ? [0, 0, 0, -1] // before every prerelease of 0.0.0 too
      : v && /^\d+\.\d+\.\d+/.test(v)
        ? [...v.split(/[.+-]/).slice(0, 3).map(Number), prerelease(v) ? 0 : 1]
        : null;
  const keys = events.map(e => parse(eventVersion(e)));
  if (keys.some(k => k === null)) return events; // the OSV order is kept when not every event is a version
  return events
    .map((e, i) => ({ e, k: keys[i]!, i }))
    .sort(
      (a, b) =>
        a.k[0]! - b.k[0]! ||
        a.k[1]! - b.k[1]! ||
        a.k[2]! - b.k[2]! ||
        // The same triple: the prerelease (`1.3.0-0`) is before the release (`1.3.0`)
        (a.k[3] ?? 1) - (b.k[3] ?? 1) ||
        a.i - b.i
    )
    .map(x => x.e);
}

export function rangePairs(
  unsorted: Array<z.infer<typeof event>>,
  compare?: Compare
) {
  // OSV evaluates the events of a range in version order, not in the order they are written
  // An event with two closing bounds is ambiguous: it closes nothing, so the range stays open (fail-closed)
  const events = sortedEvents(unsorted, compare).filter(
    e =>
      e.introduced !== undefined ||
      e.fixed === undefined ||
      e.last_affected === undefined
  );
  const pairs: Array<{
    introduced: string;
    fixed: string | null;
    lastAffected: string | null;
  }> = [];
  let open: string | null = null;
  for (const e of events) {
    if (e.introduced !== undefined) {
      if (open !== null)
        pairs.push({ introduced: open, fixed: null, lastAffected: null });
      open = e.introduced;
    } else if (e.fixed !== undefined && open !== null) {
      pairs.push({ introduced: open, fixed: e.fixed, lastAffected: null });
      open = null;
    } else if (e.last_affected !== undefined && open !== null) {
      pairs.push({
        introduced: open,
        fixed: null,
        lastAffected: e.last_affected,
      });
      open = null;
    }
  }
  if (open !== null)
    pairs.push({ introduced: open, fixed: null, lastAffected: null });
  return pairs;
}

type Descriptor = Pick<
  EcosystemDescriptor,
  'key' | 'osvName' | 'rangeType' | 'storedName' | 'storedVersion' | 'isName'
> & {
  compareVersions?: EcosystemDescriptor['compareVersions'];
  semverEvent?: EcosystemDescriptor['semverEvent'];
  ignoredInformational?: EcosystemDescriptor['ignoredInformational'];
  ignoredOpenInformational?: EcosystemDescriptor['ignoredOpenInformational'];
};

/**
 * One shape for both callers: a plain string is an ecosystem whose OSV name is its key, that stores names and versions
 * as they are and keeps the OSV order of its range events (npm's behaviour before the registry).
 */
function asDescriptor(
  ecosystemOrDescriptor: string | EcosystemDescriptor
): Descriptor {
  if (typeof ecosystemOrDescriptor !== 'string') return ecosystemOrDescriptor;
  return {
    key: ecosystemOrDescriptor as EcosystemDescriptor['key'],
    osvName: ecosystemOrDescriptor,
    rangeType: 'SEMVER',
    storedName: name => name,
    isName: () => true,
    storedVersion: version => version,
  };
}

/** The keys of an OSV event that carry a version bound. */
const BOUND_KEYS = ['introduced', 'fixed', 'last_affected'] as const;

/** How many version bounds one event carries (one is the rule; two or more make it ambiguous). */
const boundCount = (e: Record<string, unknown>) =>
  BOUND_KEYS.filter(key => e[key] !== undefined).length;

type Range = NonNullable<Affected['ranges']>[number];
type Event = Range['events'][number];

/**
 * An ECOSYSTEM range of an ecosystem that matches SEMVER, rewritten as the SEMVER range it is (every event converted by
 * the ecosystem's `semverEvent`). A range that cannot be converted is still typed SEMVER with its events unchanged, so
 * the matcher's rule for a bound it cannot read applies; `unread` says so. Any other range is returned as it is.
 */
function semverRange(
  range: Range,
  d: Descriptor
): { range: Range; unread: boolean } {
  if (range.type !== 'ECOSYSTEM' || d.rangeType !== 'SEMVER' || !d.semverEvent)
    return { range, unread: false };
  const events: Event[] = [];
  for (const e of range.events) {
    // A `limit` is not stored; it has no bound to read
    const out: Event = { ...e };
    // One bound per event: an event with two would have one overwrite the other when converted
    if (boundCount(e) > 1)
      return { range: { ...range, type: 'SEMVER' }, unread: true };
    for (const key of BOUND_KEYS) {
      const bound = e[key];
      if (bound === undefined) continue;
      const converted = d.semverEvent(key, bound);
      if (converted === null)
        return { range: { ...range, type: 'SEMVER' }, unread: true };
      delete out[key];
      out[converted.kind] = converted.bound;
    }
    events.push(out);
  }
  return { range: { ...range, type: 'SEMVER', events }, unread: false };
}

type Affected = NonNullable<
  z.infer<typeof OsvRecordSchema>['affected']
>[number];

/**
 * Whether the entry is one the ecosystem marks informational and does not store: an `ignoredInformational` value always,
 * an `ignoredOpenInformational` one only while it names no affected version (no fixed or last_affected event, no listed
 * version): an entry with a fix says which versions are affected.
 */
function isIgnoredInformational(affected: Affected, d: Descriptor): boolean {
  const informational = (
    affected.database_specific as { informational?: unknown } | null | undefined
  )?.informational;
  if (typeof informational !== 'string') return false;
  if (d.ignoredInformational?.includes(informational)) return true;
  if (!d.ignoredOpenInformational?.includes(informational)) return false;
  const fixes = (affected.ranges ?? []).some(r =>
    r.events.some(e => e.fixed !== undefined || e.last_affected !== undefined)
  );
  return !fixes && (affected.versions ?? []).length === 0;
}

/**
 * The rows of the ranges of one entry. Only a range of the ecosystem's own ECOSYSTEM type is read in its version order
 * and stored in its canonical form (npm's SEMVER ranges keep the order they had before the registry; a GIT range of
 * commit hashes keeps its text).
 */
function rangeRows(
  ranges: Affected['ranges'],
  d: Descriptor,
  name: string
): { rows: NormalizedAdvisory['ranges']; unread: number } {
  const rows: NormalizedAdvisory['ranges'] = [];
  let unread = 0;
  for (const read of ranges ?? []) {
    const converted = semverRange(read, d);
    // One count per range: not converted, or with an event of two bounds (any ecosystem, any range type)
    if (converted.unread || read.events.some(e => boundCount(e) > 1)) unread++;
    const range = converted.range;
    const own = d.rangeType === 'ECOSYSTEM' && range.type === d.rangeType;
    const stored = (v: string) => (own ? d.storedVersion(v) : v);
    // fixed and last_affected may be absent; one place says how an absent bound is kept
    const storedOrNull = (v: string | null) => (v === null ? null : stored(v));
    for (const pair of rangePairs(
      range.events,
      own ? d.compareVersions : undefined
    ))
      rows.push({
        ecosystem: d.key,
        name,
        rangeType: range.type,
        introduced: stored(pair.introduced),
        fixed: storedOrNull(pair.fixed),
        lastAffected: storedOrNull(pair.lastAffected),
      });
  }
  return { rows, unread };
}

/**
 * The rows of one `affected` entry of the descriptor's ecosystem (none for another ecosystem's). A stored name longer
 * than the column (a non-ASCII name that grows when lower-cased: never a valid PyPI name) is not matchable: the package
 * is left out and counted, the rest of the record is still stored. So is a name the ecosystem's CI input cannot carry
 * (a PyPI name whose PEP 503 form is outside PEP 508, such as a non-ASCII one): a stored row could never be matched.
 */
function affectedRows(
  pkg: NonNullable<Affected['package']>,
  affected: Affected,
  d: Descriptor
): {
  ranges: NormalizedAdvisory['ranges'];
  versions: NormalizedAdvisory['versions'];
  counts: Partial<RecordCounts>;
} {
  const none = { ranges: [], versions: [] };
  if (pkg.ecosystem !== d.osvName) return { ...none, counts: {} };
  if (isIgnoredInformational(affected, d))
    return { ...none, counts: { informationalEntries: 1 } };
  const name = d.storedName(pkg.name);
  if ([...name].length > MAX_STORED_NAME)
    return { ...none, counts: { oversizedNames: 1 } };
  if (!d.isName(name)) return { ...none, counts: { unmatchableNames: 1 } };
  const { rows, unread } = rangeRows(affected.ranges, d, name);
  const versions = (affected.versions ?? []).map(raw => ({
    ecosystem: d.key,
    name,
    version: d.storedVersion(raw),
  }));
  return { ranges: rows, versions, counts: { unreadRanges: unread } };
}

/**
 * Validates one record and keeps only the packages of one ecosystem (the mirror is per ecosystem).
 *
 * With a registry descriptor (the sync), the packages are those whose OSV `ecosystem` is the descriptor's `osvName`, and
 * they are stored under its key with its stored name and versions (ADR-0032 sections 1 and 2). With a plain string,
 * the string is both the OSV name and the stored key, and names and versions are kept as they are.
 */
export function normalizeOsvRecord(
  input: unknown,
  ecosystemOrDescriptor: string | EcosystemDescriptor
): NormalizeResult {
  const d = asDescriptor(ecosystemOrDescriptor);
  const parsed = OsvRecordSchema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false,
      reason: `invalid record: ${parsed.error.issues[0]?.path.join('.') || 'root'}`,
    };
  const record = parsed.data;

  const ranges: NormalizedAdvisory['ranges'] = [];
  const versions = new Map<string, NormalizedAdvisory['versions'][number]>();
  const counts = zeroRecordCounts();
  for (const affected of record.affected ?? []) {
    if (!affected.package) {
      counts.packagelessRanges += (affected.ranges ?? []).filter(
        r => r.type !== 'GIT'
      ).length;
      continue;
    }
    const rows = affectedRows(affected.package, affected, d);
    addRecordCounts(counts, rows.counts);
    // One by one: a spread would pass every pair as an argument, and a record within the size limit can hold more
    // pairs than the stack allows arguments
    for (const range of rows.ranges) ranges.push(range);
    for (const v of rows.versions)
      versions.set(`${v.name}\u0000${v.version}`, v);
  }

  return {
    ok: true,
    record,
    value: {
      advisory: {
        id: record.id,
        modified: new Date(record.modified),
        published: record.published ? new Date(record.published) : null,
        withdrawn: record.withdrawn ? new Date(record.withdrawn) : null,
        isMalicious: record.id.startsWith('MAL-'),
        aliases: [...new Set((record.aliases ?? []).map(storableText))].sort(),
        // Cleaned after the cut, which can split a surrogate pair
        summary: record.summary
          ? storableText(stripNul(record.summary).slice(0, MAX_TEXT))
          : null,
      },
      ranges,
      versions: [...versions.values()],
      ...counts,
    },
  };
}
