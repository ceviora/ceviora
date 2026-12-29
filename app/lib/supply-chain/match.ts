/**
 * Matches a project's resolved dependencies against mirrored OSV advisories (ADR-0023).
 *
 * Pure and deterministic: no database, no clock, no I/O. The caller loads the advisory rows for the submitted package
 * names and passes them in, together with the sync the rows came from, so the same input always gives the same verdict.
 */
import { mergeOrigins } from './origins';
import semver from 'semver';
import {
  ecosystemByKey,
  readsRangeType,
  type EcosystemKey,
} from './ecosystems';
import {
  comparePep440Parsed,
  normalizePep440,
  parsePep440,
  type Pep440Version,
} from './ecosystems/pep440';
import {
  FAIL_ON_SEVERITIES,
  MAX_FINDINGS,
  type FailOnSeverity,
} from './contract';

export interface Component {
  ecosystem: string;
  name: string;
  version: string;
  direct?: boolean;
  /** Where it comes from (ADR-0033 section 2, origins.ts): stored and shown, never matched. */
  origins?: readonly string[];
  originState?: number;
  dev?: boolean;
}

export interface AffectedVersion {
  ecosystem: string;
  name: string;
  version: string;
}

/** One introduced/fixed (or introduced/last_affected) pair of an OSV range. `introduced: '0'` is "from the start". */
export interface AffectedRange {
  ecosystem: string;
  name: string;
  /**
   * OSV range type. Only the range type of the ecosystem is evaluated: SEMVER for npm, ECOSYSTEM for PyPI; GIT ranges
   * and the other type are ignored here (ADR-0023 section 3, ADR-0032 section 3).
   */
  rangeType: string;
  introduced: string;
  fixed?: string | null;
  lastAffected?: string | null;
}

export interface AdvisoryRecord {
  id: string;
  isMalicious: boolean;
  withdrawn?: Date | null;
  summary?: string | null;
  aliases?: string[];
  /** `osv_advisories.severity`, copied to the findings it opens (ADR-0023 section 5). Not part of the verdict. */
  severity?: number | null;
  versions: AffectedVersion[];
  ranges: AffectedRange[];
}

/** `semver-range` for a SEMVER range (npm), `ecosystem-range` for an ECOSYSTEM range (PyPI, PEP 440 order). */
export type MatchReason = 'listed-version' | 'semver-range' | 'ecosystem-range';

export interface Finding {
  advisoryId: string;
  isMalicious: boolean;
  summary: string | null;
  aliases: string[];
  ecosystem: string;
  name: string;
  version: string;
  direct: boolean;
  dev: boolean;
  reason: MatchReason;
}

const key = (ecosystem: string, name: string) =>
  `${ecosystem.toLowerCase()}\u0000${name}`;
const codePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Whether a submitted version can be evaluated against ranges; the callers count the others as unknown. npm: a semantic
 * version, and a crate's version is one too. PyPI: the version as the boundary stored it is its own PEP 440 canonical form (a version that does not parse,
 * or whose canonical form is too long to store, was kept as sent and is unknown). Another ecosystem is unknown.
 */
export function isEvaluable(version: string, ecosystem = 'npm'): boolean {
  const key = ecosystemByKey(ecosystem.toLowerCase())?.key;
  if (key === undefined) return false;
  // Exhaustive over the registry's keys: a new ecosystem does not compile until it says which versions it evaluates
  switch (key) {
    case 'npm':
    case 'crates.io':
      return semver.valid(version) !== null;
    case 'pypi':
      return normalizePep440(version) === version;
    default:
      // strict is off, so a missing case compiles without this: it fails closed instead
      key satisfies never;
      return false;
  }
}

type SemverParse = (version: string) => semver.SemVer | null;

function inSemverRange(
  version: string,
  range: AffectedRange,
  parse: SemverParse
): boolean {
  const v = parse(version);
  if (!v) return false; // counted as unknown by the caller; only an exact listed-version match can apply
  // An unparseable bound cannot prove the version is outside the range: it is treated as affected (fail-closed)
  if (range.introduced !== '0') {
    const introduced = parse(range.introduced);
    if (introduced && semver.lt(v, introduced)) return false;
  }
  if (range.fixed) {
    const fixed = parse(range.fixed);
    return fixed ? semver.lt(v, fixed) : true;
  }
  if (range.lastAffected) {
    const last = parse(range.lastAffected);
    return last ? semver.lte(v, last) : true;
  }
  return true; // open-ended: every version from `introduced` on
}

