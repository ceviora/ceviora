// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ctor = vi.fn();
const connect = vi.fn().mockResolvedValue(undefined);
vi.mock('ioredis', () => ({
  Redis: class {
    constructor(...args: unknown[]) {
      ctor(...args);
    }
    on = vi.fn();
    connect = connect;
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

describe('resetLoginRateLimit URL parsing', () => {
  it.each([
    ['scheme-less host:port', 'localhost:36379'],
    ['query port', 'redis://127.0.0.1?port=36379'],
    ['query port with slash', 'redis://127.0.0.1/?port=36379'],
    ['query path (unix socket)', 'redis://127.0.0.1/?path=/tmp/r.sock'],
    ['non-redis scheme', 'http://127.0.0.1:18379'],
    ['non-numeric db', 'redis://127.0.0.1:18379/abc'],
  ])('rejects %s without constructing ioredis', async (_name, url) => {
    vi.stubEnv('E2E_REDIS_URL', url);
    await expect(resetLoginRateLimit()).rejects.toThrow();
    expect(ctor).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('does not deny a REDIS_PORT that only the shell exports (the local gate does that)', async () => {
    vi.stubEnv('REDIS_PORT', '18379');
    vi.stubEnv('E2E_REDIS_URL', 'redis://127.0.0.1:18379');
    await resetLoginRateLimit();
    expect(ctor).toHaveBeenCalledTimes(1);
  });

  it('constructs ioredis from the parsed parts', async () => {
    vi.stubEnv('E2E_REDIS_URL', 'rediss://user%40x:p%3Aw@127.0.0.1:18379/2');
    await resetLoginRateLimit();
    expect(ctor).toHaveBeenCalledTimes(1);
    const arg = ctor.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg).toMatchObject({
      host: '127.0.0.1',
      port: 18379,
      username: 'user@x',
      password: 'p:w',
      db: 2,
      tls: {},
      lazyConnect: true,
    });
    expect(ctor.mock.calls[0]).toHaveLength(1);
  });

  it('defaults to port 6379 db 0 without tls', async () => {
    vi.stubEnv('BASE_PORT_OFFSET', '14000');
    vi.stubEnv('E2E_REDIS_URL', 'redis://localhost');
    await resetLoginRateLimit();
    const arg = ctor.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(arg).toMatchObject({ host: 'localhost', port: 6379, db: 0 });
    expect(arg).not.toHaveProperty('tls');
  });
});

describe('developmentRedisPorts', () => {
  const dirs: string[] = [];
  function root(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'fde7-env-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(dir, name), text);
    return dir;
  }
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('adds the integer REDIS_PORT of .env and .env.local', () => {
    const ports = developmentRedisPorts({
      root: root({
        '.env': 'REDIS_PORT=40000\n',
        '.env.local': 'REDIS_PORT="41000"\n',
      }),
      env: {},
    });
    expect(ports.has(40000)).toBe(true);
    expect(ports.has(41000)).toBe(true);
    expect(ports.has(36379)).toBe(true);
  });

  it('ignores a REDIS_PORT that is not an integer, and a missing file', () => {
    const ports = developmentRedisPorts({
      root: root({ '.env': 'REDIS_PORT=abc\n' }),
      env: {},
    });
    expect([...ports].sort()).toEqual([36379]);
  });

  it('does not add a REDIS_PORT that only the shell has', () => {
    const ports = developmentRedisPorts({
      root: root({}),
      env: { REDIS_PORT: '18379' },
    });
    expect(ports.has(18379)).toBe(false);
  });

  it('uses BASE_PORT_OFFSET from the shell or the files, else 30000', () => {
    expect(developmentRedisPorts({ root: root({}), env: {} }).has(36379)).toBe(
      true
    );
    expect(
      developmentRedisPorts({
        root: root({}),
        env: { BASE_PORT_OFFSET: '14000' },
      }).has(20379)
    ).toBe(true);
    expect(
      developmentRedisPorts({
        root: root({ '.env': 'BASE_PORT_OFFSET=15000\n' }),
        env: {},
      }).has(21379)
    ).toBe(true);
  });
});
