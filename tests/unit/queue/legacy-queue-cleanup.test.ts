import { describe, expect, it, vi } from 'vitest';
import {
  cleanupLegacyQueues,
  isLegacySchedulerId,
  ORPHAN_QUEUES,
  type JobLike,
  type QueueLike,
} from '@/app/lib/legacy-queue-cleanup';

function fakeQueue(
  name: string,
  opts: {
    schedulers?: string[];
    jobs?: string[];
    counts?: Record<string, number>;
  } = {}
) {
  const jobs = (opts.jobs ?? []).map(
    (n): JobLike & { remove: ReturnType<typeof vi.fn> } => ({
      name: n,
      remove: vi.fn(async () => undefined),
    })
  );
  const queue = {
    name,
    getJobSchedulers: vi.fn(async () =>
      (opts.schedulers ?? []).map(key => ({ key }))
    ),
    removeJobScheduler: vi.fn(async () => true),
    getJobs: vi.fn(async () => jobs),
    getJobCounts: vi.fn(async () => opts.counts ?? {}),
    obliterate: vi.fn(async () => undefined),
  };
  return { queue: queue as unknown as QueueLike & typeof queue, jobs };
}

function world() {
  const queues = new Map<string, ReturnType<typeof fakeQueue>>();
  queues.set(
    'crawler',
    fakeQueue('crawler', {
      schedulers: ['nvd-sync', 'rss-sync', 'source-abc', 'something-else'],
      jobs: ['fetch-nvd', 'fetch-rss', 'npm-audit-scan', 'unknown-job'],
    })
  );
  queues.set(
    'analytics',
    fakeQueue('analytics', { jobs: ['update-metrics', 'cleanup-old-data'] })
  );
  for (const name of ORPHAN_QUEUES) {
    queues.set(
      name,
      fakeQueue(name, {
        counts: name === 'reports' ? { waiting: 2, failed: 1 } : {},
      })
    );
  }
  const open = (name: string) => {
    const q = queues.get(name);
    if (!q) throw new Error(`unexpected queue ${name}`);
    return q.queue;
  };
  return { queues, open };
}

describe('isLegacySchedulerId', () => {
  it.each(['nvd-sync', 'rss-sync', 'full-aggregation', 'cleanup', 'source-1'])(
    'matches %s',
    id => expect(isLegacySchedulerId(id)).toBe(true)
  );
  it.each(['', 'osv-sync', 'vendor-incident', 'sources', 'my-source-x'])(
    'does not match %j',
    id => expect(isLegacySchedulerId(id)).toBe(false)
  );
});

describe('cleanupLegacyQueues', () => {
  it('a dry run reports what it would remove and removes nothing', async () => {
    const { queues, open } = world();
    const report = await cleanupLegacyQueues(open, false);
    expect(report.applied).toBe(false);
    expect(report.schedulers.map(s => s.id)).toEqual([
      'nvd-sync',
      'rss-sync',
      'source-abc',
    ]);
    expect(report.legacyJobs).toEqual([
      { queue: 'crawler', name: 'fetch-nvd', count: 1 },
      { queue: 'crawler', name: 'npm-audit-scan', count: 1 },
      { queue: 'analytics', name: 'update-metrics', count: 1 },
    ]);
    expect(report.orphanQueues).toEqual([{ queue: 'reports', jobs: 3 }]);
    for (const { queue, jobs } of queues.values()) {
      expect(queue.removeJobScheduler).not.toHaveBeenCalled();
      expect(queue.obliterate).not.toHaveBeenCalled();
      for (const j of jobs) expect(j.remove).not.toHaveBeenCalled();
    }
  });

  it('--apply removes the legacy schedulers, the removed job types and the orphan queues, and nothing else', async () => {
    const { queues, open } = world();
    await cleanupLegacyQueues(open, true);
    const crawler = queues.get('crawler')!;
    expect(crawler.queue.removeJobScheduler.mock.calls.map(c => c[0])).toEqual([
      'nvd-sync',
      'rss-sync',
      'source-abc',
    ]);
    const removed = (q: string) =>
      queues
        .get(q)!
        .jobs.filter(j => j.remove.mock.calls.length > 0)
        .map(j => j.name);
    expect(removed('crawler')).toEqual(['fetch-nvd', 'npm-audit-scan']);
    expect(removed('analytics')).toEqual(['update-metrics']);
    expect(queues.get('reports')!.queue.obliterate).toHaveBeenCalledWith({
      force: true,
    });
    // an empty orphan queue is left alone
    expect(queues.get('correlation')!.queue.obliterate).not.toHaveBeenCalled();
  });

  it('is idempotent: with nothing left it reports nothing', async () => {
    const queues = new Map<string, ReturnType<typeof fakeQueue>>();
    for (const name of ['crawler', 'analytics', ...ORPHAN_QUEUES]) {
      queues.set(name, fakeQueue(name));
    }
    const report = await cleanupLegacyQueues(n => queues.get(n)!.queue, true);
    expect(report.schedulers).toEqual([]);
    expect(report.legacyJobs).toEqual([]);
    expect(report.orphanQueues).toEqual([]);
  });
});