type Parse = (version: string) => Pep440Version | null;

/** The version parsers of one match, each memoized per distinct text (a bound is shared by many ranges and components). */
interface Parsers {
  pep440: Parse;
  semver: SemverParse;
}

const memoized = <T>(parse: (text: string) => T | null) => {
  const parsed = new Map<string, T | null>();
  return (text: string): T | null => {
    if (!parsed.has(text)) parsed.set(text, parse(text));
    return parsed.get(text) ?? null;
  };
};

/**
 * An ECOSYSTEM range of PyPI in PEP 440 order (ADR-0032 section 3). `introduced: 0` alone holds every version without
 * a comparison, an unknown one too (a malicious package: every release is affected). A bound that does not parse, and a
 * `fixed` with a local part, cannot prove the version out of range: affected. A local part of the installed version or
 * of `introduced` / `last_affected` is ignored (the public version is compared), which is the safe side there.
 */
function inPep440Range(
  version: string,
  range: AffectedRange,
  parse: Parse
): boolean {
  if (range.introduced === '0' && !range.fixed && !range.lastAffected)
    return true;
  const v = parse(version);
  if (!v) return false; // counted as unknown by the caller
  return fromIntroduced(v, range, parse) && beforeUpperBound(v, range, parse);
}

/** At or after `introduced` (`0` and a bound that does not parse cannot exclude the version). */
function fromIntroduced(
  v: Pep440Version,
  range: AffectedRange,
  parse: Parse
): boolean {
  const introduced = range.introduced === '0' ? null : parse(range.introduced);
  return introduced === null || comparePep440Parsed(v, introduced) >= 0;
}

/** Before `fixed` or at most `last_affected`; open when neither is set. */
function beforeUpperBound(
  v: Pep440Version,
  range: AffectedRange,
  parse: Parse
): boolean {
  if (range.fixed) {
    // A fixed bound with a local label would turn a match into a miss: treated like one that does not parse
    const fixed = parse(range.fixed);
    return fixed?.local !== null || comparePep440Parsed(v, fixed) < 0;
  }
  const last = range.lastAffected ? parse(range.lastAffected) : null;
  return last === null || comparePep440Parsed(v, last) <= 0;
}

/** The version and reason a range of this ecosystem is evaluated with, or null for a range type it does not read. */
function rangeMatcher(
  ecosystem: EcosystemKey | undefined,
  rangeType: string,
  parse: Parsers
): {
  holds: (version: string, range: AffectedRange) => boolean;
  reason: MatchReason;
} | null {
  if (ecosystem === undefined || !readsRangeType(ecosystem, rangeType))
    return null;
  // Exhaustive over the registry's keys: a new ecosystem does not compile until it says how its ranges are compared
  switch (ecosystem) {
    case 'npm':
    case 'crates.io':
      return {
        holds: (v, r) => inSemverRange(v, r, parse.semver),
        reason: 'semver-range',
      };
    case 'pypi':
      return {
        holds: (v, r) => inPep440Range(v, r, parse.pep440),
        reason: 'ecosystem-range',
      };
    default:
      // strict is off, so a missing case compiles without this: it reads no range instead of falling through
      ecosystem satisfies never;
      return null;
  }
}

/**
 * The components as they are stored and matched: the name and version in the ecosystem's stored form, the same function
 * the OSV sync stores the advisories with (PEP 503 names and PEP 440 canonical versions for PyPI; npm as sent). Applied
 * before duplicates are merged, so two spellings of one package version become one component (ADR-0032 section 1).
 * A component of an ecosystem the registry does not know is kept as sent (the contract refuses one).
 */
export function normalizeComponents(
  components: readonly Component[]
): Component[] {
  return components.map(c => {
    const descriptor = ecosystemByKey(c.ecosystem.toLowerCase());
    return descriptor
      ? {
          ...c,
          name: descriptor.storedName(c.name),
          version: descriptor.storedVersion(c.version),
        }
      : c;
  });
}

