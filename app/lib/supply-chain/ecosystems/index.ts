/**
 * The ecosystems the OSV sync and the matcher know how to read (ADR-0032 section 1): the OSV bucket name, what is
 * stored, how versions compare, and which lockfile kinds a CI check of the ecosystem sends.
 */
import semver from 'semver';
import { comparePep440, normalizePep440 } from './pep440';
import { normalizePypiName, PEP508_NAME } from './pep503';

export type EcosystemKey = 'npm' | 'pypi' | 'crates.io';

/** The length of the version columns of osv_affected_ranges / osv_affected_versions (characters). */
export const MAX_STORED_VERSION = 256;
/** The length of the name columns of osv_affected_ranges / osv_affected_versions (characters). */
export const MAX_STORED_NAME = 512;

export interface EcosystemDescriptor {
  /** The internal key, lower case. */
  key: EcosystemKey;
  /** The `ecosystem` spelling in OSV records. */
  osvName: string;
  /** The `range.type` this ecosystem's events are read as. */
  rangeType: 'SEMVER' | 'ECOSYSTEM';
  normalizeName(name: string): string;
  /** The canonical version, or null when it does not parse (the caller says "unknown"). */
  normalizeVersion(version: string): string | null;
  /** -1 / 0 / 1, or null when either side does not parse. */
  compareVersions(a: string, b: string): number | null;
  /** The package name as the sync stores it (and the CI input is compared with). */
  storedName(name: string): string;
  /**
   * Whether a stored name (storedName) is one a CI component's name can become: the sync leaves the others out and
   * counts them, as a stored row could never be matched. Judged on the stored form, so an OSV spelling that becomes a
   * valid name when stored is kept (SEC-1).
   */
  isName(storedName: string): boolean;
  /**
   * A version (listed, or a range bound) as the sync stores it: the canonical form when it can be normalized, the
   * original text when it cannot (ADR-0032 section 2 (a): neither the record nor the range is dropped).
   */
  storedVersion(version: string): string;
  /**
   * The listed versions (`versions` of an OSV record, stored forms) that name this installed version (a stored form):
   * the candidate query reads them and the matcher looks the installed version up by them, so the two cannot disagree.
   * npm: the version itself. PyPI, as PEP 440's `==` for a local label (ADR-0032 section 3): the version, and for a
   * version with a local label its public part too (`1.0+cu118` is named by a listed `1.0` or `1.0+cu118`, not by
   * `1.0+cu117`). The text is compared, so unlike `==` a listed `1.0` does not name `1.0.0` (no zero padding).
   */
  listedNames(version: string): readonly string[];
  /**
   * An OSV `ECOSYSTEM` range of this ecosystem that is really written in the ecosystem's own SEMVER (GHSA writes some
   * crates.io ranges that way): one event of it as the event the SEMVER matcher reads (a full semver version; a
   * `last_affected` that is a prefix becomes the `fixed` just past it), or null when it cannot be (the sync stores the
   * range as SEMVER with its bounds unchanged, so the matcher's rule for an unreadable bound applies, and counts it).
   * Absent: ECOSYSTEM ranges are kept as they are.
   */
  semverEvent?(
    kind: 'introduced' | 'fixed' | 'last_affected',
    bound: string
  ): { kind: 'introduced' | 'fixed' | 'last_affected'; bound: string } | null;
  /**
   * Values of `affected[].database_specific.informational` whose entries the sync never stores, counted instead (RustSec
   * `unmaintained`: no vulnerability, and its `fixed` is usually `X.Y.Z-0`, "nothing after the last release", not a
   * patch). Whatever the entry's ranges or versions say. Absent: none.
   */
  ignoredInformational?: readonly string[];
  /**
   * Values whose entries the sync does not store only while they are open: no fixed or last_affected event and no listed
   * version (RustSec `notice`). A notice with a fix says which versions are affected and is stored. Absent: none.
   */
  ignoredOpenInformational?: readonly string[];
}

/** A version with build metadata (`1.0+meta`) is also named by its bare version (`1.0`): PyPI's local label, Cargo's metadata. */
function withBareVersion(version: string): readonly string[] {
  const plus = version.indexOf('+');
  return plus > 0 ? [version, version.slice(0, plus)] : [version];
}

