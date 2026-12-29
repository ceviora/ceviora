// @vitest-environment node
import { Counter } from 'prom-client';
import { describe, expect, it, vi } from 'vitest';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import {
  recordCiCheck,
  recordNotificationFailure,
  recordSuspicious,
  refreshOsvSyncMetrics,
} from '@/app/lib/supply-chain/metrics';

const values = async (name: string) =>
  (await metricsRegistry.getSingleMetric(name)!.get()).values;

describe('supply-chain metrics (PTL-5)', () => {
  it('maps a label value outside the fixed sets to a catch-all, so a label cannot carry an id', async () => {
    recordCiCheck('proj-1234' as never, 'tok_cvr_abcdef' as never, 0.01);
    recordSuspicious('ref/feature-x' as never);

    const labels = [
      ...(await values('ceviora_ci_check_total')),
      ...(await values('ceviora_ci_check_duration_seconds')),
      ...(await values('ceviora_supply_chain_suspicious_submissions_total')),
    ].flatMap(v => Object.values(v.labels).map(String));
    expect(labels.join('|')).not.toMatch(/proj-1234|cvr_abcdef|feature-x/);
    expect(
      (await values('ceviora_ci_check_total')).some(
        v => v.labels['result'] === 'error' && v.labels['status'] === 'none'
      )
    ).toBe(true);
  });

  it('counts suspicious submissions by kind', async () => {
    const read = async (kind: string) =>
      (await values('ceviora_supply_chain_suspicious_submissions_total')).find(
        v => v.labels['kind'] === kind
      )?.value ?? 0;
    const before = await read('components-dropped');

    recordSuspicious('components-dropped');

    expect(await read('components-dropped')).toBe(before + 1);
  });

  it('counts notification failures by channel only', async () => {
    recordNotificationFailure('email');
    recordNotificationFailure('whatever' as never);

    const channels = (
      await values('ceviora_supply_chain_notification_failures_total')
    ).map(v => v.labels['channel']);
    expect(channels).toContain('email');
    expect(channels).toContain('internal');
    expect(channels).not.toContain('whatever');
  });

  it('reuses a metric that is already registered when the module is evaluated again', async () => {
    vi.resetModules();
    const { metricsRegistry: fresh } =
      await import('@/app/lib/monitoring/metrics');
    const existing = new Counter({
      name: 'ceviora_ci_check_total',
      help: 'registered first',
      labelNames: ['result', 'status'],
      registers: [fresh],
    });

    const again = await import('@/app/lib/supply-chain/metrics');

    expect(again.ciCheckTotal).toBe(existing);
  });

  it('takes the sync series from osv_sync_runs for a scrape in the web process, without runs in progress', async () => {
    const asked: unknown[] = [];
    const db = {
      osvSyncRun: {
        groupBy: async (args: { by: string[]; where: unknown }) => (
          asked.push(args.where),
          args.by.length === 2
            ? [
                { ecosystem: 'npm', status: 'succeeded', _count: { _all: 3 } },
                { ecosystem: 'npm', status: 'failed', _count: { _all: 1 } },
              ]
            : [
                {
                  ecosystem: 'npm',
                  _max: { startedAt: new Date(1_750_000_000_000) },
                },
              ]
        ),
      },
    };

    await refreshOsvSyncMetrics(db as never);

    expect(asked[0]).toEqual({ status: { not: 'running' } });
    const runs = await values('ceviora_osv_sync_runs');
    expect(runs.find(v => v.labels['status'] === 'succeeded')?.value).toBe(3);
    expect(runs.find(v => v.labels['status'] === 'failed')?.value).toBe(1);
    expect(
      (await values('ceviora_osv_sync_last_success_timestamp_seconds'))[0]!
        .value
    ).toBe(1_750_000_000);
  });
});
