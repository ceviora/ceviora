/**
 * D5's out-of-scope row (CRO, 2026-12-06): `daysToKeep` of a cleanup job is validated before anything is removed. A
 * whole number of days from 0 to 3650 is accepted (default 90); a negative, fractional, non-numeric or too large value
 * fails the job without a delete.
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  const table = () => ({
    findMany: vi.fn().mockResolvedValue([]),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  });
  return {
    batch: {
      securityNews: table(),
      vendorIncident: table(),
      systemMetrics: table(),
      jobQueue: table(),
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
vi.mock('bullmq', () => ({
  Worker: class {},
  Queue: class {},
  Job: class {},
  UnrecoverableError: class UnrecoverableError extends Error {
    override name = 'UnrecoverableError';
  },
}));
vi.mock('@/app/api/_lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const NOW = new Date('2030-06-15T12:00:00.000Z');
const touched = () =>
  [
    h.batch.securityNews,
    h.batch.vendorIncident,
    h.batch.systemMetrics,
    h.batch.jobQueue,
  ].some(
    t => t.findMany.mock.calls.length + t.deleteMany.mock.calls.length > 0
  ) || h.batch.$executeRaw.mock.calls.length > 0;

describe('processCleanupJob: daysToKeep is validated before anything is removed', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it.each([-1, 1.5, '30', Number.NaN, 3651, null])(
    'rejects %s and removes nothing',
    async bad => {
      const { processCleanupJob } =
        await import('@/app/api/_lib/jobs/crawler-jobs');
      await expect(
        processCleanupJob({ id: 'j', data: { daysToKeep: bad } } as never, NOW)
      ).rejects.toMatchObject({
        name: 'UnrecoverableError',
        message: 'Invalid cleanup job data',
      });
      expect(touched()).toBe(false);
    }
  );

  it.each([0, 1, 90, 3650])('accepts %s', async ok => {
    const { processCleanupJob } =
      await import('@/app/api/_lib/jobs/crawler-jobs');
    await expect(
      processCleanupJob({ id: 'j', data: { daysToKeep: ok } } as never, NOW)
    ).resolves.toBeDefined();
    expect(h.batch.securityNews.findMany).toHaveBeenCalled();
  });

  it('uses 90 days when daysToKeep is not given', async () => {
    const { processCleanupJob, CleanupJobDataSchema } =
      await import('@/app/api/_lib/jobs/crawler-jobs');
    expect(CleanupJobDataSchema.parse({}).daysToKeep).toBe(90);
    await processCleanupJob({ id: 'j', data: {} } as never, NOW);
    const where = h.batch.securityNews.findMany.mock.calls[0]?.[0] as {
      where: { createdAt: { lt: Date } };
    };
    expect(where.where.createdAt.lt.toISOString()).toBe(
      '2030-03-17T12:00:00.000Z'
    );
  });
});
