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

describe('the contact-data retention alert', () => {
  it('fires on the gauge the metrics route refreshes, like the audit-log one', () => {
    const rule = rules.find(
      r => r.alert === 'CevioraContactDataRetentionOverdue'
    );
    const audit = rules.find(
      r => r.alert === 'CevioraAuditLogRetentionOverdue'
    );
    expect(rule?.expr).toBe('ceviora_contact_data_overdue_oldest_age_days > 3');
    expect(rule?.for).toBe(audit?.for);
    expect(rule?.labels?.severity).toBe(audit?.labels?.severity);
    expect(rule?.annotations?.summary).toContain(
      'CONTACT_DATA_RETENTION_ENABLED'
    );
    expect(
      readFileSync('app/lib/teams/contact-data-retention.ts', 'utf8')
    ).toContain('ceviora_contact_data_overdue_oldest_age_days');
    expect(readFileSync('app/api/metrics/route.ts', 'utf8')).toContain(
      'refreshContactDataMetrics'
    );
  });
});
