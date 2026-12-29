import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Port = string | { host_ip?: string; published?: string | number };
type Service = {
  image?: string;
  ports?: Port[];
  network_mode?: string;
  command?: string[];
  environment?: Record<string, string>;
};

const compose = parse(readFileSync('docker-compose.pilot.yml', 'utf8')) as {
  services: Record<string, Service>;
};
const images = Object.entries(compose.services)
  .filter(([, s]) => s.image)
  .map(([name, s]) => [name, s.image as string] as const);

// Short syntax `[ip:]host:container[/proto]` or long syntax `{ host_ip, published }`.
const hostBinding = (p: Port): { ip: string; port: string } => {
  if (typeof p !== 'string') {
    return { ip: p.host_ip ?? '', port: String(p.published ?? '') };
  }
  const parts = p.split(':');
  return parts.length >= 3
    ? { ip: parts[0], port: parts[1] }
    : { ip: '', port: parts[0] };
};

describe('pilot compose images are pinned', () => {
  it('has images to check', () => {
    expect(images.length).toBeGreaterThanOrEqual(4);
  });

  it.each(images)(
    '%s does not use latest or an untagged image',
    (_n, image) => {
      const ref = image.split('@')[0];
      const tag = ref.includes(':') ? ref.slice(ref.lastIndexOf(':') + 1) : '';
      expect(tag).not.toBe('');
      expect(tag).not.toBe('latest');
    }
  );

  it.each(['prometheus-pilot'])(
    '%s is pinned to a version and a digest',
    name => {
      expect(compose.services[name].image).toMatch(
        /:v?\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/
      );
    }
  );
});

describe('pilot services listen on loopback only', () => {
  const published = Object.entries(compose.services).flatMap(([name, s]) =>
    (s.ports ?? []).map(p => [name, hostBinding(p)] as const)
  );

  it('publishes ports', () => {
    expect(published.length).toBeGreaterThanOrEqual(3);
  });

  it.each(published)('%s publishes only on 127.0.0.1', (_n, b) => {
    expect(b.ip).toBe('127.0.0.1');
  });

  it('has no Mailhog service (removed 2026-11-21: nothing sends mail in the pilot)', () => {
    expect(compose.services['mailhog-pilot']).toBeUndefined();
    expect(
      images.some(([, image]) => image.toLowerCase().includes('mailhog'))
    ).toBe(false);
  });

  it('has no Grafana service (removed 2026-11-22: the pilot ships no dashboard)', () => {
    expect(compose.services['grafana-pilot']).toBeUndefined();
    expect(
      images.some(([, image]) => image.toLowerCase().includes('grafana'))
    ).toBe(false);
  });

  it('Prometheus (network_mode: host) binds 127.0.0.1', () => {
    const p = compose.services['prometheus-pilot'];
    expect(p.network_mode).toBe('host');
    expect(p.command).toContain('--web.listen-address=127.0.0.1:39091');
  });

  it('every network_mode: host service is checked above', () => {
    const hosts = Object.entries(compose.services)
      .filter(([, s]) => s.network_mode === 'host')
      .map(([n]) => n)
      .sort();
    expect(hosts).toEqual(['prometheus-pilot']);
  });
});

describe('pilot Prometheus scrapes app-pilot', () => {
  it('the ceviora-app target is the loopback port app-pilot publishes', () => {
    const b = hostBinding((compose.services['app-pilot'].ports ?? [])[0]);
    const prom = parse(readFileSync('config/prometheus-pilot.yml', 'utf8')) as {
      scrape_configs: Array<{
        job_name: string;
        static_configs: Array<{ targets: string[] }>;
      }>;
    };
    const app = prom.scrape_configs.find(j => j.job_name === 'ceviora-app');
    expect(app?.static_configs[0].targets).toEqual([`${b.ip}:${b.port}`]);
  });
});
