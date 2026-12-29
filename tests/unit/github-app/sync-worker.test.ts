import { UnrecoverableError } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  evaluated: [] as string[],
  runTick: vi.fn(async () => ({ tick: true })),
  runDaily: vi.fn(async () => ({ daily: true })),
  disconnect: vi.fn(async () => undefined),
  createPrismaClient: vi.fn(),
  configProblem: vi.fn(async (): Promise<string | null> => null),
  worker: { close: vi.fn(async () => undefined) },
  upsertJobScheduler: vi.fn(async () => undefined),
  createWorker: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@/app/lib/github-app/sync-runner', () => {
  mocks.evaluated.push('runner');
  return { runTick: mocks.runTick, runDaily: mocks.runDaily };
});
vi.mock('@/app/lib/github-app/app-jwt', () => {
  mocks.evaluated.push('signer');
  return {
    createFileSigner: vi.fn(() => ({ sign: async () => 'sig' })),
    appConfigProblem: mocks.configProblem,
  };
});
vi.mock('@/app/lib/github-app/client', () => ({ GithubClient: class {} }));
vi.mock('@/lib/prisma-client', () => ({
  createPrismaClient: mocks.createPrismaClient.mockImplementation(() => ({
    $disconnect: mocks.disconnect,
  })),
}));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: mocks.createWorker.mockImplementation(() => mocks.worker),
    getQueue: () => ({ upsertJobScheduler: mocks.upsertJobScheduler }),
  }),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    error: mocks.loggerError,
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  GITHUB_APP_DAILY_CRON,
  GITHUB_APP_JOB_DAILY,
  GITHUB_APP_JOB_TICK,
  GITHUB_APP_TICK_EVERY_MS,
  githubAppSyncEnabled,
  processGithubAppJob,
  startGithubAppSync,
  stopGithubAppSync,
} from '@/app/workers/github-app-sync-worker';

describe('github-app-sync worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.evaluated.length = 0;
    mocks.configProblem.mockResolvedValue(null);
    mocks.createPrismaClient.mockImplementation(() => ({
      $disconnect: mocks.disconnect,
    }));
    mocks.createWorker.mockImplementation(() => mocks.worker);
  });
  afterEach(async () => {
    await stopGithubAppSync();
    vi.unstubAllEnvs();
  });

  it('is off unless GITHUB_APP_SYNC_ENABLED is exactly true', () => {
    expect(githubAppSyncEnabled({})).toBe(false);
    expect(githubAppSyncEnabled({ GITHUB_APP_SYNC_ENABLED: '1' })).toBe(false);
    expect(githubAppSyncEnabled({ GITHUB_APP_SYNC_ENABLED: 'true' })).toBe(
      true
    );
  });

  it('with the flag off a job does nothing and loads neither the runner nor the signer', async () => {
    vi.stubEnv('GITHUB_APP_SYNC_ENABLED', '');
    expect(await processGithubAppJob({ name: GITHUB_APP_JOB_TICK })).toBeNull();
    expect(mocks.evaluated).toEqual([]);
    expect(mocks.createPrismaClient).not.toHaveBeenCalled();
  });

  it('an unknown job name and a missing App id are unrecoverable', async () => {
    vi.stubEnv('GITHUB_APP_SYNC_ENABLED', 'true');
    vi.stubEnv('GITHUB_APP_ID', '123');
    await expect(
      processGithubAppJob({ name: 'mystery' })
    ).rejects.toBeInstanceOf(UnrecoverableError);
    vi.stubEnv('GITHUB_APP_ID', '');
    await expect(
      processGithubAppJob({ name: GITHUB_APP_JOB_TICK })
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(mocks.runTick).not.toHaveBeenCalled();
  });

  it('runs the tick or the daily job with one client, signer, gate and database client per process', async () => {
    vi.stubEnv('GITHUB_APP_SYNC_ENABLED', 'true');
    vi.stubEnv('GITHUB_APP_ID', '123');
    expect(await processGithubAppJob({ name: GITHUB_APP_JOB_TICK })).toEqual({
      tick: true,
    });
    expect(await processGithubAppJob({ name: GITHUB_APP_JOB_DAILY })).toEqual({
      daily: true,
    });
    expect(mocks.runTick).toHaveBeenCalledTimes(1);
    expect(mocks.runDaily).toHaveBeenCalledTimes(1);
    const [first] = mocks.runTick.mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    const [second] = mocks.runDaily.mock.calls[0] as unknown as [
      Record<string, unknown>,
    ];
    expect(first.appId).toBe('123');
    expect(first.db).toBe(second.db);
    expect(first.gate).toBe(second.gate);
    expect(first.signer).toBe(second.signer);
    expect(first.client).toBe(second.client);
    expect(mocks.createPrismaClient).toHaveBeenCalledTimes(1);
    // its own pool, sized for the locks and the working connections
    expect(mocks.createPrismaClient.mock.calls[0]?.[1]).toEqual({ max: 6 });
  });

  it('schedules the tick and the daily job under fixed ids, once, however many times it is started', async () => {
    await startGithubAppSync();
    await startGithubAppSync();
    expect(mocks.createWorker).toHaveBeenCalledTimes(1);
    expect(mocks.createWorker.mock.calls[0]?.[2]).toEqual({ concurrency: 1 });
    expect(mocks.upsertJobScheduler).toHaveBeenCalledTimes(2);
    const calls = mocks.upsertJobScheduler.mock.calls as unknown as Array<
      [string, Record<string, unknown>, Record<string, unknown>]
    >;
    expect(calls[0]).toMatchObject([
      'github-app-sync-tick',
      { every: GITHUB_APP_TICK_EVERY_MS },
      { name: GITHUB_APP_JOB_TICK },
    ]);
    expect(calls[1]).toMatchObject([
      'github-app-sync-daily',
      { pattern: GITHUB_APP_DAILY_CRON, tz: 'UTC' },
      { name: GITHUB_APP_JOB_DAILY },
    ]);
  });

  it('does not start, and says why once, when the App id or key is not usable', async () => {
    mocks.configProblem.mockResolvedValue(
      'GITHUB_APP_ID is not set to the numeric App id'
    );
    await startGithubAppSync();
    expect(mocks.createWorker).not.toHaveBeenCalled();
    expect(mocks.upsertJobScheduler).not.toHaveBeenCalled();
    expect(mocks.loggerError).toHaveBeenCalledTimes(1);
    expect(String(mocks.loggerError.mock.calls[0]?.[0])).toContain(
      'GITHUB_APP_ID'
    );
  });

  it('stop closes the worker and the database client, and is safe to repeat', async () => {
    vi.stubEnv('GITHUB_APP_SYNC_ENABLED', 'true');
    vi.stubEnv('GITHUB_APP_ID', '123');
    await startGithubAppSync();
    await processGithubAppJob({ name: GITHUB_APP_JOB_TICK });
    await stopGithubAppSync();
    await stopGithubAppSync();
    expect(mocks.worker.close).toHaveBeenCalledTimes(1);
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  });
});
