import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

describe('pilot Prometheus listens on loopback only', () => {
  const compose = parse(readFileSync('docker-compose.pilot.yml', 'utf8')) as {
    services: Record<
      string,
      { command?: string[]; healthcheck?: { test?: string[] } }
    >;
  };
  const prom = compose.services['prometheus-pilot'];
  const command = prom.command ?? [];
  const listen = command
    .find(c => c.startsWith('--web.listen-address='))
    ?.split('=')[1];

  it('--web.listen-address binds 127.0.0.1', () => {
    const flag = command.find(c => c.startsWith('--web.listen-address='));
    expect(flag).toMatch(/^--web\.listen-address=127\.0\.0\.1:\d+$/);
  });

  it('the healthcheck and the self-scrape use the listen address', () => {
    expect(listen).toBeTruthy();
    expect(prom.healthcheck?.test?.join(' ')).toContain(`http://${listen}/`);
    const pilot = parse(
      readFileSync('config/prometheus-pilot.yml', 'utf8')
    ) as {
      scrape_configs: Array<{
        job_name: string;
        static_configs: Array<{ targets: string[] }>;
      }>;
    };
    const self = pilot.scrape_configs.find(j => j.job_name === 'prometheus');
    expect(self?.static_configs[0].targets).toEqual([listen]);
  });
});
