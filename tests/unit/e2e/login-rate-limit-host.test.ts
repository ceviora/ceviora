// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ctor = vi.fn();
vi.mock('ioredis', () => ({
  Redis: class {
    constructor(...args: unknown[]) {
      ctor(...args);
    }
    on = vi.fn();
    connect = vi.fn().mockResolvedValue(undefined);
    keys = vi.fn().mockResolvedValue([]);
    del = vi.fn();
    disconnect = vi.fn();
  },
}));

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  developmentRedisPorts,
  resetLoginRateLimit,
} from '../../../e2e/helpers/login-rate-limit';

beforeEach(() => {
  vi.stubEnv('E2E_REDIS_URL', '');
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('BASE_PORT_OFFSET', '');
  vi.stubEnv('REDIS_PORT', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('resetLoginRateLimit host check', () => {
  it.each([
    ['a container bridge address', 'redis://172.24.0.2:6379'],
    ['a remote host over tls', 'rediss://redis.example.com:6379'],
    ['a short loopback form that is not normalised', 'redis://127.1:18379'],
    ['a private network address', 'redis://10.0.0.5:18379'],
    [
      'a name that only starts with localhost',
      'redis://localhost.example.com:18379',
    ],
  ])('rejects %s without constructing ioredis', async (_name, url) => {
    vi.stubEnv('E2E_REDIS_URL', url);
    await expect(resetLoginRateLimit()).rejects.toThrow(/this machine/);
    expect(ctor).not.toHaveBeenCalled();
  });

  it.each([
    ['127.0.0.1', 'redis://127.0.0.1:18379', '127.0.0.1'],
    ['IPv6 loopback', 'redis://[::1]:18379', '::1'],
    ['localhost in capitals', 'redis://LOCALHOST:18379', 'LOCALHOST'],
  ])('accepts %s', async (_name, url, host) => {
    vi.stubEnv('E2E_REDIS_URL', url);
    await resetLoginRateLimit();
    expect(ctor).toHaveBeenCalledTimes(1);
    expect(ctor.mock.calls[0]?.[0]).toMatchObject({ host, port: 18379 });
  });
});

describe('developmentRedisPorts dev env files', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function root(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'rl-host-env-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(dir, name), text);
    return dir;
  }

  it('adds the REDIS_PORT and BASE_PORT_OFFSET of .env.development and .env.development.local', () => {
    const ports = developmentRedisPorts({
      root: root({
        '.env.development.local': 'REDIS_PORT=40000\n',
        '.env.development': 'BASE_PORT_OFFSET=15000\n',
      }),
      env: {},
    });
    expect(ports.has(40000)).toBe(true);
    expect(ports.has(6379 + 15000)).toBe(true);
  });

  it('reads the repository root by default (found from the helper)', () => {
    const repoRoot = join(__dirname, '..', '..', '..');
    expect(developmentRedisPorts({ env: {} })).toEqual(
      developmentRedisPorts({ root: repoRoot, env: {} })
    );
  });
});
