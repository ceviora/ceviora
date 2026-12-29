/**
 * What the job_queue part of the crawler cleanup asks the database: two selects (finished rows first, then the
 * unfinished ones), each with the same stable order, projection and bounded take.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  const empty = () => ({
    findMany: vi.fn().mockResolvedValue([]),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  });
  return {
    batch: {
      securityNews: empty(),
      vendorIncident: empty(),
      systemMetrics: empty(),
      jobQueue: empty(),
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

describe('crawler-jobs processCleanupJob: the job_queue selects', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it('selects twice: COMPLETED / FAILED, then RUNNING / PENDING / CANCELLED, each ordered, projected and bounded alike', async () => {
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');

    await processCleanupJob(
      { id: 'j1', data: { daysToKeep: 30 } } as never,
      new Date('2030-06-15T12:00:00.000Z')
    );

    const calls = h.batch.jobQueue.findMany.mock.calls.map(([arg]) => arg);
    expect(calls).toHaveLength(2);
    expect(calls[0].where.status.in).toEqual(['COMPLETED', 'FAILED']);
    expect(calls[1].where.status.in).toEqual([
      'RUNNING',
      'PENDING',
      'CANCELLED',
    ]);
    for (const arg of calls) {
      expect(arg.orderBy).toEqual({ id: 'asc' });
      expect(arg.select).toEqual({ id: true });
      expect(arg.take).toBeGreaterThan(0);
    }
    expect(calls[1].take).toBe(calls[0].take);
  });
});
