/**
 * The crawler cleanup job deletes in ID chunks on the batch client (not the API client), so a large backlog does
 * not become one statement that exceeds statement_timeout.
 * @vitest-environment node
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import {
  DELETE_BATCH_SIZE,
  MIN_DELETE_BATCH_SIZE,
} from '@/app/lib/db/batched-delete';

const h = vi.hoisted(() => ({
  batch: {
    securityNews: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn(),
    },
    vendorIncident: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn(),
    },
    $executeRaw: vi.fn().mockResolvedValue(0),
    $queryRaw: vi.fn().mockResolvedValue([]),
    jobQueue: { findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
    systemMetrics: { findMany: vi.fn(), deleteMany: vi.fn() },
  },
  shared: {
    securityNews: { deleteMany: vi.fn(), findMany: vi.fn() },
    jobQueue: { deleteMany: vi.fn() },
    systemMetrics: { deleteMany: vi.fn() },
  },
}));

vi.mock('@/app/lib/prisma-batch', () => ({
  batchPrisma: h.batch,
  getBatchPrisma: () => h.batch,
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: h.shared, default: h.shared }));
vi.mock('bullmq', () => ({ Worker: class {}, Queue: class {}, Job: class {} }));
vi.mock('@/app/api/_lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const rows = (n: number, prefix = 'r') =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i}` }));

describe('crawler-jobs processCleanupJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    (globalThis as { prismaBatch?: unknown }).prismaBatch = undefined;
  });

  it('removes news, jobs and metrics in ID chunks on the batch client until nothing is left', async () => {
    const full = rows(MIN_DELETE_BATCH_SIZE);
    h.batch.securityNews.findMany
      .mockResolvedValueOnce(full)
      .mockResolvedValueOnce(rows(7, 'tail'));
    h.batch.jobQueue.findMany.mockResolvedValueOnce(rows(3, 'job'));
    h.batch.systemMetrics.findMany.mockResolvedValueOnce([]);
    for (const m of [
      h.batch.securityNews,
      h.batch.jobQueue,
      h.batch.systemMetrics,
    ]) {
      m.deleteMany.mockImplementation(
        async ({ where }: { where: { id: { in: string[] } } }) => ({
          count: where.id.in.length,
        })
      );
    }
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');
    const result = await processCleanupJob({
      id: 'j1',
      data: { daysToKeep: 30 },
    } as never);

    expect(result).toEqual({
      deletedNews: MIN_DELETE_BATCH_SIZE + 7,
      deletedJobs: 3,
      deletedMetrics: 0,
      deletedSuspectedIncidents: 0,
    });
    expect(h.batch.securityNews.deleteMany).toHaveBeenCalledTimes(2);
    // a stable order and a bounded take on every select
    for (const [arg] of h.batch.securityNews.findMany.mock.calls) {
      expect(arg.orderBy).toEqual({ id: 'asc' });
      expect(arg.take).toBe(MIN_DELETE_BATCH_SIZE);
      expect(arg.select).toEqual({ id: true });
    }
    // jobs keep their status filter
    expect(
      h.batch.jobQueue.findMany.mock.calls[0][0].where.status.in
    ).toHaveLength(2);
    expect(h.shared.securityNews.deleteMany).not.toHaveBeenCalled();
    expect(h.shared.jobQueue.deleteMany).not.toHaveBeenCalled();
    expect(h.shared.systemMetrics.deleteMany).not.toHaveBeenCalled();
  });
});

describe('crawler-jobs processCleanupJob: suspected incidents (365 days)', () => {
  const NOW = new Date('2026-11-14T00:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    (globalThis as { prismaBatch?: unknown }).prismaBatch = undefined;
    for (const m of [
      h.batch.securityNews,
      h.batch.vendorIncident,
      h.batch.jobQueue,
      h.batch.systemMetrics,
    ])
      m.findMany.mockResolvedValue([]);
    h.batch.vendorIncident.deleteMany.mockImplementation(
      async ({ where }: { where: { id: { in: string[] } } }) => ({
        count: where.id.in.length,
      })
    );
  });
  afterEach(() => vi.useRealTimers());

  const run = async (data: Record<string, unknown> = {}) => {
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');
    return processCleanupJob({ id: 'ji', data } as never);
  };

  it('selects only suspected news incidents created before 365 days that no team acknowledged within the last 365 days, whatever daysToKeep is', async () => {
    h.batch.vendorIncident.findMany.mockResolvedValueOnce([{ id: 'i1' }]);
    const result = await run({ daysToKeep: 7 });

    expect(result.deletedSuspectedIncidents).toBe(1);
    const where = h.batch.vendorIncident.findMany.mock.calls[0][0].where;
    const cutoff = new Date(NOW.getTime() - 365 * DAY);
    expect(where).toEqual({
      confidence: 'suspected',
      sourceKind: 'news',
      createdAt: { lt: cutoff },
      notices: { none: { acknowledgedAt: { gte: cutoff } } },
    });
    // the delete repeats the condition: a row confirmed or acknowledged since the select is not deleted
    expect(h.batch.vendorIncident.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['i1'] }, ...where },
    });
    const arg = h.batch.vendorIncident.findMany.mock.calls[0][0];
    expect(arg.orderBy).toEqual({ id: 'asc' });
    expect(arg.select).toEqual({ id: true });
  });

  it('keeps the boundaries exact: exactly 365 days old, or acknowledged exactly 365 days ago, is kept', async () => {
    await run();
    const where = h.batch.vendorIncident.findMany.mock.calls[0][0].where;
    const lt = (where.createdAt as { lt: Date }).lt;
    const gte = (where.notices.none.acknowledgedAt as { gte: Date }).gte;
    const at = (ms: number) => new Date(NOW.getTime() - 365 * DAY - ms);
    expect(at(1) < lt).toBe(true); // 365 days and 1 ms old: deleted
    expect(at(0) < lt).toBe(false); // exactly 365 days: kept
    expect(at(-1) < lt).toBe(false); // younger: kept
    expect(at(0) >= gte).toBe(true); // acknowledged exactly 365 days ago: still counts, kept
    expect(at(1) >= gte).toBe(false); // acknowledged earlier: no longer counts
  });

  it('logs counts and the cutoff only (no title, no link)', async () => {
    h.batch.vendorIncident.findMany.mockResolvedValueOnce([{ id: 'i1' }]);
    const { logger } = await import('@/app/api/_lib/logger');
    await run();
    const calls = (logger.info as ReturnType<typeof vi.fn>).mock.calls.filter(
      c => c[0] === 'suspected incident retention'
    );
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual({
      stage: 'vendor_incidents',
      deleted: 1,
      cutoff: new Date(NOW.getTime() - 365 * DAY).toISOString(),
      retentionDays: 365,
    });
  });

  it('a failing stage does not stop the others (each is independent), and the job fails at the end', async () => {
    h.batch.vendorIncident.findMany.mockRejectedValue(new Error('db down'));
    await expect(run()).rejects.toThrow('vendor_incidents');
    expect(h.batch.jobQueue.findMany).toHaveBeenCalled();
  });
});
