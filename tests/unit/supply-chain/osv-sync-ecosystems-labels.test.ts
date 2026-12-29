// @vitest-environment node
/**
 * Metrics and the worker with more than one ecosystem (ADR-0032 section 1): an unknown ecosystem in osv_sync_runs is
 * labelled `other`, never `npm`; a job is run only for an ecosystem that OSV_SYNC_ECOSYSTEMS switches on now.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import { refreshOsvSyncMetrics } from '@/app/lib/supply-chain/metrics';
import { processOsvSyncJob } from '@/app/workers/osv-sync-worker';

afterEach(() => {
  vi.unstubAllEnvs();
});

const values = async (name: string) =>
  (await metricsRegistry.getSingleMetric(name)?.get())?.values ?? [];

describe('the sync metrics by ecosystem', () => {
  it('labels npm, pypi and an unknown ecosystem (as other)', async () => {
    const db = {
      osvSyncRun: {
        groupBy: async (args: { by: string[] }) =>
          args.by.length === 2
            ? [
                { ecosystem: 'npm', status: 'succeeded', _count: { _all: 2 } },
                { ecosystem: 'pypi', status: 'succeeded', _count: { _all: 5 } },
                { ecosystem: 'Go', status: 'failed', _count: { _all: 7 } },
              ]
            : [
                { ecosystem: 'pypi', _max: { startedAt: new Date(2_000_000) } },
                { ecosystem: 'Go', _max: { startedAt: new Date(3_000_000) } },
              ],
      },
    };
    await refreshOsvSyncMetrics(db as never);
    const runs = await values('ceviora_osv_sync_runs');
    const by = (ecosystem: string) =>
      runs.filter(v => v.labels['ecosystem'] === ecosystem);
    expect(by('npm').map(v => v.value)).toEqual([2]);
    expect(by('pypi').map(v => v.value)).toEqual([5]);
    expect(by('other').map(v => v.value)).toEqual([7]);
    const last = await values(
      'ceviora_osv_sync_last_success_timestamp_seconds'
    );
    expect(last.find(v => v.labels['ecosystem'] === 'pypi')?.value).toBe(2000);
    expect(last.find(v => v.labels['ecosystem'] === 'other')?.value).toBe(3000);
  });
});

describe('the worker runs a job only for an ecosystem switched on now', () => {
  it('refuses pypi while OSV_SYNC_ECOSYSTEMS does not name it', async () => {
    vi.stubEnv('OSV_SYNC_ECOSYSTEMS', '');
    await expect(processOsvSyncJob('pypi')).rejects.toThrow(
      'unsupported ecosystem'
    );
    vi.stubEnv('OSV_SYNC_ECOSYSTEMS', 'npm');
    await expect(processOsvSyncJob('pypi')).rejects.toThrow(
      'unsupported ecosystem'
    );
  });

  it('refuses the OSV spelling and anything that is not a registry key', async () => {
    vi.stubEnv('OSV_SYNC_ECOSYSTEMS', 'npm,pypi');
    for (const bad of ['PyPI', 'NPM', '../pypi', ''])
      await expect(processOsvSyncJob(bad)).rejects.toThrow(
        'unsupported ecosystem'
      );
  });
});
