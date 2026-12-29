/**
 * How a re-match batch reads the heads of the projects and matches them (ADR-0023 section 5, SEC-9).
 *
 * The old read was one statement for every (project, package version) of the window's heads whose package a batch
 * advisory names: one project with 200 refs x 20 000 variants made it 4 million rows. Now a project is matched only
 * after all of its rows are read, and the statements that read rows have a row bound (the one count returns a row per
 * project that has named rows, no more):
 * 1. one count per project: the named rows of each distinct component set of its window heads, counted once per set
 *    and summed over the project's sets (an upper bound of its distinct rows, used only to choose a path), and its
 *    number of sets;
 * 2. light projects are packed into groups whose counts add up to at most one page of rows and whose sets add up to at
 *    most GROUP_SET_LIMIT, and each group is read with a statement that stops at `page + 1` rows before its DISTINCT. A
 *    group that reaches the limit anyway (the data moved since the count: heads were added or set rows grew, and an
 *    added row counts even when it is the same row as one of another set) is thrown away and its projects take path 3;
 * 3. a heavy project's distinct component sets are read (keyset on the set id), and then each set's components of the
 *    named packages by keyset on the primary key (set, ecosystem, name, version), a page at a time, into a
 *    PlanAccumulator (match-accumulator.ts), which keeps at most 1.5 x the evaluation limit + 1 components.
 * The matching is bounded too: a project that took path 3, or whose plan is limited, is matched in runs of components
 * that stop once the findings pass the findings limit (matchPlan, the rule of a CI check), so it never builds the
 * findings of every component the plan evaluates.
 * The statements are not one snapshot: a head that moves while a project is read may be seen as either set. The CI check
 * that moved it matched the new set against every stored advisory, and the final R1 of the same run closes a finding
 * that no longer holds (a notification may go out before R1).
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';
import { MAX_FINDINGS } from './contract';
import { readsRangeType } from './ecosystems';
import {
  PlanAccumulator,
  type AccumulatorOptions,
  type ProjectPlan,
} from './match-accumulator';
import {
  advisoryGroups,
  evaluationWeights,
  componentKey,
  matchComponents,
  MAX_MATCH_EVALUATIONS,
  matchPlan,
  push,
  withinFindingsLimit,
  type AdvisoryRecord,
  type Component,
  type EvaluationWeights,
  type Finding,
  type MatchRunHook,
} from './match';
import { recordMatchLimited } from './metrics';

/** Rows (or component sets) one statement reads. */
const HEAD_PAGE = 50_000;
/** The most component sets one light group reads (a tenant with many small sets cannot make one statement large). */
const GROUP_SET_LIMIT = 5_000;
/** The most limited projects one re-match batch names in its warning. */
const LIMITED_LOGGED = 20;

export type HeadRow = {
  projectId: string;
  ecosystem: string;
  name: string;
  version: string;
};

/** Limits and sizes of a re-match; the defaults are the production values, the options exist for tests. */
export interface MatchSettings {
  /** The most (listed row or range, component) pairs one match evaluates. */
  limit?: number;
  maxFindings?: number;
  pruneAbove?: number;
  /** Rows per statement when reading heads. */
  page?: number;
  /** The most component sets of the projects of one light group. */
  groupSets?: number;
  /** Called per run of matchPlan with its components and findings (tests). */
  onMatchRun?: MatchRunHook;
}

/** Matches each distinct package version of the rows once, and hands the findings to every project of the rows that has it. */
function matchRows(
  rows: readonly HeadRow[],
  advisories: AdvisoryRecord[],
  result: Map<string, Finding[]>
): void {
  if (rows.length === 0 || advisories.length === 0) return;
  const components = new Map<string, Component>();
  const projectsOf = new Map<string, string[]>();
  for (const row of rows) {
    const k = componentKey(row);
    components.set(k, {
      ecosystem: row.ecosystem,
      name: row.name,
      version: row.version,
    });
    push(projectsOf, k, row.projectId);
  }
  for (const finding of matchComponents([...components.values()], advisories))
    for (const projectId of projectsOf.get(componentKey(finding)) ?? [])
      push(result, projectId, finding);
}

