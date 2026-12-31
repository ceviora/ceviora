// @vitest-environment node
/** The private key of the GitHub App reaches the worker, and only the worker (docs/github-app.md). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Service = { environment?: Record<string, string>; volumes?: unknown[] };
const { services } = parse(
  readFileSync(join(__dirname, '../../../docker-compose.yml'), 'utf8'),
  { merge: true }
) as { services: Record<string, Service> };
const mentions = (service: Service) =>
  /GITHUB_APP_PRIVATE_KEY|github-app\.pem/.test(JSON.stringify(service));

describe('the private key of the GitHub App in Docker Compose', () => {
  it('is given to the worker only', () => {
    const names = Object.keys(services).filter(name =>
      mentions(services[name]!)
    );
    expect(names).toEqual(['worker']);
  });

  it('is read-only, empty when it is not set, and never an empty directory', () => {
    expect(services.worker!.volumes).toEqual([
      {
        type: 'bind',
        source: '${GITHUB_APP_PRIVATE_KEY_HOST_FILE:-/dev/null}',
        target: '/run/github-app.pem',
        read_only: true,
        bind: { create_host_path: false },
      },
    ]);
    expect(services.worker!.environment!.GITHUB_APP_PRIVATE_KEY_FILE).toBe(
      '${GITHUB_APP_PRIVATE_KEY_FILE:-${GITHUB_APP_PRIVATE_KEY_HOST_FILE:+/run/github-app.pem}}'
    );
  });

  it('no other service gets a whole .env file, and the web has no mount', () => {
    for (const [name, service] of Object.entries(services))
      expect(service, name).not.toHaveProperty('env_file');
    expect(services.app).toBeDefined();
    expect(services.app).not.toHaveProperty('volumes');
  });
});
