// @vitest-environment node
/**
 * ceviora_auth_refresh_waited_total counts the refreshes that waited for the next second (no label, starts at 0).
 */
import { describe, expect, it } from 'vitest';

const series = (value: number) =>
  new RegExp(`^ceviora_auth_refresh_waited_total(\\{[^}]*\\})? ${value}$`, 'm');

describe('ceviora_auth_refresh_waited_total', () => {
  it('is exposed at 0, counts each wait, and adds no result label to the refresh counter', async () => {
    const { metricsRegistry } = await import('@/app/lib/monitoring/metrics');
    const { countRefreshWaited } =
      await import('@/app/api/_lib/auth/refresh-metrics');
    expect(await metricsRegistry.metrics()).toMatch(series(0));
    countRefreshWaited();
    countRefreshWaited();
    const text = await metricsRegistry.metrics();
    expect(text).toMatch(series(2));
    expect(text).not.toMatch(/result="waited"/);
  });
});
