import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Rule {
  alert: string;
  expr: string;
  for?: string;
  labels?: { severity?: string };
  annotations?: { summary?: string };
}
const doc = parse(
  readFileSync('config/prometheus-supply-chain-alerts.yml', 'utf8')
) as { groups: Array<{ name: string; rules: Rule[] }> };
const rules = doc.groups.flatMap(g => g.rules);

describe('config/prometheus-supply-chain-alerts.yml', () => {
  it('every rule has a unique name, an expression, a severity and a summary', () => {
    const names = rules.map(r => r.alert);
    expect(new Set(names).size).toBe(names.length);
    for (const rule of rules) {
      expect(rule.expr.trim().length, rule.alert).toBeGreaterThan(0);
      expect(rule.labels?.severity, rule.alert).toMatch(/^(warning|critical)$/);
      expect(rule.annotations?.summary, rule.alert).toBeTruthy();
    }
  });

  it('the GitHub App sync and the audit retention are alerted on gauges that exist', () => {
    const byName = Object.fromEntries(rules.map(r => [r.alert, r]));
    expect(byName['CevioraGithubAppSyncBehind']?.expr).toContain(
      'ceviora_github_app_sync_oldest_mark_age_seconds > 900'
    );
    expect(byName['CevioraGithubAppRepositoriesFailing']?.expr).toContain(
      'ceviora_github_app_repositories{sync_status=~"error|forbidden"}'
    );
    expect(byName['CevioraGithubAppRepositoriesFailing']?.for).toBe('1h');
    expect(byName['CevioraAuditLogRetentionOverdue']?.expr).toContain(
      'ceviora_audit_log_overdue_oldest_age_days'
    );
  });

  it('a reused refresh token is alerted on the counter the refresh route increments', () => {
    const rule = rules.find(r => r.alert === 'CevioraRefreshTokenReuse');
    expect(rule?.expr).toBe(
      'increase(ceviora_auth_refresh_total{result="reuse"}[15m]) > 0'
    );
    expect(
      readFileSync('app/api/_lib/auth/refresh-metrics.ts', 'utf8')
    ).toContain('ceviora_auth_refresh_total');
  });
});
