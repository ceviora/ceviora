/**
 * docker-compose.yml: the ADR-0024 vendor incident job switch reaches both the app and the worker with the same value,
 * off by default; the feed fetch switch is not passed at all until the DNS rebinding pin is in (SEC-1).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const compose = parse(
  readFileSync(resolve(__dirname, '../../../docker-compose.yml'), 'utf8'),
  { merge: true }
) as { services: Record<string, { environment?: Record<string, unknown> }> };

describe('docker-compose.yml vendor incident switches', () => {
  it('the job switch is the same in the app and the worker, off by default', () => {
    const name = 'VENDOR_INCIDENT_JOB_ENABLED';
    const app = compose.services['app']!.environment?.[name];
    expect(app).toBe(`\${${name}:-false}`);
    expect(compose.services['worker']!.environment?.[name]).toBe(app);
  });

  it('the feed fetch switch is passed to no service', () => {
    for (const [name, service] of Object.entries(compose.services))
      expect(
        service.environment ?? {},
        `${name} must not get VENDOR_INCIDENT_FETCH_ENABLED`
      ).not.toHaveProperty('VENDOR_INCIDENT_FETCH_ENABLED');
  });
});