const npm: EcosystemDescriptor = {
  key: 'npm',
  osvName: 'npm',
  rangeType: 'SEMVER',
  normalizeName: name => name,
  normalizeVersion: version => semver.parse(version)?.version ?? null,
  compareVersions: (a, b) => {
    const x = semver.parse(a);
    const y = semver.parse(b);
    return x && y ? semver.compare(x, y) : null;
  },
  // npm keeps what it stored before the registry (ADR-0032 section 2 (c)): no normalization when stored
  storedName: name => name,
  // npm names are stored as sent: none is left out
  isName: () => true,
  storedVersion: version => version,
  listedNames: version => [version],
};

const pypi: EcosystemDescriptor = {
  key: 'pypi',
  osvName: 'PyPI',
  rangeType: 'ECOSYSTEM',
  normalizeName: normalizePypiName,
  normalizeVersion: normalizePep440,
  compareVersions: comparePep440,
  storedName: normalizePypiName,
  isName: name => PEP508_NAME.test(name),
  storedVersion: version => {
    // The canonical form can be longer than the text (`1c1` -> `1rc1`, `-r5` -> `.post5`): past the column's length it
    // could not be stored and the whole record would be refused, so the original text (validated to fit) is kept
    const canonical = normalizePep440(version);
    return canonical !== null && [...canonical].length <= MAX_STORED_VERSION
      ? canonical
      : version;
  },
  listedNames: withBareVersion,
};

/**
 * crates.io (ADR-0032 section 7). A crate name is ASCII letters, digits, `-` and `_`, starting with a letter, up to 64
 * characters; crates.io treats `-` and `_` as the same name, so the name is stored lower case with `_` as `-`.
 */
export const CRATE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** A Cargo version: strict semver. The CLI sends nothing else. */
export const CRATE_VERSION_PATTERN =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** ASCII only: `toLowerCase` would fold U+212A (Kelvin sign) into `k`, a name no crate has (and the CLI never sends). */
function normalizeCrateName(name: string): string {
  return name.replace(/[A-Z]/g, c => c.toLowerCase()).replaceAll('_', '-');
}

