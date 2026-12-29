/**
 * The rate-limit fallback alert fires only on a sustained fallback (its `for` outlasts its range window, so the checks
 * counted at a start whose first connection is late do not fire it), and the metric it uses exists in the code.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const doc = parse(
  readFileSync('config/prometheus-supply-chain-alerts.yml', 'utf8')
) as {
  groups: Array<{
    rules: Array<{ alert: string; expr: string; for?: string }>;
  }>;
};
const rule = doc.groups
  .flatMap(g => g.rules)
  .find(r => r.alert === 'CevioraRateLimitFallback');

const minutes = (text: string) => Number(/^(\d+)m$/.exec(text)?.[1]);

describe('CevioraRateLimitFallback', () => {
  it('has a `for` longer than its range window (a sustained fallback), and the window is 5 minutes or less', () => {
    expect(rule).toBeDefined();
    const window = /\[(\d+m)\]/.exec(rule!.expr)?.[1] ?? '';
    expect(minutes(rule!.for ?? '')).toBeGreaterThan(minutes(window));
    expect(minutes(window)).toBeLessThanOrEqual(5);
  });

  it('uses a metric that the code exports, per limiter', () => {
    expect(rule!.expr).toContain('by (limiter)');
    const metric = /(ceviora_rate_limit_fallback_total)/.exec(rule!.expr)?.[1];
    expect(metric).toBe('ceviora_rate_limit_fallback_total');
    expect(
      readFileSync('app/api/_lib/middleware/redis-window.ts', 'utf8')
    ).toContain(metric!);
  });
});
