import { describe, expect, it, vi } from 'vitest';
import {
  classifyFailedJob,
  runReplay,
  type ReplayJob,
  type ReplayQueue,
} from '@/app/lib/supply-chain/notify-replay';
import { SWEEP_HORIZON_MS } from '@/app/lib/supply-chain/suspicious-delivery';
import { SUSPICIOUS_ACTION } from '@/app/lib/supply-chain/suspicious';

const T0 = new Date('2026-11-01T00:00:00Z');
const NOW = new Date(T0.getTime() + 60_000);

interface Row {
  id?: string;
  action?: string;
  details?: unknown;
  createdAt?: Date;
}

function fakeDb(
  rows: Record<string, Row | null>,
  newer: Array<{ details: unknown }> = []
) {
  const findMany = vi.fn(async () => newer);
  const executeRaw = vi.fn(async () => 1);
  const db = {
    auditLog: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const r = rows[where.id];
        return (
          r && {
            id: where.id,
            action: r.action ?? SUSPICIOUS_ACTION,
            details: r.details,
            createdAt: r.createdAt ?? T0,
          }
        );
      },
      findMany,
    },
    $executeRaw: executeRaw,
  };
  return { db: db as never, findMany, executeRaw };
}

const base = {
  projectId: 'p1',
  kind: 'new-ref',
  scope: 'pull-request',
  notify: true,
};
const failedRow = { details: { ...base, deliveryFailed: true } };

describe('classifyFailedJob', () => {
  it('replays a failed row that nothing newer covers', async () => {
    const { db } = fakeDb({ a1: failedRow });
    expect((await classifyFailedJob(db, 'a1', NOW)).verdict).toBe('replay');
  });

  it('replays a row that was never closed (delivered false, not failed)', async () => {
    const { db } = fakeDb({
      a1: { details: { ...base, delivered: false, deliveryFailed: false } },
    });
    expect((await classifyFailedJob(db, 'a1', NOW)).verdict).toBe('replay');
  });

  it.each([
    ['delivered', { delivered: true }],
    ['superseded', { deliveryFailed: true, superseded: true }],
    ['expired', { deliveryFailed: true, expired: true }],
  ])('does not replay a %s row', async (verdict, extra) => {
    const { db } = fakeDb({ a1: { details: { ...base, ...extra } } });
    expect((await classifyFailedJob(db, 'a1', NOW)).verdict).toBe(verdict);
  });

  it('does not replay a suppressed detection (notify is not true)', async () => {
    const { db } = fakeDb({
      a1: { details: { ...base, notify: false, deliveryFailed: true } },
    });
    expect((await classifyFailedJob(db, 'a1', NOW)).verdict).toBe('not-notify');
  });

  it('does not replay when a later detection of the key is in flight or delivered', async () => {
    const { db } = fakeDb({ a1: failedRow }, [
      { details: { ...base, delivered: false } },
    ]);
    expect((await classifyFailedJob(db, 'a1', NOW)).verdict).toBe(
      'newer-detection'
    );
  });

  it('replays when the later detections of the key failed too', async () => {
    const { db } = fakeDb({ a1: failedRow }, [
      { details: { ...base, deliveryFailed: true } },
    ]);
    expect((await classifyFailedJob(db, 'a1', NOW)).verdict).toBe('replay');
  });

  it('looks for later rows of the same key inside the 24 hour window, with the three conditions', async () => {
    const { db, findMany } = fakeDb({ a1: failedRow });
    await classifyFailedJob(db, 'a1', NOW);
    expect(findMany).toHaveBeenCalledTimes(1);
    const arg = (findMany.mock.calls[0] as unknown as [any])[0];
    expect(arg.where.action).toBe(SUSPICIOUS_ACTION);
    expect(arg.where.resourceId).toBe('p1');
    expect(arg.where.createdAt.gt).toEqual(T0);
    expect(arg.where.createdAt.lte).toEqual(
      new Date(T0.getTime() + SWEEP_HORIZON_MS)
    );
    expect(arg.where.AND).toEqual([
      { details: { path: ['kind'], equals: 'new-ref' } },
      { details: { path: ['scope'], equals: 'pull-request' } },
      { details: { path: ['notify'], equals: true } },
    ]);
  });

  it('a row exactly 24 hours old is replayed, one millisecond older is stale', async () => {
    const { db } = fakeDb({ a1: failedRow });
    const at = (ms: number) => new Date(T0.getTime() + ms);
    expect(
      (await classifyFailedJob(db, 'a1', at(SWEEP_HORIZON_MS))).verdict
    ).toBe('replay');
    expect(
      (await classifyFailedJob(db, 'a1', at(SWEEP_HORIZON_MS + 1))).verdict
    ).toBe('stale');
  });

  it('refuses a missing row, a row of another action and a job without an id', async () => {
    const { db } = fakeDb({
      a1: null,
      a2: { action: 'other', details: {} },
    });
    expect((await classifyFailedJob(db, 'a1', NOW)).verdict).toBe('no-row');
    expect((await classifyFailedJob(db, 'a2', NOW)).verdict).toBe('no-row');
    expect((await classifyFailedJob(db, 42, NOW)).verdict).toBe('no-row');
  });
});

