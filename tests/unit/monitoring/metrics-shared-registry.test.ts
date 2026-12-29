// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

// dist/server.js and each Next.js route chunk load app/lib/monitoring/metrics.ts as separate module instances
// (what server.ts writes did not reach the registry of the route bundles). vi.resetModules() models that.
async function loadTwice() {
  const first = await import('@/app/lib/monitoring/metrics');
  vi.resetModules();
  const second = await import('@/app/lib/monitoring/metrics');
  return { first, second };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('metrics shared across module instances', () => {
  it('keeps one metric object per name while each instance has its own registry', async () => {
    const { first, second } = await loadTwice();
    expect(second).not.toBe(first);
    expect(second.metricsRegistry).not.toBe(first.metricsRegistry);
    expect(second.forwardedHeaderIgnored).toBe(first.forwardedHeaderIgnored);
    expect(
      second.metricsRegistry.getSingleMetric('ceviora_websocket_connections')
    ).toBe(first.wsConnections);
  });

  it('shows a value written by one instance in the output read through the other', async () => {
    const { first, second } = await loadTwice();
    first.forwardedHeaderIgnored.inc();
    first.forwardedHeaderIgnored.inc();
    const text = await second.default.metrics();
    const line = text
      .split('\n')
      .find(l => l.startsWith('ceviora_forwarded_header_ignored_total'));
    expect(line).toBeDefined();
    expect(Number(line!.split(' ').pop())).toBeGreaterThanOrEqual(2);
  });

  it('writes a labelled gauge so that a series exists in the other instance', async () => {
    const { first, second } = await loadTwice();
    first.updateSystemMetrics();
    const json = await second.metricsRegistry.getMetricsAsJSON();
    const mem = json.find(m => m.name === 'ceviora_memory_usage_bytes');
    const heap = mem?.values.find(v => v.labels['type'] === 'heap_used');
    expect(heap?.value).toBeGreaterThan(0);
  });
});

describe('ceviora_cpu_usage_percent', () => {
  it('is CPU time over wall time, not accumulated CPU seconds', async () => {
    const m = await import('@/app/lib/monitoring/metrics');
    const t0 = Date.now() + 10_000;
    vi.spyOn(process, 'cpuUsage')
      .mockReturnValueOnce({ user: 1_000_000, system: 0 })
      .mockReturnValueOnce({ user: 1_500_000, system: 500_000 });
    m.updateSystemMetrics(t0);
    // 1 s of CPU (user 0.5 s + system 0.5 s) in 2 s of wall time = 50 %
    m.updateSystemMetrics(t0 + 2000);
    const json = await m.metricsRegistry.getMetricsAsJSON();
    const cpu = json.find(x => x.name === 'ceviora_cpu_usage_percent');
    expect(cpu?.values[0]?.value).toBeCloseTo(50, 5);
    vi.restoreAllMocks();
  });
});
