/**
 * What the DB tests that read a plan share (new plan tests import from here instead of copying it again): the client
 * that explains the SQL a repository function sends instead of running it, and the plan node walkers.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';

export interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: PlanNode[];
}

export const flattenPlan = (node: PlanNode): PlanNode[] => [
  node,
  ...(node.Plans ?? []).flatMap(flattenPlan),
];

/** The rows the scans of `relation` went over (returned and filtered out), from an EXPLAIN (ANALYZE) plan. */
export const rowsReadOf = (nodes: PlanNode[], relation: string): number =>
  nodes
    .filter(n => n['Relation Name'] === relation)
    .reduce(
      (sum, n) =>
        sum +
        ((n['Actual Rows'] ?? 0) +
          (n['Rows Removed by Filter'] ?? 0) +
          (n['Rows Removed by Index Recheck'] ?? 0)) *
          (n['Actual Loops'] ?? 1),
      0
    );

/**
 * The same client, but the `$queryRaw` of a function is explained instead of run (the real SQL, the real values).
 * `getDb` is read at call time, so the proxy can be made before the client exists.
 */
export function explainingClient(
  getDb: () => PrismaClient,
  options: { analyze?: boolean } = {}
): PrismaClient {
  const prefix = options.analyze
    ? 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)'
    : 'EXPLAIN (FORMAT JSON)';
  return new Proxy({} as PrismaClient, {
    get(_target, prop) {
      const db = getDb();
      if (prop !== '$queryRaw') {
        const v = Reflect.get(db, prop) as unknown;
        return typeof v === 'function' ? v.bind(db) : v;
      }
      return async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.reduce(
          (sql, part, i) => sql + (i === 0 ? '' : `$${i}`) + part,
          ''
        );
        return db.$queryRawUnsafe(`${prefix} ${text}`, ...values);
      };
    },
  });
}

/** The nodes of the plan that `explainingClient` returned from a function that reads with `$queryRaw`. */
export const planNodesOf = (rows: unknown): PlanNode[] =>
  flattenPlan(
    (rows as Array<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>)[0]![
      'QUERY PLAN'
    ][0]!.Plan
  );
