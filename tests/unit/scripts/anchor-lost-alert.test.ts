/**
 * SEC-1b: a lost anchor is a broken invariant (retention keeps the anchor sets), so it is alerted on the counter that
 * check-service increments.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { anchorLost } from '@/app/lib/supply-chain/metrics';

interface Rule {
  alert: string;
  expr: string;
  labels?: { severity?: string };
}

describe('the anchor-lost alert', () => {
  it('fires on any increase of the counter that check-service increments', async () => {
    const doc = parse(
      readFileSync('config/prometheus-supply-chain-alerts.yml', 'utf8')
    ) as { groups: Array<{ rules: Rule[] }> };
    const rule = doc.groups
      .flatMap(g => g.rules)
      .find(r => r.alert === 'CevioraSupplyChainAnchorLost');
    const name = (await anchorLost.get()).name;
    expect(name).toBe('ceviora_supply_chain_anchor_lost_total');
    expect(rule?.expr).toBe(`increase(${name}[1h]) > 0`);
    expect(rule?.labels?.severity).toBe('warning');
  });
});
