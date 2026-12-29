// @vitest-environment node
/**
 * docker-compose.demo.yml and the Dockerfile `tools` target: the demo is apart from every other stack, publishes only
 * the app port on loopback, runs no fetching or sending job, and the tool that makes accounts stays out of the runtime image.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = join(__dirname, '..', '..', '..');
type Service = {
  ports?: string[];
  image?: string;
  container_name?: string;
  profiles?: string[];
  environment?: Record<string, string>;
  build?: { target?: string };
  entrypoint?: string[];
};
const demo = parse(
  readFileSync(join(ROOT, 'docker-compose.demo.yml'), 'utf8')
) as {
  name: string;
  services: Record<string, Service>;
  volumes: Record<string, { name: string }>;
  networks: { default: { name: string } };
};
const prod = parse(
  readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8')
) as typeof demo;
const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');

describe('docker-compose.demo.yml', () => {
  it('shares no project, volume, network, image or container name with the other stacks', () => {
    const others = [
      'docker-compose.yml',
      'docker-compose.dev.yml',
      'docker-compose.pilot.yml',
    ].map(f => readFileSync(join(ROOT, f), 'utf8'));
    const names = [
      demo.name,
      ...Object.values(demo.volumes).map(v => v.name),
      demo.networks.default.name,
      ...Object.values(demo.services).flatMap(s =>
        s.image?.startsWith('ceviora-') ? [s.image] : []
      ),
    ];
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const name of names) {
      expect(name).toContain('demo');
      for (const text of others) expect(text).not.toContain(name);
    }
    expect(
      Object.values(demo.services).every(s => s.container_name === undefined)
    ).toBe(true);
    expect(demo.services['app']!.image).not.toBe(prod.services['app']!.image);
  });

  it('publishes the app port only, on loopback, and has no worker', () => {
    const published = Object.entries(demo.services).flatMap(([name, s]) =>
      (s.ports ?? []).map(p => [name, p])
    );
    expect(published).toEqual([['app', '127.0.0.1:33000:33000']]);
    expect(demo.services['worker']).toBeUndefined();
  });

  it('turns every fetching, sending and deleting job off', () => {
    const env = demo.services['app']!.environment!;
    for (const name of [
      'ENABLE_CRAWLER_WORKER',
      'ENABLE_SCHEDULER',
      'OSV_SYNC_ENABLED',
      'SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED',
      'SUPPLY_CHAIN_RETENTION_ENABLED',
      'SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED',
      'VENDOR_INCIDENT_JOB_ENABLED',
      'EXTERNAL_NOTIFY_ENABLED',
      'GITHUB_APP_SYNC_ENABLED',
      'AUDIT_LOG_RETENTION_ENABLED',
      'CONTACT_DATA_RETENTION_ENABLED',
      'SESSION_RETENTION_ENABLED',
      'USER_NOTIFICATION_RETENTION_ENABLED',
    ])
      expect(env[name], name).toBe('false');
    expect(env['SMTP_HOST']).toBeUndefined();
    expect(env['NODE_ENV']).toBe('production');
    expect(env['TRUSTED_PROXY_HOPS']).toBe('0');
  });

  it('loads the sample data from the tools image only, with the explicit mark', () => {
    const seed = demo.services['seed']!;
    expect(seed.build?.target).toBe('tools');
    expect(seed.profiles).toEqual(['setup']);
    expect(seed.environment!['CEVIORA_DEMO_SEED']).toBe('load-the-demo-data');
    expect(
      demo.services['app']!.environment!['CEVIORA_DEMO_SEED']
    ).toBeUndefined();
    expect(demo.services['app']!.build?.target).toBeUndefined();
  });
});

describe('Dockerfile tools target', () => {
  it('has the tools target, and the runtime image copies neither scripts nor the demo seed', () => {
    expect(dockerfile).toMatch(/^FROM builder AS tools$/m);
    const runner = dockerfile.slice(dockerfile.indexOf('FROM base AS runner'));
    expect(runner).not.toMatch(/COPY[^\n]*(scripts|seed-demo|user-create)/);
    expect(runner).not.toContain('seed-demo');
  });

  it('runs the tools as the unprivileged user', () => {
    const tools = dockerfile.slice(
      dockerfile.indexOf('AS tools'),
      dockerfile.indexOf('FROM base AS runner')
    );
    expect(tools).toContain('USER node');
  });

  it('adds the tools service of the production compose as a profile only, connecting as the runtime role', () => {
    const tools = prod.services['tools']!;
    expect(tools.profiles).toEqual(['tools']);
    expect(tools.build?.target).toBe('tools');
    expect(tools.environment!['DATABASE_URL']).toContain('ceviora_app:');
    expect(tools.ports).toBeUndefined();
  });
});

it('leaves no unnamed volume behind: what the redis image declares as a volume is in memory', () => {
  const text = readFileSync(join(ROOT, 'docker-compose.demo.yml'), 'utf8');
  const redis = text.slice(
    text.indexOf('\n  redis:'),
    text.indexOf('\n  migrate:')
  );
  expect(redis).toMatch(/\n {4}tmpfs:\n {6}- \/data\n/);
});