/**
 * Matches the projects of a batch one by one against the advisories, with the limits of one match (ADR-0023 section 7):
 * the same rule as a CI check. The weights of the advisories are built once.
 */
export class BatchMatcher {
  private readonly weights: EvaluationWeights;
  private readonly groups: ReturnType<typeof advisoryGroups>;
  private result = new Map<string, Finding[]>();
  private readonly limited: Array<Record<string, string>> = [];

  constructor(
    private readonly advisories: AdvisoryRecord[],
    private readonly settings: MatchSettings = {}
  ) {
    this.weights = evaluationWeights(advisories);
    this.groups = advisoryGroups(advisories);
  }

  /** The evaluation limit of one match: the one place that resolves the default (accumulators and chunks use it). */
  get limit(): number {
    return this.settings.limit ?? MAX_MATCH_EVALUATIONS;
  }

  accumulator(): PlanAccumulator {
    const options: AccumulatorOptions = {
      limit: this.limit,
      pruneAbove: this.settings.pruneAbove,
    };
    return new PlanAccumulator(this.weights, options);
  }

  /**
   * Matches projects whose rows were all fed to their accumulators (spent after this): each group of advisories against
   * the components its plan evaluates. A project whose plan is limited, or all of them when `bounded`, is matched in
   * runs that stop at the findings limit (matchPlan). The others are matched together, the distinct package versions
   * of all of them once (the advisories' side of the work is paid once per call, not once per project).
   */
  finishAll(
    accumulators: ReadonlyMap<string, PlanAccumulator>,
    bounded = false
  ): void {
    const plans = new Map<string, ProjectPlan>();
    const maliciousRows: HeadRow[] = [];
    const vulnerableRows: HeadRow[] = [];
    for (const [projectId, accumulator] of accumulators) {
      const plan = accumulator.finish();
      if (bounded || plan.notEvaluated !== 'none') {
        this.settle(projectId, plan, this.matchBounded(plan));
        continue;
      }
      plans.set(projectId, plan);
      // Not push(...rows): a project's components can pass what the stack allows as arguments (TPA-12)
      for (const c of plan.malicious) maliciousRows.push({ projectId, ...c });
      for (const c of plan.vulnerable) vulnerableRows.push({ projectId, ...c });
    }
    const found = new Map<string, Finding[]>();
    matchRows(maliciousRows, this.groups.malicious, found);
    matchRows(vulnerableRows, this.groups.vulnerable, found);
    for (const [projectId, plan] of plans)
      this.settle(projectId, plan, found.get(projectId) ?? []);
  }

  private matchBounded(plan: ProjectPlan): Finding[] {
    return matchPlan(
      plan,
      this.groups,
      this.settings.maxFindings ?? MAX_FINDINGS,
      this.settings.onMatchRun
    );
  }

  private settle(projectId: string, plan: ProjectPlan, found: Finding[]): void {
    const within = withinFindingsLimit(
      found,
      plan.notEvaluated,
      this.settings.maxFindings ?? MAX_FINDINGS
    );
    if (within.limit === null) {
      if (found.length > 0) this.result.set(projectId, found);
      return;
    }
    this.result.set(projectId, within.findings);
    // A project may hold heads of two ecosystems: the label is the first in code-point order, not the rows' order
    const ecosystem = plan.ecosystem ?? '';
    recordMatchLimited(ecosystem, within.limit, 'rematch');
    this.limited.push({
      projectId,
      ecosystem,
      limit: within.limit,
      notEvaluated: within.notEvaluated,
    });
  }

  /** The findings settled since the last call, which are forgotten here (for a sink that writes them out). */
  take(): Map<string, Finding[]> {
    const taken = this.result;
    this.result = new Map();
    return taken;
  }

  done(): Map<string, Finding[]> {
    if (this.limited.length > 0)
      logger.warn('Supply-chain re-match reached the limits of one match', {
        metadata: {
          projects: this.limited.length,
          advisories: this.advisories.length,
          // The worker's counter is not scraped (see rematchRun), so the log names the projects; at most 20 per batch
          limited: this.limited.slice(0, LIMITED_LOGGED),
        },
      });
    return this.result;
  }
}

