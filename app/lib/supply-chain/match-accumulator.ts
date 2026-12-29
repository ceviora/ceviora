/**
 * The components one project's match evaluates, built from rows read in any order and in pages (ADR-0023 section 5,
 * SEC-9). The answer is what planMatch (match.ts) gives for the whole set of rows, except that the components no
 * advisory names (cost 0 for both groups) are not in it: they cannot give a finding.
 *
 * It depends only on the distinct set of rows, not on the order, the page boundaries, repeated rows or when it pruned,
 * and it keeps at most `pruneAbove` + 1 components (1.5 x the limit + 1 by default), however many rows are fed:
 * - once the malicious and the vulnerable work together pass the limit, the vulnerable group is out for good (a flag):
 *   the rows only the vulnerable advisories name are dropped, and not read again;
 * - once the malicious work passes the limit, the malicious group is limited for good (a flag), and the components
 *   past the cheapest-first prefix (cost, then compareComponents order) are dropped: the prefix of a part of the rows
 *   is a superset of the prefix of all rows' cut, so a dropped component is never in the final plan.
 * `notEvaluated` comes from the flags, which count distinct components exactly while nothing is dropped.
 */
import {
  MAX_MATCH_EVALUATIONS,
  compareComponents,
  componentKey,
  cheapestOrder,
  cheapestPrefix,
  costOf,
  type Component,
  type EvaluationWeights,
  type NotEvaluated,
} from './match';

interface Entry {
  key: string;
  component: Component;
  /** The work of the component against the malicious group, and against the vulnerable group (0 once that is out). */
  malicious: number;
  vulnerable: number;
}

export interface AccumulatorOptions {
  /** The most (listed row or range, component) pairs one match evaluates. */
  limit?: number;
  /** Prune to the cheapest-first prefix when more components than this are kept (default 1.5 x limit). */
  pruneAbove?: number;
}

export interface ProjectPlan {
  notEvaluated: NotEvaluated;
  /** In compareComponents order, with the work of each against the malicious group (what matchPlan needs). */
  malicious: Component[];
  maliciousCosts: number[];
  vulnerable: Component[];
  /** The first ecosystem in code-point order over every row read, whatever its cost (the metrics label). */
  ecosystem: string | null;
}

const cost = (e: Entry) => e.malicious;
const tie = (a: Entry, b: Entry) => compareComponents(a.component, b.component);
const cheapestFirstOrder = cheapestOrder(cost, tie);

export class PlanAccumulator {
  private readonly entries = new Map<string, Entry>();
  private readonly limit: number;
  private readonly pruneAbove: number;
  private bothTotal = 0;
  private maliciousTotal = 0;
  private vulnerableOut = false;
  private maliciousOut = false;
  private ecosystem: string | null = null;
  /** The first component the last prune left out: it and every one after it (cost, then order) can never be kept. */
  private cutoff: Entry | null = null;

  constructor(
    private readonly weights: EvaluationWeights,
    options: AccumulatorOptions = {}
  ) {
    this.limit = options.limit ?? MAX_MATCH_EVALUATIONS;
    this.pruneAbove = options.pruneAbove ?? Math.floor(1.5 * this.limit);
  }

  /** The work the components fed so far would cost both groups of advisories (a bound of the findings they can give). */
  get work(): number {
    return this.bothTotal;
  }

  /** The components kept now (never above pruneAbove + 1 between two calls). */
  get retained(): number {
    return this.entries.size;
  }

  add(rows: readonly Component[]): void {
    for (const row of rows) this.addOne(row);
  }

  /** The plan. The accumulator is spent after it: the components it kept are released (call it once). */
  finish(): ProjectPlan {
    if (this.maliciousOut) this.prune();
    const sorted = [...this.entries.values()].sort((a, b) =>
      compareComponents(a.component, b.component)
    );
    this.entries.clear();
    const malicious = sorted.filter(e => e.malicious > 0);
    const notEvaluated: NotEvaluated = this.maliciousOut
      ? 'all'
      : this.vulnerableOut
        ? 'vulnerable'
        : 'none';
    return {
      notEvaluated,
      malicious: malicious.map(e => e.component),
      maliciousCosts: malicious.map(e => e.malicious),
      vulnerable:
        notEvaluated === 'none'
          ? sorted.filter(e => e.vulnerable > 0).map(e => e.component)
          : [],
      ecosystem: this.ecosystem,
    };
  }

  private addOne(row: Component): void {
    const eco = row.ecosystem.toLowerCase();
    if (this.ecosystem === null || eco < this.ecosystem) this.ecosystem = eco;
    const malicious = costOf(this.weights.malicious, row);
    const vulnerable = this.vulnerableOut
      ? 0
      : costOf(this.weights.vulnerable, row);
    if (malicious === 0 && vulnerable === 0) return;
    const key = componentKey(row);
    // Rows that differ only in the case of the ecosystem are one component, the first spelling is kept (as
    // uniqueComponents does; the rows of the database are lower case, so the spelling does not change a result)
    if (this.entries.has(key)) return;
    if (this.isPrunedAway({ key, component: row, malicious, vulnerable }))
      return;
    this.entries.set(key, { key, component: row, malicious, vulnerable });
    this.bothTotal += malicious + vulnerable;
    this.maliciousTotal += malicious;
    this.update();
  }

  /** After a prune, a component that orders at or after the first one left out cannot come back (its work only grows). */
  private isPrunedAway(entry: Entry): boolean {
    return (
      this.maliciousOut &&
      this.cutoff !== null &&
      cheapestFirstOrder(entry, this.cutoff) >= 0
    );
  }

  private update(): void {
    if (!this.maliciousOut && this.maliciousTotal > this.limit) {
      this.maliciousOut = true;
      this.dropVulnerable();
    } else if (!this.vulnerableOut && this.bothTotal > this.limit) {
      this.dropVulnerable();
    }
    if (this.maliciousOut && this.entries.size > this.pruneAbove) this.prune();
  }

  /** The vulnerable group is left out whole from now on: the components only it names are not kept. */
  private dropVulnerable(): void {
    this.vulnerableOut = true;
    for (const [key, entry] of this.entries) {
      if (entry.malicious === 0) this.entries.delete(key);
      else entry.vulnerable = 0;
    }
  }

  /** Keeps the cheapest components that fit the limit (ties in compareComponents order), the rule of planMatch. */
  private prune(): void {
    const { chosen, excluded } = cheapestPrefix(
      [...this.entries.values()],
      cost,
      tie,
      this.limit
    );
    this.entries.clear();
    for (const entry of chosen) this.entries.set(entry.key, entry);
    if (excluded !== null) this.cutoff = excluded;
  }
}