/**
 * The listed versions that name an installed version: the registry's rule, which the candidate query reads too. None
 * for an ecosystem the registry does not know, as the query reads no row for one.
 */
const listedNamesOf = (component: Component): readonly string[] =>
  ecosystemByKey(component.ecosystem.toLowerCase())?.listedNames(
    component.version
  ) ?? [];

/** Appends a value to the list of a key (shared by the matcher and the re-match). */
export const push = <T>(map: Map<string, T[]>, k: string, value: T) => {
  const list = map.get(k);
  if (list) list.push(value);
  else map.set(k, [value]);
};

/**
 * The components per package (for ranges) and per listed version that names them (for `versions`): a listed version
 * finds its components by one lookup, so the work grows with the rows plus the components, never their product
 * (many local builds of one public version would otherwise meet every listed row).
 */
function indexComponents(components: readonly Component[]) {
  const byPackage = new Map<string, Component[]>();
  const byListed = new Map<string, Component[]>();
  for (const component of uniqueComponents(components)) {
    const k = key(component.ecosystem, component.name);
    push(byPackage, k, component);
    for (const listed of listedNamesOf(component))
      push(byListed, `${k}\u0000${listed}`, component);
  }
  return { byPackage, byListed };
}

/** The distinct keys of an advisory's listed rows: each is looked up once, however often a row is repeated. */
const listedKeys = (versions: readonly AffectedVersion[]) =>
  new Set(versions.map(v => `${key(v.ecosystem, v.name)}\u0000${v.version}`));

/** The components an advisory's listed versions name. */
function listedComponents(
  versions: readonly AffectedVersion[],
  byListed: ReadonlyMap<string, Component[]>
): Component[] {
  return [...listedKeys(versions)].flatMap(k => byListed.get(k) ?? []);
}

/** The identity of a component: one per package version, whatever the case of the ecosystem. */
export const componentKey = (c: {
  ecosystem: string;
  name: string;
  version: string;
}) => `${key(c.ecosystem, c.name)}\u0000${c.version}`;

/** One component per package version. Flags of duplicates are merged: direct if any says so, dev only if all do (origins: mergeOrigins). */
export function uniqueComponents(
  components: readonly Component[]
): Component[] {
  const unique = new Map<string, Component>();
  for (const component of components) {
    const id = componentKey(component);
    const seen = unique.get(id);
    unique.set(
      id,
      seen
        ? {
            ...seen,
            direct: (seen.direct ?? false) || (component.direct ?? false),
            dev: (seen.dev ?? false) && (component.dev ?? false),
            ...(seen.originState || component.originState
              ? mergeOrigins(seen, component)
              : {}),
          }
        : component
    );
  }
  return [...unique.values()];
}

/**
 * Returns one finding per (advisory, component). Withdrawn advisories are ignored. An exact listed version wins over a
 * range match for the reported reason. The result is sorted, so it does not depend on the order of the inputs.
 *
 * @param stopAbove When finite, matching stops once the findings pass it: the result is then a part that depends on the
 *   order of the advisories, and means only that the findings passed stopAbove. Pass it only for a group the caller
 *   leaves out whole past that count (matchPlan, TPA-14).
 */
