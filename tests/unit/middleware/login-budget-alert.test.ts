/** The login budget alert fires within the window it looks at, and the metric it uses exists in the code. */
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
  .find(r => r.alert === 'CevioraLoginBudgetFull');

const minutes = (text: string) => Number(/^(\d+)m$/.exec(text)?.[1]);

describe('CevioraLoginBudgetFull', () => {
  it('has a `for` no longer than its range window, and both are 5 minutes or less', () => {
    expect(rule).toBeDefined();
    const window = /\[(\d+m)\]/.exec(rule!.expr)?.[1] ?? '';
    expect(minutes(rule!.for ?? '')).toBeLessThanOrEqual(minutes(window));
    expect(minutes(window)).toBeLessThanOrEqual(5);
  });

  it('uses a metric that the code exports', () => {
    const metric = /(ceviora_auth_login_busy_total)/.exec(rule!.expr)?.[1];
    expect(metric).toBe('ceviora_auth_login_busy_total');
    expect(
      readFileSync('app/api/_lib/auth/login-metrics.ts', 'utf8')
    ).toContain(metric!);
  });
});