/** Feeds the rows to one accumulator per project, and matches the projects together (all their rows are there). */
export function matchRowsByProject(
  rows: readonly HeadRow[],
  matcher: BatchMatcher
): void {
  matcher.finishAll(accumulateByProject(rows, matcher));
}

/** One accumulator per project of the rows, fed with all of that project's rows, in project id order. */
function accumulateByProject(
  rows: readonly HeadRow[],
  matcher: BatchMatcher
): Map<string, PlanAccumulator> {
  const accumulators = new Map<string, PlanAccumulator>();
  const byProject = new Map<string, HeadRow[]>();
  for (const row of rows) push(byProject, row.projectId, row);
  for (const projectId of [...byProject.keys()].sort()) {
    const accumulator = matcher.accumulator();
    accumulator.add(byProject.get(projectId)!);
    accumulators.set(projectId, accumulator);
  }
  return accumulators;
}

/** The accumulators in id order, in chunks whose work adds up to at most `budget` (a project alone can pass it). */
function chunksByWork(
  accumulators: ReadonlyMap<string, PlanAccumulator>,
  budget: number
): Array<Map<string, PlanAccumulator>> {
  const chunks: Array<Map<string, PlanAccumulator>> = [];
  let work = 0;
  for (const [projectId, accumulator] of accumulators) {
    const w = accumulator.work;
    if (chunks.length === 0 || work + w > budget) {
      chunks.push(new Map());
      work = 0;
    }
    chunks[chunks.length - 1]!.set(projectId, accumulator);
    work += w;
  }
  return chunks;
}

/**
 * Matches a light group in chunks of projects whose work adds up to at most one match's evaluation limit, and hands each
 * chunk to the sink: the findings held at once are bounded by that work (a finding is at least one evaluation), not by
 * the rows of the group times the advisories that name them. A project's findings do not depend on the chunk it is in.
 */
async function matchGroup(
  rows: readonly HeadRow[],
  matcher: BatchMatcher,
  sink: FindingsSink | undefined
): Promise<void> {
  const accumulators = accumulateByProject(rows, matcher);
  for (const chunk of chunksByWork(accumulators, matcher.limit)) {
    matcher.finishAll(chunk);
    await flush(matcher, sink);
  }
}

interface Pairs {
  ecosystems: string[];
  names: string[];
}

/** The (ecosystem, name) the advisories name with a range type or listed versions the matcher reads. */
function namedPairs(advisories: readonly AdvisoryRecord[]): Pairs {
  const pairs = new Map<string, [string, string]>();
  for (const advisory of advisories) {
    if (advisory.withdrawn) continue;
    for (const v of advisory.versions)
      pairs.set(`${v.ecosystem}\u0000${v.name}`, [
        v.ecosystem.toLowerCase(),
        v.name,
      ]);
    for (const r of advisory.ranges)
      // Only the range type of the ecosystem is matched (SEMVER for npm, ECOSYSTEM for PyPI)
      if (readsRangeType(r.ecosystem, r.rangeType))
        pairs.set(`${r.ecosystem}\u0000${r.name}`, [
          r.ecosystem.toLowerCase(),
          r.name,
        ]);
  }
  const all = [...pairs.values()];
  return { ecosystems: all.map(p => p[0]), names: all.map(p => p[1]) };
}

interface ProjectCount {
  projectId: string;
  /** An upper bound of the project's distinct named rows. */
  n: number;
  /** Its distinct component sets in the window. */
  sets: number;
}

/** The live heads in the window: FROM ... WHERE, with `h` (head), `s` (snapshot) and `pr` (project); callers add AND. */
const headsInWindow = (cutoff: Date) => Prisma.sql`
  project_ref_heads h
  JOIN dependency_snapshots s ON s.id = h."snapshotId"
  JOIN supply_chain_projects pr ON pr.id = h."projectId" AND pr."deletedAt" IS NULL
  WHERE h."lastSeenAt" >= ${cutoff}`;