export function matchComponents(
  components: readonly Component[],
  advisories: readonly AdvisoryRecord[],
  stopAbove = Infinity
): Finding[] {
  const { byPackage, byListed } = indexComponents(components);

  const findings = new Map<string, Finding>();
  const record = (
    advisory: AdvisoryRecord,
    component: Component,
    reason: MatchReason
  ) => {
    const id = `${advisory.id}\u0000${key(component.ecosystem, component.name)}\u0000${component.version}`;
    const existing = findings.get(id);
    if (existing && existing.reason === 'listed-version') return;
    findings.set(id, {
      advisoryId: advisory.id,
      isMalicious: advisory.isMalicious,
      summary: advisory.summary ?? null,
      aliases: [...(advisory.aliases ?? [])].sort(codePoint),
      ecosystem: component.ecosystem.toLowerCase(),
      name: component.name,
      version: component.version,
      direct: component.direct ?? false,
      dev: component.dev ?? false,
      reason,
    });
  };

  // One parse per distinct text in this call
  const parse: Parsers = {
    pep440: memoized(parsePep440),
    semver: memoized(text => semver.parse(text)),
  };
  const ecosystemOf = (ecosystem: string) =>
    ecosystemByKey(ecosystem.toLowerCase())?.key;

  /** Matches one range of an advisory; true once the findings passed stopAbove. */
  const matchRange = (advisory: AdvisoryRecord, range: AffectedRange) => {
    const matcher = rangeMatcher(
      ecosystemOf(range.ecosystem),
      range.rangeType,
      parse
    );
    if (!matcher) return false;
    for (const component of byPackage.get(key(range.ecosystem, range.name)) ??
      []) {
      if (!matcher.holds(component.version, range)) continue;
      record(advisory, component, matcher.reason);
      if (findings.size > stopAbove) return true;
    }
    return false;
  };

  /** Matches one advisory; true once the findings passed stopAbove (the rest is not built). */
  const matchAdvisory = (advisory: AdvisoryRecord): boolean => {
    for (const component of listedComponents(advisory.versions, byListed))
      record(advisory, component, 'listed-version');
    if (findings.size > stopAbove) return true;
    return advisory.ranges.some(range => matchRange(advisory, range));
  };

  for (const advisory of advisories)
    if (!advisory.withdrawn && matchAdvisory(advisory)) break;

  return [...findings.values()].sort(compareFindings);
}

/**
 * The order of findings: malicious first, then name, version, advisory and ecosystem (a re-match may hold one package
 * name in two ecosystems). Code-point order, not localeCompare: the result must not depend on the server's locale or
 * ICU build, and a limit that keeps the first findings keeps the same ones for any order of the inputs.
 */
export const compareFindings = (a: Finding, b: Finding): number =>
  Number(b.isMalicious) - Number(a.isMalicious) ||
  codePoint(a.name, b.name) ||
  codePoint(a.version, b.version) ||
  codePoint(a.advisoryId, b.advisoryId) ||
  codePoint(a.ecosystem, b.ecosystem);

/**
 * The most (listed row or range, component) pairs one match evaluates (ADR-0023 section 7, "Limits of a match"): many
 * variants of one package version (PyPI local labels, npm prereleases) meet every range of the package, so a submission
 * of them would hold the event loop for seconds even when nothing matches.
 */
export const MAX_MATCH_EVALUATIONS = 250_000;

export interface MatchLimits {
  findings: number;
  evaluations: number;
}

export const MATCH_LIMITS: MatchLimits = {
  findings: MAX_FINDINGS,
  evaluations: MAX_MATCH_EVALUATIONS,
};

/**
 * Which advisories a limited match left out: none; the vulnerable ones (the malicious ones were evaluated in full); or
 * both groups, the vulnerable ones whole and the malicious ones past the cheapest components or the first findings that
 * fit.
 */
export type NotEvaluated = 'none' | 'vulnerable' | 'all';

export interface LimitedMatch {
  findings: Finding[];
  notEvaluated: NotEvaluated;
  /** The limit that left advisories out, or null when every advisory was evaluated. */
  limit: 'evaluations' | 'findings' | null;
}

/** Per listed key and per package, how many times an advisory group names it: the side of the work that is the advisories'. */
interface GroupWeights {
  listed: Map<string, number>;
  ranges: Map<string, number>;
}

/**
 * The advisories' side of the work of a match, built once per set of advisories: per group (malicious, vulnerable),
 * each distinct listed row of an advisory and each range of a type its ecosystem reads. A component then costs the
 * weights of its listed names and of its package, so planning a match for many component sets (a re-match, per
 * project) reads the advisories once, not once per set. Withdrawn advisories weigh nothing.
 */
export interface EvaluationWeights {
  malicious: GroupWeights;
  vulnerable: GroupWeights;
}

const add = (map: Map<string, number>, k: string) =>
  map.set(k, (map.get(k) ?? 0) + 1);

export function evaluationWeights(
  advisories: readonly AdvisoryRecord[]
): EvaluationWeights {
  const weights: EvaluationWeights = {
    malicious: { listed: new Map(), ranges: new Map() },
    vulnerable: { listed: new Map(), ranges: new Map() },
  };
  for (const advisory of advisories) {
    if (advisory.withdrawn) continue;
    const group = advisory.isMalicious ? weights.malicious : weights.vulnerable;
    for (const k of listedKeys(advisory.versions)) add(group.listed, k);
    for (const range of advisory.ranges)
      if (readsRangeType(range.ecosystem, range.rangeType))
        add(group.ranges, key(range.ecosystem, range.name));
  }
  return weights;
}

