/**
 * The crawler cleanup job also removes job_queue rows that were left RUNNING or PENDING (a worker that died between
 * the create and the update of the row): past the retention they are as dead as a COMPLETED or FAILED one.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = { id: string; status: string; createdAt: Date };

const h = vi.hoisted(() => {
  const state = {
    rows: [] as Array<{ id: string; status: string; createdAt: Date }>,
  };
  const matches = (
    r: { id: string; status: string; createdAt: Date },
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
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 3_600_000);
const ids = () => h.state.rows.map(r => r.id).sort();

describe('crawler-jobs processCleanupJob: unfinished job_queue rows', () => {
  beforeEach(() => {
    vi.resetModules();
    h.state.rows = [
      { id: 'old-completed', status: 'COMPLETED', createdAt: daysAgo(200) },
      { id: 'old-failed', status: 'FAILED', createdAt: daysAgo(200) },
      { id: 'old-running', status: 'RUNNING', createdAt: daysAgo(200) },
      { id: 'old-pending', status: 'PENDING', createdAt: daysAgo(200) },
      { id: 'old-cancelled', status: 'CANCELLED', createdAt: daysAgo(200) },
      { id: 'new-running', status: 'RUNNING', createdAt: daysAgo(1) },
      { id: 'new-pending', status: 'PENDING', createdAt: daysAgo(1) },
      { id: 'new-cancelled', status: 'CANCELLED', createdAt: daysAgo(1) },
      { id: 'new-completed', status: 'COMPLETED', createdAt: daysAgo(1) },
    ];
  });

  it('removes the old rows in every status and keeps the recent ones', async () => {
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');

    const result = await processCleanupJob(
      { id: 'j1', data: { daysToKeep: 90 } } as never,
      NOW
    );

    expect(ids()).toEqual([
      'new-cancelled',
      'new-completed',
      'new-pending',
      'new-running',
    ]);
    expect(result.deletedJobs).toBe(5);
  });

  it('with daysToKeep 0 a job that started an hour ago is not removed; the finished rows and the day-old ones are', async () => {
    h.state.rows = [
      { id: 'running-1h', status: 'RUNNING', createdAt: hoursAgo(1) },
      { id: 'pending-1h', status: 'PENDING', createdAt: hoursAgo(1) },
      { id: 'completed-1h', status: 'COMPLETED', createdAt: hoursAgo(1) },
      { id: 'running-25h', status: 'RUNNING', createdAt: hoursAgo(25) },
    ];
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');

    await processCleanupJob(
      { id: 'j2', data: { daysToKeep: 0 } } as never,
      NOW
    );

    expect(ids()).toEqual(['pending-1h', 'running-1h']);
  });
});
