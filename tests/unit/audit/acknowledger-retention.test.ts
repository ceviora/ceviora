// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { ...logs, debug: vi.fn() },
}));

import { unlinkOldAcknowledgers } from '@/app/lib/audit/acknowledger-retention';

const NOW = new Date('2098-03-04T05:06:07.000Z');
const DAY = 24 * 60 * 60 * 1000;

type Call = { sql: string; values: unknown[] };

/** A db whose `$executeRaw` records each statement and answers from `answer(table, nth)`. */
function fakeDb(answer: (table: string, nth: number) => number | Error) {
  const calls: Call[] = [];
  const perTable = new Map<string, number>();
  const db = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        calls.push({ sql, values });
        const table = /UPDATE (\w+) d/.exec(sql)![1]!;
        const nth = (perTable.get(table) ?? 0) + 1;
        perTable.set(table, nth);
        const out = answer(table, nth);
        if (out instanceof Error) throw out;
        return out;
      }
    ),
  };
  return { db, calls };
}

describe('unlinkOldAcknowledgers', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it('goes through the three tables in this order, one statement each when nothing is due', async () => {
    const { db, calls } = fakeDb(() => 0);
    const result = await unlinkOldAcknowledgers(db as never, { now: NOW });
    expect(calls.map(c => /UPDATE (\w+) d/.exec(c.sql)![1])).toEqual([
      'project_findings',
      'project_finding_periods',
      'team_incident_notices',
    ]);
    expect(result.tables).toEqual({
      project_findings: { updated: 0, truncated: false },
      project_finding_periods: { updated: 0, truncated: false },
      team_incident_notices: { updated: 0, truncated: false },
    });
  });

  it('uses the security period (default 365 days) as the cutoff, and the same cutoff twice in a statement', async () => {
    const { db, calls } = fakeDb(() => 0);
    await unlinkOldAcknowledgers(db as never, { now: NOW });
    const cutoff = new Date(NOW.getTime() - 365 * DAY).toISOString();
    for (const c of calls) {
      expect(c.values.filter(v => typeof v === 'string')).toEqual([
        cutoff,
        cutoff,
      ]);
    }
  });

  it('follows AUDIT_LOG_SECURITY_RETENTION_DAYS and an explicit period', async () => {
    vi.stubEnv('AUDIT_LOG_SECURITY_RETENTION_DAYS', '500');
    const env = fakeDb(() => 0);
    await unlinkOldAcknowledgers(env.db as never, { now: NOW });
    expect(env.calls[0]!.values).toContain(
      new Date(NOW.getTime() - 500 * DAY).toISOString()
    );
    const explicit = fakeDb(() => 0);
    await unlinkOldAcknowledgers(explicit.db as never, {
      now: NOW,
      securityDays: 800,
    });
    expect(explicit.calls[0]!.values).toContain(
      new Date(NOW.getTime() - 800 * DAY).toISOString()
    );
  });

  it('only sets the person to NULL and repeats the condition in the UPDATE', async () => {
    const { db, calls } = fakeDb(() => 0);
    await unlinkOldAcknowledgers(db as never, { now: NOW });
    for (const { sql } of calls) {
      expect(sql).toMatch(/SET "acknowledgedById" = NULL\b/);
      expect(sql.match(/SET /g)).toHaveLength(1);
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
      expect(sql).toContain('WITH due AS MATERIALIZED');
      expect(sql).toContain('d.id = ANY(ARRAY(SELECT id FROM due))');
      expect(sql).not.toMatch(/ORDER BY/);
      expect(sql.match(/"acknowledgedAt" < /g)).toHaveLength(2);
      expect(sql.match(/"acknowledgedById" IS NOT NULL/g)).toHaveLength(2);
      // no index fits a CASE: the rows are found by primary key whatever the statistics say
      expect(sql).toContain('AND CASE WHEN d."acknowledgedById" IS NOT NULL');
    }
  });

  it('continues while a batch is full and stops at the limit with truncated', async () => {
    const { db } = fakeDb((table, nth) =>
      table === 'project_findings' ? 3 : nth === 1 ? 1 : 0
    );
    const result = await unlinkOldAcknowledgers(db as never, {
      now: NOW,
      batchSize: 3,
      maxBatches: 4,
    });
    expect(result.tables.project_findings).toEqual({
      updated: 12,
      truncated: true,
    });
    expect(result.tables.project_finding_periods).toEqual({
      updated: 1,
      truncated: false,
    });
  });

  it('a failing table does not stop the others; the first failure is thrown last, and the log has no id', async () => {
    const leaked = 'user-0f3a9c finding-77';
    const boom = Object.assign(new Error(`insert ${leaked} failed`), {
      code: 'P2010',
    });
    const { db, calls } = fakeDb(table =>
      table === 'project_finding_periods' ? boom : 2
    );
    await expect(
      unlinkOldAcknowledgers(db as never, { now: NOW, batchSize: 5 })
    ).rejects.toBe(boom);
    expect(calls).toHaveLength(3);
    expect(logs.error).toHaveBeenCalledTimes(1);
    expect(logs.info).toHaveBeenCalledTimes(2);
    const everything = JSON.stringify([
      ...logs.info.mock.calls,
      ...logs.error.mock.calls,
    ]);
    expect(everything).not.toContain('user-0f3a9c');
    expect(everything).not.toContain('finding-77');
    expect(everything).toContain('project_finding_periods');
    expect(everything).toContain('P2010');
  });

  it('with two failures the first one is the one that is thrown', async () => {
    const first = new Error('first');
    const { db } = fakeDb(table =>
      table === 'team_incident_notices'
        ? new Error('last')
        : table === 'project_findings'
          ? first
          : 0
    );
    await expect(
      unlinkOldAcknowledgers(db as never, { now: NOW })
    ).rejects.toBe(first);
  });

  it('the log of a table has the counts only', async () => {
    const { db } = fakeDb(() => 0);
    await unlinkOldAcknowledgers(db as never, { now: NOW });
    expect(logs.info).toHaveBeenCalledWith('Acknowledger link retention', {
      metadata: { table: 'project_findings', updated: 0, truncated: false },
    });
  });
});