/** How many pairs the matcher evaluates for one component and one group: its listed names' rows and its package's ranges. */
export function costOf(group: GroupWeights, component: Component): number {
  const k = key(component.ecosystem, component.name);
  let n = group.ranges.get(k) ?? 0;
  for (const listed of listedNamesOf(component))
    n += group.listed.get(`${k}\u0000${listed}`) ?? 0;
  return n;
}

/** (name, version, ecosystem): the order of compareFindings, so the first components give the first findings. */
export const compareComponents = (a: Component, b: Component) =>
  codePoint(a.name, b.name) ||
  codePoint(a.version, b.version) ||
  codePoint(a.ecosystem.toLowerCase(), b.ecosystem.toLowerCase());

/** What a match evaluates: the components each group of advisories is matched against. */
export interface MatchPlan {
  notEvaluated: NotEvaluated;
  /** In compareComponents order, with the work of each against the malicious advisories. */
  malicious: Component[];
  maliciousCosts: number[];
  vulnerable: Component[];
}

/**
 * Plans a match within the evaluation limit, counted before anything is matched. The malicious advisories come first:
 * against every component if they fit, otherwise against the cheapest components that fit (cheapestFirst), so a
 * flood of variants cannot push a lightly named package out of the evaluation, and the choice depends only on the set
 * of components. The vulnerable advisories are evaluated only when both groups fit whole.
 * Takes the advisories, or their weights when many component sets are planned against the same advisories.
 */
export function planMatch(
  components: readonly Component[],
  advisories: readonly AdvisoryRecord[] | EvaluationWeights,
  maxEvaluations = MAX_MATCH_EVALUATIONS
): MatchPlan {
  const weights = Array.isArray(advisories)
    ? evaluationWeights(advisories as readonly AdvisoryRecord[])
    : (advisories as EvaluationWeights);
  const unique = uniqueComponents(components).sort(compareComponents);
  const costs = unique.map(c => costOf(weights.malicious, c));
  let malicious = 0;
  let vulnerable = 0;
  unique.forEach((component, i) => {
    malicious += costs[i]!;
    vulnerable += costOf(weights.vulnerable, component);
  });
  if (malicious > maxEvaluations)
    return {
      notEvaluated: 'all',
      ...cheapestFirst(unique, costs, maxEvaluations),
      vulnerable: [],
    };
  const all = malicious + vulnerable <= maxEvaluations;
  return {
    notEvaluated: all ? 'none' : 'vulnerable',
    malicious: unique,
    maliciousCosts: costs,
    vulnerable: all ? unique : [],
  };
}

/**
 * The one rule of "the cheapest that fit": the items in order of (cost, then `tie`) while the work stays within `max`,
 * and the first item that does not fit (everything after it is out too, and it only moves earlier as items are added).
 * Used by the plan of a match and by the accumulator of a re-match, so the two cannot differ.
 */
export const cheapestOrder =
  <T>(cost: (item: T) => number, tie: (a: T, b: T) => number) =>
  (a: T, b: T): number =>
    cost(a) - cost(b) || tie(a, b);

export function cheapestPrefix<T>(
  items: readonly T[],
  cost: (item: T) => number,
  tie: (a: T, b: T) => number,
  max: number
): { chosen: T[]; excluded: T | null } {
  const order = [...items].sort(cheapestOrder(cost, tie));
  const chosen: T[] = [];
  let work = 0;
  for (const item of order) {
    if (work + cost(item) > max) return { chosen, excluded: item };
    work += cost(item);
    chosen.push(item);
  }
  return { chosen, excluded: null };
}

/**
 * The components the malicious advisories are matched against when not all fit: the cheapest first (ties in
 * compareComponents order) while the work fits, returned in compareComponents order. Many variants of a package that
 * the malicious advisories name heavily come last, so they cannot push a lightly named package (a malicious one among
 * them) out of the evaluation, whatever its name (SEC-11).
 */
