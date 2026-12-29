import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Rule {
  alert: string;
  expr: string;
  annotations?: { summary?: string };
}
const read = (path: string) => readFileSync(path, 'utf8');
const rules = (
  parse(read('config/prometheus-supply-chain-alerts.yml')) as {
    groups: Array<{ rules: Rule[] }>;
  }
).groups.flatMap(g => g.rules);

describe('pilot Prometheus evaluates the alert rules', () => {
  const pilot = parse(read('config/prometheus-pilot.yml')) as {
    rule_files?: string[];
  };
  const compose = parse(read('docker-compose.pilot.yml')) as {
    services: Record<string, { volumes?: unknown[]; command?: string[] }>;
  };
  const prom = compose.services['prometheus-pilot'];
  const mounts = (prom.volumes ?? []).filter(
    (v): v is string => typeof v === 'string'
  );

  it('every rule_files entry is mounted read-only from ./config', () => {
    expect(pilot.rule_files?.length).toBeGreaterThan(0);
    for (const entry of pilot.rule_files!) {
      const mount = mounts.find(m => m.endsWith(`:${entry}:ro`));
      expect(mount, entry).toMatch(/^\.\/config\/[^:]+\.yml:/);
    }
  });

  it('every mounted rule file exists on the host', () => {
    for (const entry of pilot.rule_files!) {
      const mount = mounts.find(m => m.endsWith(`:${entry}:ro`))!;
      expect(existsSync(mount.split(':')[0]), mount).toBe(true);
    }
  });

  it('the news alert file is one of the mounted rule files', () => {
    const sources = pilot.rule_files!.map(entry =>
      mounts.find(m => m.endsWith(`:${entry}:ro`))
    );
    expect(
      sources.some(s => s?.startsWith('./config/prometheus-news-alerts.yml:'))
    ).toBe(true);
  });

  it('the supply-chain alert file is one of the mounted rule files', () => {
    const sources = pilot.rule_files!.map(entry =>
      mounts.find(m => m.endsWith(`:${entry}:ro`))
    );
    expect(
      sources.some(s =>
        s?.startsWith('./config/prometheus-supply-chain-alerts.yml:')
      )
    ).toBe(true);
  });

  it('the 30 day review rule matches ADR-0027 and the retention covers 30d', () => {
    const rule = rules.find(r => r.alert === 'CevioraRefreshTokenReuseReview');
    expect(rule?.expr).toBe(
      'sum(increase(ceviora_auth_refresh_total{result="reuse"}[30d])) >= 3'
    );
    expect(rule?.annotations?.summary).toContain('ADR-0027');
    const flag = (prom.command ?? []).find(c =>
      c.startsWith('--storage.tsdb.retention.time=')
    );
    const match = /=(\d+)([dwy])$/.exec(flag ?? '');
    expect(match, flag).not.toBeNull();
    const days =
      Number(match![1]) * ({ d: 1, w: 7, y: 365 } as const)[match![2] as 'd'];
    expect(days).toBeGreaterThanOrEqual(30);
  });
});