function job(id: string): ReplayJob & { isFailed(): Promise<boolean> } {
  return {
    id,
    name: 'suspicious-deliver',
    data: { auditId: id },
    attemptsMade: 5,
    failedReason: 'smtp',
    retry: vi.fn(async () => undefined),
    isFailed: async () => true,
  };
}
const queueOf = (jobs: ReturnType<typeof job>[]): ReplayQueue => ({
  getFailed: vi.fn(async () => jobs),
  getJob: vi.fn(async (id: string) => jobs.find(j => j.id === id)),
});

describe('runReplay', () => {
  it('dry-run lists and verdicts every job and changes nothing', async () => {
    const jobs = [job('a1'), job('a2')];
    const { db, executeRaw } = fakeDb({
      a1: failedRow,
      a2: { details: { ...base, delivered: true } },
    });
    const results = await runReplay(queueOf(jobs), db, {
      apply: false,
      now: NOW,
    });
    expect(results.map(r => [r.jobId, r.verdict, r.outcome])).toEqual([
      ['a1', 'replay', 'listed'],
      ['a2', 'delivered', 'skipped'],
    ]);
    expect(jobs[0]!.retry).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it('apply reopens the row and retries with resetAttemptsMade, only for `replay`', async () => {
    const jobs = [job('a1'), job('a2'), job('a3')];
    const { db, executeRaw } = fakeDb({
      a1: failedRow,
      a2: { details: { ...base, delivered: true } },
      a3: { details: { ...base, deliveryFailed: true, expired: true } },
    });
    const results = await runReplay(queueOf(jobs), db, {
      apply: true,
      now: NOW,
    });
    expect(results.map(r => r.outcome)).toEqual([
      'replayed',
      'skipped',
      'skipped',
    ]);
    expect(jobs[0]!.retry).toHaveBeenCalledWith('failed', {
      resetAttemptsMade: true,
    });
    expect(jobs[1]!.retry).not.toHaveBeenCalled();
    expect(jobs[2]!.retry).not.toHaveBeenCalled();
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it('two failed rows of the same key: only the latest is replayed, the older one is newer-detection', async () => {
    const jobs = [job('old'), job('new')];
    const { db } = fakeDb({
      old: { ...failedRow, createdAt: T0 },
      new: { ...failedRow, createdAt: new Date(T0.getTime() + 1000) },
    });
    // The later row of the key is itself failed, so it does not cover the older one in the database lookup
    const results = await runReplay(queueOf(jobs), db, {
      apply: true,
      now: NOW,
    });
    expect(results.map(r => [r.jobId, r.verdict, r.outcome])).toEqual([
      ['old', 'newer-detection', 'skipped'],
      ['new', 'replay', 'replayed'],
    ]);
    expect(jobs[0]!.retry).not.toHaveBeenCalled();
    expect(jobs[1]!.retry).toHaveBeenCalledTimes(1);
  });

  it('rows of different keys are both replayed', async () => {
    const jobs = [job('a1'), job('a2')];
    const { db } = fakeDb({
      a1: failedRow,
      a2: { details: { ...failedRow.details, projectId: 'p2' } },
    });
    const results = await runReplay(queueOf(jobs), db, {
      apply: true,
      now: NOW,
    });
    expect(results.map(r => r.outcome)).toEqual(['replayed', 'replayed']);
  });

  it('--job looks the job up, requires the failed state, and ignores the others', async () => {
    const jobs = [job('a1'), job('a2')];
    const { db } = fakeDb({ a1: failedRow, a2: failedRow });
    const queue = queueOf(jobs);
    const results = await runReplay(queue, db, {
      apply: true,
      onlyJob: 'a2',
      now: NOW,
    });
    expect(queue.getFailed).not.toHaveBeenCalled();
    expect(results.map(r => [r.jobId, r.outcome])).toEqual([
      ['a2', 'replayed'],
    ]);
    expect(jobs[0]!.retry).not.toHaveBeenCalled();

    const notFailed = job('a3');
    notFailed.isFailed = async () => false;
    const r2 = await runReplay(queueOf([notFailed]), db, {
      apply: true,
      onlyJob: 'a3',
      now: NOW,
    });
    expect(r2[0]).toMatchObject({ verdict: 'not-failed', outcome: 'skipped' });
    expect(notFailed.retry).not.toHaveBeenCalled();
    const r3 = await runReplay(queueOf([]), db, {
      apply: true,
      onlyJob: 'zzz',
      now: NOW,
    });
    expect(r3[0]).toMatchObject({ verdict: 'not-failed' });
  });

  it('a failing retry is reported as replay-failed and does not stop the others', async () => {
    const jobs = [job('a1'), job('a2')];
    jobs[0]!.retry = vi.fn(async () => {
      throw new Error('boom');
    });
    const { db } = fakeDb({
      a1: failedRow,
      a2: { details: { ...failedRow.details, projectId: 'p2' } },
    });
    const results = await runReplay(queueOf(jobs), db, {
      apply: true,
      now: NOW,
    });
    expect(results.map(r => r.outcome)).toEqual(['replay-failed', 'replayed']);
    expect(results[0]!.error).toBe('boom');
  });
});