function cheapestFirst(
  unique: readonly Component[],
  costs: readonly number[],
  maxEvaluations: number
): { malicious: Component[]; maliciousCosts: number[] } {
  const { chosen } = cheapestPrefix(
    unique.map((_, i) => i),
    i => costs[i]!,
    (a, b) => a - b,
    maxEvaluations
  );
  chosen.sort((a, b) => a - b);
  return {
    malicious: chosen.map(i => unique[i]!),
    maliciousCosts: chosen.map(i => costs[i]!),
  };
}

/** The advisories per group, the way a plan evaluates them (withdrawn ones are ignored by the matcher). */
export const advisoryGroups = (advisories: readonly AdvisoryRecord[]) => ({
  malicious: advisories.filter(a => a.isMalicious),
  vulnerable: advisories.filter(a => !a.isMalicious),
});

const sameNameVersion = (a: Component, b: Component) =>
  a.name === b.name && a.version === b.version;

/** Called once per run of matchMalicious with the components of the run and the findings it gave (for tests). */
export type MatchRunHook = (components: number, findings: number) => void;

/**
 * The malicious findings of a plan, matched in runs of components in compareComponents order, each worth about twice
 * the findings limit of work and ending between two (name, version): once more findings than the limit are found, a
 * later run can only add findings that sort after them, so the first ones within the limit are the same as if every
 * component had been matched, and the rest of the work is skipped.
 */
function matchMalicious(
  plan: MatchPlan,
  advisories: readonly AdvisoryRecord[],
  maxFindings: number,
  onRun?: MatchRunHook
): Finding[] {
  const found: Finding[] = [];
  const { malicious: components, maliciousCosts: costs } = plan;
  let start = 0;
  while (start < components.length && found.length <= maxFindings) {
    let end = start;
    let work = 0;
    while (
      end < components.length &&
      (work <= 2 * maxFindings ||
        sameNameVersion(components[end - 1]!, components[end]!))
    )
      work += costs[end++]!;
    // Not push(...findings): a run's findings can pass what the stack allows as arguments (TPA-12, TPA of #441 round 5)
    const run = matchComponents(components.slice(start, end), advisories);
    onRun?.(end - start, run.length);
    for (const finding of run) found.push(finding);
    start = end;
  }
  return found;
}

/**
 * The findings of a plan: each group of advisories against its components, in the order of compareFindings. Past
 * maxFindings the vulnerable group is not matched on (matchComponents' stopAbove), so the result must go through
 * withinFindingsLimit with the same maxFindings, which leaves that group out whole there (TPA-2).
 */
export function matchPlan(
  plan: MatchPlan,
  groups: ReturnType<typeof advisoryGroups>,
  maxFindings = MAX_FINDINGS,
  onRun?: MatchRunHook
): Finding[] {
  const malicious = matchMalicious(plan, groups.malicious, maxFindings, onRun);
  // The findings only grow: once malicious and vulnerable pass the limit, withinFindingsLimit leaves the vulnerable
  // group out whole, so matching it on would only build findings that are dropped (TPA-14 of ADR-0032 PR-3)
  const vulnerable =
    malicious.length > maxFindings
      ? []
      : matchComponents(
          plan.vulnerable,
          groups.vulnerable,
          maxFindings - malicious.length
        );
  return [...malicious, ...vulnerable].sort(compareFindings);
}

/**
 * The findings of a planned match within the findings limit: every finding if they fit; otherwise the malicious ones
 * only, and past the limit the first malicious ones in the order of compareFindings, so a malicious package is still
 * reported and recorded. The vulnerable group is never cut: it is kept whole or left out whole. Depends only on the set
 * of findings, so the result does not depend on the order of the inputs.
 */
export function withinFindingsLimit(
  findings: readonly Finding[],
  plan: NotEvaluated,
  maxFindings = MAX_FINDINGS
): LimitedMatch {
  if (findings.length <= maxFindings)
    return {
      findings: [...findings].sort(compareFindings),
      notEvaluated: plan,
      limit: plan === 'none' ? null : 'evaluations',
    };
  const malicious = findings.filter(f => f.isMalicious).sort(compareFindings);
  return malicious.length > maxFindings
    ? {
        findings: malicious.slice(0, maxFindings),
        notEvaluated: 'all',
        limit: 'findings',
      }
    : {
        findings: malicious,
        notEvaluated: plan === 'all' ? 'all' : 'vulnerable',
        limit: 'findings',
      };
}