/** Up to this many pairs the filter is one hashed IN over the pairs; more use the key form (TPA-6). */
const PROBE_PAIRS_MAX = 4;

/** More than PROBE_PAIRS_MAX pairs are filtered with the key form. */
const usesKeys = (pairs: Pairs) => pairs.names.length > PROBE_PAIRS_MAX;

/**
 * The CTE of the keys of the named pairs (only for a statement whose filter is the key form). The key is
 * length-prefixed (`len(ecosystem):ecosystem` + name), so it is injective for any content of a name.
 */
const namedKeys = (pairs: Pairs) => Prisma.sql`keys AS MATERIALIZED (
    SELECT length(p.ecosystem)::text || ':' || p.ecosystem || p.name AS k
    FROM unnest(${pairs.ecosystems}::text[], ${pairs.names}::text[]) AS p(ecosystem, name)
  )`;

/** `keys` as the first CTE of a WITH that has more CTEs after it (the comma is part of it). */
const namedKeysFirst = (pairs: Pairs) =>
  usesKeys(pairs) ? Prisma.sql`${namedKeys(pairs)},` : Prisma.empty;

/** `keys` as the only CTE, in front of a statement that has none of its own. */
const withNamedKeys = (pairs: Pairs) =>
  usesKeys(pairs) ? Prisma.sql`WITH ${namedKeys(pairs)}` : Prisma.empty;

/**
 * The components `c` of a named package. Few pairs: one hash of the pairs, not a join evaluated per row or per set. More:
 * an expression over the key that cannot become an index condition, so the planner cannot choose a primary key probe per
 * (set, pair), whose cost grows with sets x pairs.
 */
const namedFilter = (pairs: Pairs) =>
  usesKeys(pairs)
    ? Prisma.sql`length(c.ecosystem)::text || ':' || c.ecosystem || c.name IN (SELECT k FROM keys)`
    : Prisma.sql`(c.ecosystem, c.name) IN (
    SELECT p.ecosystem, p.name FROM unnest(${pairs.ecosystems}::text[], ${pairs.names}::text[]) AS p(ecosystem, name)
  )`;

/**
 * Per project with named rows: the named rows of each distinct set of its heads, counted once per set and summed
 * (an upper bound of its distinct rows, used only to choose a path), and its number of sets. One row per project.
 */
async function countRows(
  db: PrismaClient,
  pairs: Pairs,
  cutoff: Date
): Promise<ProjectCount[]> {
  // Not the join of heads and components (heads x components rows). MATERIALIZED: each set is counted once
  const rows = await db.$queryRaw<ProjectCount[]>`
    WITH ${namedKeysFirst(pairs)} hs AS (
      SELECT DISTINCT h."projectId", s."componentSetId" FROM ${headsInWindow(cutoff)}
    ),
    sets AS (SELECT DISTINCT "componentSetId" FROM hs),
    counted AS MATERIALIZED (
      SELECT st."componentSetId", (
        SELECT count(*) FROM set_components c
        WHERE c."componentSetId" = st."componentSetId" AND ${namedFilter(pairs)}
      ) AS n
      FROM sets st
    )
    SELECT hs."projectId" AS "projectId", sum(counted.n)::float8 AS n, count(*)::float8 AS sets
    FROM hs JOIN counted ON counted."componentSetId" = hs."componentSetId"
    GROUP BY hs."projectId"
    HAVING sum(counted.n) > 0`;
  return rows.map(r => ({
    projectId: r.projectId,
    n: Number(r.n),
    sets: Number(r.sets),
  }));
}

/**
 * Light projects in id order, packed into groups whose rows add up to at most a page and whose sets add up to at most
 * `groupSets` (a project alone can pass the set limit: it is still one group); the rest are heavy.
 */
