import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../../..');

type Compose = {
  services: Record<string, { environment?: Record<string, string> }>;
};
const load = (file: string): Compose =>
  parse(readFileSync(join(ROOT, file), 'utf8'), { merge: true }) as Compose;

describe('the unified rate limiter is on in the pilot, as in production', () => {
  it('app-pilot passes UNIFIED_RATE_LIMITING, on unless the operator says otherwise', () => {
    const env = load('docker-compose.pilot.yml').services['app-pilot']
      ?.environment;
    expect(env?.['UNIFIED_RATE_LIMITING']).toBe(
      '${UNIFIED_RATE_LIMITING:-true}'
    );
  });

  it('uses the same expression as the app of docker-compose.yml', () => {
    const prod = load('docker-compose.yml').services['app']?.environment;
    const pilot = load('docker-compose.pilot.yml').services['app-pilot']
      ?.environment;
    expect(pilot?.['UNIFIED_RATE_LIMITING']).toBe(
      prod?.['UNIFIED_RATE_LIMITING']
    );
  });
});