const PARTIAL_VERSION = /^(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?$/;

const CRATES_IO = 'crates.io';

const cratesIo: EcosystemDescriptor = {
  key: CRATES_IO,
  osvName: CRATES_IO,
  rangeType: 'SEMVER',
  normalizeName: normalizeCrateName,
  normalizeVersion: npm.normalizeVersion,
  compareVersions: npm.compareVersions,
  storedName: normalizeCrateName,
  // OSV's GHSA records can name a non-crate (`bottlerocket/update-operator`): such a row could never be matched
  isName: name => CRATE_NAME_PATTERN.test(name),
  storedVersion: version => version,
  // Cargo ignores build metadata when it compares versions
  listedNames: withBareVersion,
  // `0`, `X` and `X.Y` read as X.Y.0 (an introduced `0` stays `0`); a full semver version is kept. Cargo's `<=X.Y`
  // covers all of X.Y.*, so a partial last_affected is the fixed just past it. The result must be valid semver too
  semverEvent: (kind, bound) => {
    if (kind === 'introduced' && bound === '0') return { kind, bound };
    if (CRATE_VERSION_PATTERN.test(bound))
      return semver.valid(bound) !== null ? { kind, bound } : null;
    const m = PARTIAL_VERSION.exec(bound);
    if (!m) return null;
    const [, major, minor] = m;
    const event =
      kind !== 'last_affected'
        ? { kind, bound: `${major}.${minor ?? '0'}.0` }
        : minor === undefined
          ? { kind: 'fixed' as const, bound: `${BigInt(major) + 1n}.0.0-0` }
          : {
              kind: 'fixed' as const,
              bound: `${major}.${BigInt(minor) + 1n}.0-0`,
            };
    return semver.valid(event.bound) !== null ? event : null;
  },
  // RustSec: an unmaintained crate has no vulnerability; a notice without a fix names no affected version either
  ignoredInformational: ['unmaintained'],
  ignoredOpenInformational: ['notice'],
};

export const ECOSYSTEMS: Readonly<Record<EcosystemKey, EcosystemDescriptor>> = {
  npm,
  pypi,
  'crates.io': cratesIo,
};

/** The lockfile kinds a CI check may name (`lockfileKind` of the request). */
export const LOCKFILE_KINDS = [
  'pnpm-lock',
  'package-lock',
  'uv-lock',
  'poetry-lock',
  'cargo-lock',
  'yarn-lock',
] as const;
export type LockfileKind = (typeof LOCKFILE_KINDS)[number];

/**
 * The ecosystem of a lockfile kind: a CI check sends one lockfile of one ecosystem, so the kind decides which
 * components the request may hold and whose freshness answers it (ADR-0032 section 4).
 */
export const LOCKFILE_ECOSYSTEM: Readonly<Record<LockfileKind, EcosystemKey>> =
  {
    'pnpm-lock': 'npm',
    'package-lock': 'npm',
    'uv-lock': 'pypi',
    'poetry-lock': 'pypi',
    'cargo-lock': 'crates.io',
    'yarn-lock': 'npm',
  };

/** The ecosystem of a stored `lockfileKind` (a snapshot's column is free text), or undefined for a kind it does not know. */
export function lockfileEcosystem(kind: string): EcosystemKey | undefined {
  return (LOCKFILE_KINDS as readonly string[]).includes(kind)
    ? LOCKFILE_ECOSYSTEM[kind as LockfileKind]
    : undefined;
}

/** The ecosystems the OSV sync mirrors when OSV_SYNC_ECOSYSTEMS is not set (ADR-0032 section 5). */
export const DEFAULT_OSV_SYNC_ECOSYSTEMS: readonly EcosystemKey[] = ['npm'];

/** What `OSV_SYNC_ECOSYSTEMS` asks for: the known keys, and the entries that are not one (never folded into npm). */
export function readOsvSyncEcosystems(env: NodeJS.ProcessEnv = process.env): {
  keys: readonly EcosystemKey[];
  unknown: number;
} {
  const raw = env['OSV_SYNC_ECOSYSTEMS'];
  if (raw === undefined || raw.trim() === '')
    return { keys: DEFAULT_OSV_SYNC_ECOSYSTEMS, unknown: 0 };
  const keys: EcosystemKey[] = [];
  let unknown = 0;
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    const descriptor = ecosystemByKey(entry);
    if (!descriptor) unknown++;
    else if (!keys.includes(descriptor.key)) keys.push(descriptor.key);
  }
  return {
    keys: keys.length > 0 ? keys : DEFAULT_OSV_SYNC_ECOSYSTEMS,
    unknown,
  };
}

/**
 * The ecosystems the OSV sync mirrors: the comma-separated keys of `OSV_SYNC_ECOSYSTEMS` (`npm`, `pypi`, `crates.io`), npm when it
 * is unset, empty or names nothing known. An unknown entry is left out (the worker logs that one was), never mapped.
 */
export function osvSyncEcosystems(
  env: NodeJS.ProcessEnv = process.env
): readonly EcosystemKey[] {
  return readOsvSyncEcosystems(env).keys;
}

export function ecosystemByKey(key: string): EcosystemDescriptor | undefined {
  return Object.hasOwn(ECOSYSTEMS, key)
    ? ECOSYSTEMS[key as EcosystemKey]
    : undefined;
}

/**
 * Whether ranges of this type are matched for this ecosystem (SEMVER for npm, ECOSYSTEM for PyPI): the matcher, the
 * candidate query and the re-match read the same ranges. An unknown ecosystem reads none.
 */
export function readsRangeType(ecosystem: string, rangeType: string): boolean {
  return ecosystemByKey(ecosystem.toLowerCase())?.rangeType === rangeType;
}

const BY_OSV_NAME: ReadonlyMap<string, EcosystemDescriptor> = new Map(
  Object.values(ECOSYSTEMS).map(d => [d.osvName, d])
);

/** Look up by the OSV spelling (`PyPI`, exact case, as OSV writes it). */
export function ecosystemByOsvName(
  osvName: string
): EcosystemDescriptor | undefined {
  return BY_OSV_NAME.get(osvName);
}