export function packProjects(
  counts: readonly ProjectCount[],
  page: number,
  groupSets = GROUP_SET_LIMIT
): { light: string[][]; heavy: string[] } {
  const sorted = [...counts].sort((a, b) =>
    a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0
  );
  const light: string[][] = [];
  const heavy: string[] = [];
  let rows = 0;
  let sets = 0;
  for (const { projectId, n, sets: setCount } of sorted) {
    if (n > page) {
      heavy.push(projectId);
      continue;
    }
    if (light.length === 0 || rows + n > page || sets + setCount > groupSets) {
      light.push([]);
      rows = 0;
      sets = 0;
    }
    light[light.length - 1]!.push(projectId);
    rows += n;
    sets += setCount;
  }
  return { light, heavy };
}

/** A group's distinct rows, and how many rows were read before DISTINCT (at most `page + 1`). */
interface GroupRead {
  rows: HeadRow[];
  rawRows: number;
}

/**
 * The distinct rows of a group of light projects, and the number of rows read before DISTINCT: the read stops at
 * `page + 1` of those, so more than `page` means the group outgrew its page (the data moved since the count: heads were
 * added or set rows grew; an added row counts even when it is the same row as one of another set) and the caller
 * discards the rows.
 */
async function readGroup(
  db: PrismaClient,
  pairs: Pairs,
  cutoff: Date,
  projectIds: string[],
  page: number
): Promise<GroupRead> {
  // The heads of the group first, then the primary key probed per set. The planner's row estimate for the pairs is far
  // too low, so without the LATERAL and its `OFFSET 0` (which stops the planner from flattening the subquery back into
  // a join) it drives from the named rows of the whole table and its cost follows the database, not the group. The
  // filter is a hashed IN of the pairs or of their keys (namedFilter), so the cost does not grow with their number
  // times the sets. The LIMIT is before the DISTINCT, so a group that moved stops at one page of rows read.
  const rows = await db.$queryRaw<Array<HeadRow & { rawRows: number }>>`
    WITH ${namedKeysFirst(pairs)} hs AS MATERIALIZED (
      SELECT DISTINCT h."projectId", s."componentSetId"
      FROM ${headsInWindow(cutoff)} AND h."projectId" = ANY(${projectIds}::text[])
    ),
    raw AS MATERIALIZED (
      SELECT hs."projectId", x.ecosystem, x.name, x.version
      FROM hs
      CROSS JOIN LATERAL (
        SELECT c.ecosystem, c.name, c.version
        FROM set_components c
        WHERE c."componentSetId" = hs."componentSetId" AND ${namedFilter(pairs)}
        OFFSET 0
      ) x
      LIMIT ${page + 1}
    )
    SELECT DISTINCT r."projectId", r.ecosystem, r.name, r.version, (SELECT count(*) FROM raw)::int AS "rawRows"
    FROM raw r`;
  return {
    rows: rows.map(({ projectId, ecosystem, name, version }) => ({
      projectId,
      ecosystem,
      name,
      version,
    })),
    rawRows: rows[0]?.rawRows ?? 0,
  };
}