/**
 * matchComponents within the limits of one match (ADR-0023 section 7): the work is counted before matching, the
 * malicious advisories are evaluated first and never left out whole (planMatch), and the vulnerable group is kept whole
 * or left out whole. The caller reports a limited match as unknown, so the verdict fails (fail-closed), and a malicious
 * finding still makes it compromised.
 */
export function matchWithinLimits(
  components: readonly Component[],
  advisories: readonly AdvisoryRecord[],
  limits: MatchLimits = MATCH_LIMITS
): LimitedMatch {
  const plan = planMatch(components, advisories, limits.evaluations);
  return withinFindingsLimit(
    matchPlan(plan, advisoryGroups(advisories), limits.findings),
    plan.notEvaluated,
    limits.findings
  );
}

export type VerdictStatus =
  'compromised' | 'stale' | 'unknown' | 'vulnerable' | 'clean';

export interface Verdict {
  status: VerdictStatus;
  /** True when CI should fail. A stale mirror and unevaluable versions fail too: an empty result cannot be trusted. */
  fail: boolean;
  findings: Finding[];
  malicious: number;
  vulnerable: number;
  /**
   * Package versions that could not be evaluated: not a version of the ecosystem, or, when a match reached its limits
   * (ADR-0023 section 7), every submitted version.
   */
  unknown: number;
  syncId: string | null;
  dataSyncedAt: string | null;
  remediation: string[];
  /** Present only when a threshold was given: the threshold, and the vulnerable findings at or above it or unknown. */
  failOn?: FailOnSeverity;
  severityFailures?: number;
}

export interface VerdictOptions {
  syncId: string | null;
  dataSyncedAt: Date | null;
  now: Date;
  /** How old the mirror may be before results are reported as stale. */
  staleAfterMs: number;
  /** Fail on known vulnerabilities too (malicious versions, a stale mirror and unknown versions always fail). */
  failOnVulnerable?: boolean;
  /** Number of submitted package versions that could not be evaluated (see isEvaluable). */
  unknown?: number;
  /** The ecosystem of the request: chooses the remediation (npm when absent). */
  ecosystem?: EcosystemKey;
  /**
   * Fail on a vulnerable finding whose advisory rank is at this threshold or above, or unknown (ADR-0023 section 6).
   * `rankOf` gives the rank of an advisory (1 to 4, null when unknown); without it every rank is unknown.
   */
  failOn?: FailOnSeverity;
  rankOf?: (advisoryId: string) => number | null;
}

/** The vulnerable findings a severity threshold fails: rank at or above it, or unknown (fail-closed). */
export function severityFailures(
  findings: readonly Finding[],
  failOn: FailOnSeverity,
  rankOf: (advisoryId: string) => number | null = () => null
): number {
  const threshold = FAIL_ON_SEVERITIES[failOn];
  return findings.filter(f => {
    if (f.isMalicious) return false;
    const rank = rankOf(f.advisoryId);
    // Anything but a rank 1 to 4 is unknown, and unknown fails (fail-closed even for a caller that passes a raw value)
    const known = rank === 1 || rank === 2 || rank === 3 || rank === 4;
    return !known || rank >= threshold;
  }).length;
}

/** The steps of a compromised verdict that do not depend on the ecosystem (the machines, GitHub, cloud, SSH, Ceviora). */
const COMPROMISED_FIRST =
  'Treat every machine and CI runner that installed the listed versions as compromised: credentials reachable from them were likely stolen.';
const COMPROMISED_SHARED: readonly string[] = [
  'Revoke and reissue GitHub tokens (personal access tokens, deploy keys, Actions secrets) and look for repositories or workflows you did not create.',
  'Rotate cloud credentials (AWS, GCP, Azure, Vault) and API keys that were present in the environment or the CI secrets.',
  'Rotate SSH keys and any secrets in .env files or shell profiles on affected developer machines.',
  "Revoke this project's Ceviora CI token as well: it was one of the secrets in the environment. Issue a new one once the runners are clean.",
];

/**
 * What to do after a compromised version was installed. OSV does not record what a given payload stole, so this is the
 * general response for credential-stealing packages; campaign-specific notes can be added on top later (ADR-0023 §6).
 */
