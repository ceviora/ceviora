// @vitest-environment node
/**
 * ceviora_auth_refresh_total starts every series at 0 (ADR-0027): increase() needs a sample before the first reuse.
 */
import { describe, expect, it } from 'vitest';

// The registry adds default labels (app, env), so the result label is matched inside the braces
const series = (result: string, value: number) =>
  new RegExp(
    `^ceviora_auth_refresh_total\\{[^}]*result="${result}"[^}]*\\} ${value}$`,
    'm'
  );

describe('ceviora_auth_refresh_total', () => {
  it('exposes every result at 0 before the first refresh', async () => {
    const { metricsRegistry } = await import('@/app/lib/monitoring/metrics');
    await import('@/app/api/_lib/auth/refresh-metrics');
    const text = await metricsRegistry.metrics();
    for (const result of [
      'ok',
      'none',
      'invalid',
      'reuse',
      'raced',
      'revoked',
      'locked',
      'error',
    ]) {
      expect(text).toMatch(series(result, 0));
    }
  });

  it('counts from 0 and keeps the other series', async () => {
    const { metricsRegistry } = await import('@/app/lib/monitoring/metrics');
    const { countRefresh } =
      await import('@/app/api/_lib/auth/refresh-metrics');
    countRefresh('reuse');
    const text = await metricsRegistry.metrics();
    expect(text).toMatch(series('reuse', 1));
    expect(text).toMatch(series('ok', 0));
  });
});
