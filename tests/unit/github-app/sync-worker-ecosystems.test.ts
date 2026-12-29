// @vitest-environment node
/**
 * The worker reads OSV_SYNC_ECOSYSTEMS once, at its first job, and hands it to the sync (ADR-0032 section 7): the same
 * worker runs the OSV sync, so the lockfiles read are the ecosystems whose advisories are mirrored.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runTick: vi.fn(async (..._args: unknown[]) => ({ tick: true })),
  runDaily: vi.fn(async (..._args: unknown[]) => ({ daily: true })),
}));

vi.mock('@/app/lib/github-app/sync-runner', () => ({
  runTick: mocks.runTick,
  runDaily: mocks.runDaily,
}));
vi.mock('@/app/lib/github-app/app-jwt', () => ({
  createFileSigner: vi.fn(() => ({ sign: async () => 'sig' })),
  appConfigProblem: vi.fn(async () => null),
}));
vi.mock('@/app/lib/github-app/client', () => ({ GithubClient: class {} }));
vi.mock('@/lib/prisma-client', () => ({
  createPrismaClient: vi.fn(() => ({ $disconnect: async () => undefined })),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

/** A fresh module (the value is read once per process), a job, and the ecosystems the sync was given. */
async function syncedFor(value: string | undefined): Promise<unknown> {
  vi.resetModules();
  mocks.runTick.mockClear();
  vi.stubEnv('GITHUB_APP_SYNC_ENABLED', 'true');
  vi.stubEnv('GITHUB_APP_ID', '123');
  if (value === undefined) vi.stubEnv('OSV_SYNC_ECOSYSTEMS', '');
  else vi.stubEnv('OSV_SYNC_ECOSYSTEMS', value);
  const worker = await import('@/app/workers/github-app-sync-worker');
  await worker.processGithubAppJob({ name: worker.GITHUB_APP_JOB_TICK });
  const [deps] = mocks.runTick.mock.calls[0] as unknown as [
    { syncedEcosystems?: unknown },
  ];
  return deps.syncedEcosystems;
}

describe('syncedEcosystems of the worker', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('unset and empty are npm only', async () => {
    expect(await syncedFor(undefined)).toEqual(['npm']);
    expect(await syncedFor('   ')).toEqual(['npm']);
  });

  it.each(['Crates.io', 'NPM', 'PyPI', 'unknown', 'pypi;crates.io', ',,'])(
    '%j names nothing known, so npm only (never mapped)',
    async value => {
      expect(await syncedFor(value)).toEqual(['npm']);
    }
  );

  it('the known keys, once each, in the order written', async () => {
    expect(await syncedFor('pypi, crates.io,pypi')).toEqual([
      'pypi',
      'crates.io',
    ]);
    expect(await syncedFor(['npm', 'pypi', 'crates.io'].join(','))).toEqual([
      'npm',
      'pypi',
      'crates.io',
    ]);
  });

  it('is read once: a later change of the variable does not move a running worker', async () => {
    vi.resetModules();
    vi.stubEnv('GITHUB_APP_SYNC_ENABLED', 'true');
    vi.stubEnv('GITHUB_APP_ID', '123');
    vi.stubEnv('OSV_SYNC_ECOSYSTEMS', 'pypi');
    const worker = await import('@/app/workers/github-app-sync-worker');
    mocks.runTick.mockClear();
    await worker.processGithubAppJob({ name: worker.GITHUB_APP_JOB_TICK });
    vi.stubEnv('OSV_SYNC_ECOSYSTEMS', 'crates.io');
    await worker.processGithubAppJob({ name: worker.GITHUB_APP_JOB_TICK });
    const seen = mocks.runTick.mock.calls.map(
      call => (call[0] as { syncedEcosystems: unknown }).syncedEcosystems
    );
    expect(seen).toEqual([['pypi'], ['pypi']]);
  });
});