export const COMPROMISED_REMEDIATION: readonly string[] = [
  COMPROMISED_FIRST,
  'Revoke and reissue npm tokens (especially publish tokens), then review recently published versions of packages you maintain.',
  ...COMPROMISED_SHARED,
  'Pin the dependency to a version that is not listed, remove the lockfile entry, and reinstall with install scripts disabled (npm ci --ignore-scripts) until the tree is clean.',
];

/**
 * The same response for a PyPI project: the tokens a credential-stealing Python package goes for are PyPI's API tokens
 * (in `~/.pypirc` or the CI secrets) instead of npm's, and the reinstall builds nothing from source. The step names no
 * installer: the request comes from a uv or Poetry lockfile, and each has its own command.
 */
export const PYPI_COMPROMISED_REMEDIATION: readonly string[] = [
  COMPROMISED_FIRST,
  'Revoke and reissue PyPI API tokens (in ~/.pypirc, keyring or the CI secrets; trusted publishing has none to revoke), then review recently published releases of projects you maintain.',
  ...COMPROMISED_SHARED,
  'Pin the dependency to a version that is not listed, update the lockfile, and reinstall into a new virtual environment from the lockfile, from wheels only and without building any package from source, until the tree is clean.',
];

/**
 * The same response for a crate: the tokens a credential-stealing crate goes for are crates.io API tokens (in
 * `~/.cargo/credentials.toml`, `CARGO_REGISTRY_TOKEN` or the CI secrets) instead of npm's. A build script or a
 * procedural macro runs code at build time, so the rebuild happens only after the dependency is pinned away.
 */
export const CRATES_COMPROMISED_REMEDIATION: readonly string[] = [
  COMPROMISED_FIRST,
  'Revoke and reissue crates.io API tokens (in ~/.cargo/credentials.toml, CARGO_REGISTRY_TOKEN or the CI secrets), then review recently published versions of crates you maintain.',
  ...COMPROMISED_SHARED,
  'Pin the dependency to a version that is not listed, update Cargo.lock, and rebuild from the lockfile (cargo build --locked) on a clean machine: a build script or procedural macro of a listed version runs code while it compiles.',
];

const REMEDIATION: Readonly<Record<EcosystemKey, readonly string[]>> = {
  npm: COMPROMISED_REMEDIATION,
  pypi: PYPI_COMPROMISED_REMEDIATION,
  'crates.io': CRATES_COMPROMISED_REMEDIATION,
};

/** The remediation of a compromised verdict of the ecosystem (npm when none is given). */
const remediationFor = (ecosystem: EcosystemKey = 'npm') => [
  ...REMEDIATION[ecosystem],
];

function verdictStatus(
  malicious: number,
  vulnerable: number,
  stale: boolean,
  unknown: number
): VerdictStatus {
  if (malicious > 0) return 'compromised';
  if (stale) return 'stale';
  if (unknown > 0) return 'unknown';
  return vulnerable > 0 ? 'vulnerable' : 'clean';
}

export function buildVerdict(
  findings: Finding[],
  options: VerdictOptions
): Verdict {
  const malicious = findings.filter(f => f.isMalicious).length;
  const vulnerable = findings.length - malicious;
  const unknown = options.unknown ?? 0;
  const stale =
    options.dataSyncedAt === null ||
    options.now.getTime() - options.dataSyncedAt.getTime() >
      options.staleAfterMs;

  const status = verdictStatus(malicious, vulnerable, stale, unknown);
  const bySeverity =
    options.failOn === undefined
      ? undefined
      : severityFailures(findings, options.failOn, options.rankOf);
  const fail =
    malicious > 0 ||
    stale ||
    unknown > 0 ||
    (options.failOnVulnerable === true && vulnerable > 0) ||
    (bySeverity ?? 0) > 0;

  return {
    status,
    fail,
    findings,
    malicious,
    vulnerable,
    unknown,
    syncId: options.syncId,
    dataSyncedAt: options.dataSyncedAt
      ? options.dataSyncedAt.toISOString()
      : null,
    remediation: malicious > 0 ? remediationFor(options.ecosystem) : [],
    ...(options.failOn === undefined
      ? {}
      : { failOn: options.failOn, severityFailures: bySeverity }),
  };
}
