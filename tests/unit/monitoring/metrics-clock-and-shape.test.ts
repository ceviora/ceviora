// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const STORE = Symbol.for('ceviora.metrics.shared');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CPU percent clock', () => {
  it('does not depend on the wall clock', async () => {
    const m = await import('@/app/lib/monitoring/metrics');
    m.updateSystemMetrics();
    const set = vi.spyOn(m.cpuUsage, 'set');
    // the wall clock steps back by a day: the interval is measured on a monotonic clock
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 86_400_000);
    m.updateSystemMetrics();
    // the second sample was really taken (a wall-clock interval would be negative and skip the update)
    expect(set).toHaveBeenCalledTimes(1);
    const sampled = set.mock.calls[0]![0] as number;
    expect(Number.isFinite(sampled)).toBe(true);
    expect(sampled).toBeGreaterThanOrEqual(0);
    const json = await m.metricsRegistry.getMetricsAsJSON();
    const v = json.find(x => x.name === 'ceviora_cpu_usage_percent')?.values[0]
      ?.value;
    expect(v).toBe(sampled);
  });

  it('takes the sample time from performance.now by default', async () => {
    const m = await import('@/app/lib/monitoring/metrics');
    const spy = vi.spyOn(performance, 'now');
    m.updateSystemMetrics();
    expect(spy).toHaveBeenCalled();
  });
});

describe('shared metric store key', () => {
  it('carries the label names and buckets, so a changed shape is a new object', async () => {
    await import('@/app/lib/monitoring/metrics');
    const store = (
      globalThis as unknown as Record<symbol, Map<string, unknown>>
    )[STORE]!;
    const keys = [...store.keys()].map(
      k => JSON.parse(k) as [string, string[], number[] | null]
    );
    const ws = keys.find(k => k[0] === 'ceviora_websocket_connections');
    expect(ws?.[1]).toEqual(['namespace']);
    const duration = keys.find(k => k[0] === 'http_request_duration_seconds');
    expect(duration?.[2]).not.toBeNull();
  });

  it('does not reuse a metric stored for another shape of the same name', async () => {
    vi.resetModules();
    const store = (
      globalThis as unknown as Record<symbol, Map<string, unknown>>
    )[STORE]!;
    const stale = { stale: true };
    store.set(
      JSON.stringify(['ceviora_websocket_connections', ['old_label'], null]),
      stale
    );
    const m = await import('@/app/lib/monitoring/metrics');
    expect(m.wsConnections).not.toBe(stale);
    expect(
      m.metricsRegistry.getSingleMetric('ceviora_websocket_connections')
    ).toBe(m.wsConnections);
  });
});
