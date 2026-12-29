// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const read = (f: string) => readFileSync(path.join(ROOT, f), 'utf8');

describe('secret files stay out of the image and fail fast in compose', () => {
  it('.dockerignore excludes *-secret* files at any depth (config/metrics-scrape-secret)', () => {
    const lines = read('.dockerignore')
      .split('\n')
      .map(l => l.trim());
    expect(lines).toContain('**/*-secret*');
  });

  it('.gitignore excludes *-secret* files', () => {
    expect(read('.gitignore').split('\n').map(l => l.trim())).toContain('*-secret*');
  });

  it('the token file mounts of docker-compose.pilot.yml use the long syntax with create_host_path: false', () => {
    const compose = read('docker-compose.pilot.yml');
    // no short-syntax mount of the secret file (it would create a directory when the file is missing)
    expect(compose).not.toMatch(/-\s*\$\{METRICS_SCRAPE_TOKEN_HOST_FILE[^}]*\}:/);
    const mounts = compose.split(/\n(?=\s*- type: bind)/).filter(b => b.includes('METRICS_SCRAPE_TOKEN_HOST_FILE'));
    expect(mounts).toHaveLength(2); // Prometheus and the app read the same file
    for (const m of mounts) {
      expect(m).toMatch(/read_only:\s*true/);
      expect(m).toMatch(/create_host_path:\s*false/);
    }
  });

  it('Prometheus sends the token file as a Bearer credential', () => {
    const prom = read('config/prometheus-pilot.yml');
    expect(prom).toMatch(/authorization:\s*\n\s*type: Bearer\s*\n\s*credentials_file: \/etc\/prometheus\/metrics-scrape-token/);
  });
});
