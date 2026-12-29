// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  COMPOSE_REDIS_PORTS,
  resetLoginRateLimit,
} from '../../../e2e/helpers/login-rate-limit';

const ROOT = join(__dirname, '..', '..', '..');

/** The host ports of every `127.0.0.1:<port>:6379` mapping in the compose files at the repository root. */
function composeRedisPorts(): Map<number, string> {
  const found = new Map<number, string>();
  for (const name of readdirSync(ROOT).filter(n =>
    /^docker-compose.*\.ya?ml$/.test(n)
  )) {
    const text = readFileSync(join(ROOT, name), 'utf8');
    for (const m of text.matchAll(/127\.0\.0\.1:(\d+):6379/g)) {
      found.set(Number(m[1]), name);
    }
  }
  return found;
}

describe('the Redis ports the e2e reset refuses', () => {
  const denied = COMPOSE_REDIS_PORTS;

  it('finds the Redis mappings of the compose files', () => {
    expect(composeRedisPorts().size).toBeGreaterThanOrEqual(3);
  });

  it.each([...composeRedisPorts()])(
    'denies the published port %i of %s',
    port => {
      expect(denied.has(port)).toBe(true);
    }
  );

  it.each([36382, 46379])('denies the throwaway-capable port %i', port => {
    expect(denied.has(port)).toBe(true);
  });

  it.each([36382, 46379])(
    'resetLoginRateLimit refuses E2E_REDIS_URL on port %i',
    async port => {
      vi.stubEnv('E2E_REDIS_URL', `redis://127.0.0.1:${port}`);
      try {
        await expect(resetLoginRateLimit()).rejects.toThrow(
          /development Redis/
        );
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );
});