/** A page of the distinct component sets of a project's heads in the window, after `after` (a keyset on the set id). */
async function readSetIds(
  db: PrismaClient,
  projectId: string,
  cutoff: Date,
  after: string,
  page: number
): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT s."componentSetId" AS id
    FROM ${headsInWindow(cutoff)} AND h."projectId" = ${projectId} AND s."componentSetId" > ${after}
    ORDER BY id
    LIMIT ${page}`;
  return rows.map(r => r.id);
}

type SetRow = { ecosystem: string; name: string; version: string };

/** A page of a set's components of the named packages, in primary key order, after `last` (null for the first page). */
async function readSetPage(
  db: PrismaClient,
  pairs: Pairs,
  setId: string,
  last: SetRow | null,
  page: number
): Promise<SetRow[]> {
  const after =
    last === null
      ? Prisma.empty
      : Prisma.sql`AND (c."componentSetId", c.ecosystem, c.name, c.version) > (${setId}, ${last.ecosystem}, ${last.name}, ${last.version})`;
  return db.$queryRaw<SetRow[]>`
    ${withNamedKeys(pairs)}
    SELECT c.ecosystem, c.name, c.version
    FROM set_components c
    WHERE c."componentSetId" = ${setId} AND ${namedFilter(pairs)} ${after}
    ORDER BY c."componentSetId", c.ecosystem, c.name, c.version
    LIMIT ${page}`;
}

/** Reads one set into the accumulator; returns the rows read. Only the last row's own values go back to the database. */
async function readSet(
  db: PrismaClient,
  pairs: Pairs,
  setId: string,
  page: number,
  accumulator: PlanAccumulator
): Promise<number> {
  let rows = 0;
  let last: SetRow | null = null;
  for (;;) {
    const batch = await readSetPage(db, pairs, setId, last, page);
    accumulator.add(batch);
    rows += batch.length;
    if (batch.length < page) return rows;
    last = batch[batch.length - 1]!;
  }
}

interface HeavyRun {
  projectId: string;
  sets: number;
  rows: number;
  seconds: number;
}

/** Path 3: one project, set by set; matched only after every set is read. */
async function matchHeavyProject(
  db: PrismaClient,
  pairs: Pairs,
  cutoff: Date,
  projectId: string,
  page: number,
  matcher: BatchMatcher
): Promise<HeavyRun> {
  const started = Date.now();
  const accumulator = matcher.accumulator();
  let sets = 0;
  let rows = 0;
  let after = '';
  for (;;) {
    const ids = await readSetIds(db, projectId, cutoff, after, page);
    for (const setId of ids) {
      rows += await readSet(db, pairs, setId, page, accumulator);
      sets++;
    }
    if (ids.length < page) break;
    after = ids[ids.length - 1]!;
  }
  matcher.finishAll(new Map([[projectId, accumulator]]), true);
  return { projectId, sets, rows, seconds: (Date.now() - started) / 1000 };
}

/** Receives the findings of the projects that were just matched (one chunk of a light group, or one heavy project). */
export type FindingsSink = (found: Map<string, Finding[]>) => Promise<void>;

/** With a sink, hands it what was settled since the last call and forgets that, so the batch holds one chunk's findings. */
async function flush(
  matcher: BatchMatcher,
  sink: FindingsSink | undefined
): Promise<void> {
  if (sink === undefined) return;
  const found = matcher.take();
  if (found.size > 0) await sink(found);
}

/**
 * New matches of a batch of advisories: the heads in the window whose package an advisory names, matched with the pure
 * matcher within the limits of one match. The result maps a project to its findings. With a `sink`, the findings of each
 * light group and of each heavy project are handed to it as soon as they are matched (and not kept), so a batch never
 * holds more than a chunk of one group's or one heavy project's findings; the result is then empty. Production callers
 * must pass a sink: the form without one keeps every project's findings and exists only for tests that compare results.
 */
export async function matchHeads(
  db: PrismaClient,
  advisories: AdvisoryRecord[],
  cutoff: Date,
  settings: MatchSettings = {},
  sink?: FindingsSink
): Promise<Map<string, Finding[]>> {
  const pairs = namedPairs(advisories);
  if (pairs.names.length === 0) return new Map();
  const page = Math.max(1, settings.page ?? HEAD_PAGE);
  const matcher = new BatchMatcher(advisories, settings);
  const { light, heavy } = packProjects(
    await countRows(db, pairs, cutoff),
    page,
    settings.groupSets
  );
  const fallback: string[] = [];
  let fallbackGroups = 0;
  for (const ids of light) {
    const { rows, rawRows } = await readGroup(db, pairs, cutoff, ids, page);
    if (rawRows <= page) {
      await matchGroup(rows, matcher, sink);
      continue;
    }
    fallbackGroups++;
    for (const id of ids) fallback.push(id);
  }
  const runs: HeavyRun[] = [];
  for (const projectId of [...heavy, ...fallback].sort()) {
    runs.push(
      await matchHeavyProject(db, pairs, cutoff, projectId, page, matcher)
    );
    await flush(matcher, sink);
  }
  if (runs.length > 0)
    logger.info('Supply-chain re-match read heavy projects set by set', {
      metadata: {
        projects: runs.length,
        fallbackGroups,
        fallbackProjects: fallback.length,
        heavy: runs.slice(0, LIMITED_LOGGED),
      },
    });
  return matcher.done();
}
