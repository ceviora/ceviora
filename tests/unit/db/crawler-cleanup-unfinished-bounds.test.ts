/**
 * #417 CRO-1 / CRO-2: the bounds of the unfinished-row cutoff. A RUNNING / PENDING row is removed only when it is
 * older than both the retention (daysToKeep) and the 24-hour floor (UNFINISHED_JOB_MIN_AGE_MS), so a live job is
 * never removed when daysToKeep is 0, and a stuck row is kept as long as a finished one.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = { id: string; status: string; createdAt: Date };

const h = vi.hoisted(() => {
  const state = {
    rows: [] as Row[],
  };
  const matches = (
    r: Row,
    where: {
      id?: { in: string[] };
      status?: { in: string[] };
      createdAt?: { lt: Date };
    } = {}
  ) =>
    (!where.id || where.id.in.includes(r.id)) &&
    (!where.status || where.status.in.includes(r.status)) &&
    (!where.createdAt || r.createdAt < where.createdAt.lt);
  const empty = () => ({
    findMany: vi.fn().mockResolvedValue([]),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  });
  const jobQueue = {
    findMany: vi.fn(async ({ where, take }: { where: never; take: number }) =>
      state.rows
        .filter(r => matches(r, where))
        .slice(0, take)
        .map(r => ({ id: r.id }))
    ),
    deleteMany: vi.fn(async ({ where }: { where: never }) => {
      const before = state.rows.length;
      state.rows = state.rows.filter(r => !matches(r, where));
      return { count: before - state.rows.length };
    }),
  };
  return {
    state,
    batch: {
      securityNews: empty(),
      vendorIncident: empty(),
      systemMetrics: empty(),
      jobQueue,
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: vi.fn().mockResolvedValue([]),
    },
  };
});

vi.mock('@/app/lib/prisma-batch', () => ({
  batchPrisma: h.batch,
  getBatchPrisma: () => h.batch,
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: {}, default: {} }));
vi.mock('bullmq', () => ({ Worker: class {}, Queue: class {}, Job: class {} }));
vi.mock('@/app/api/_lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const NOW = new Date('2030-06-15T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const msAgo = (n: number) => new Date(NOW.getTime() - n);
const ids = () => h.state.rows.map(r => r.id).sort();

describe('crawler-jobs processCleanupJob: the bounds of the unfinished-row cutoff', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('the floor is 24 hours', async () => {
    const { UNFINISHED_JOB_MIN_AGE_MS } =
      await import('@/app/api/_lib/jobs/crawler-jobs');
    expect(UNFINISHED_JOB_MIN_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('with daysToKeep 0: a row just under or exactly 24 hours old stays, one a millisecond older is removed (CRO-1)', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    h.state.rows = [
      {
        id: 'running-23h59m',
        status: 'RUNNING',
        createdAt: msAgo(DAY - 60_000),
      },
      { id: 'running-24h', status: 'RUNNING', createdAt: msAgo(DAY) },
      { id: 'running-24h+1ms', status: 'RUNNING', createdAt: msAgo(DAY + 1) },
      { id: 'pending-24h+1ms', status: 'PENDING', createdAt: msAgo(DAY + 1) },
    ];
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');

    await processCleanupJob(
      { id: 'j1', data: { daysToKeep: 0 } } as never,
      NOW
    );

    expect(ids()).toEqual(['running-23h59m', 'running-24h']);
  });

  it('with daysToKeep 90: a stuck row of 30 days stays, as long as a finished one (CRO-2)', async () => {
    h.state.rows = [
      { id: 'running-30d', status: 'RUNNING', createdAt: daysAgo(30) },
      { id: 'pending-30d', status: 'PENDING', createdAt: daysAgo(30) },
      { id: 'completed-30d', status: 'COMPLETED', createdAt: daysAgo(30) },
      { id: 'running-91d', status: 'RUNNING', createdAt: daysAgo(91) },
    ];
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');

    await processCleanupJob(
      { id: 'j2', data: { daysToKeep: 90 } } as never,
      NOW
    );

    expect(ids()).toEqual(['completed-30d', 'pending-30d', 'running-30d']);
  });
});
