// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ctor = vi.fn();
const connect = vi.fn().mockResolvedValue(undefined);
const keys = vi.fn().mockResolvedValue(['rate_limit:/api/auth/login:x']);
const del = vi.fn().mockResolvedValue(1);
vi.mock('ioredis', () => ({
  Redis: class {
    constructor(...args: unknown[]) {
      ctor(...args);
    }
    on = vi.fn();
    connect = connect;
    keys = keys;
    del = del;
    disconnect = vi.fn();
  },
}));

import { resetLoginRateLimit } from '../../../e2e/helpers/login-rate-limit';

beforeEach(() => {
  vi.stubEnv('E2E_REDIS_URL', '');
  vi.stubEnv('REDIS_URL', '');
  vi.stubEnv('BASE_PORT_OFFSET', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('resetLoginRateLimit', () => {
  it('does not fall back to REDIS_URL', async () => {
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:18379');
    await expect(resetLoginRateLimit()).rejects.toThrow(/E2E_REDIS_URL/);
    expect(ctor).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('refuses the development Redis port', async () => {
    vi.stubEnv('E2E_REDIS_URL', 'redis://127.0.0.1:36379');
    await expect(resetLoginRateLimit()).rejects.toThrow(/development Redis/);
    expect(ctor).not.toHaveBeenCalled();
  });

  it('refuses 6379 + BASE_PORT_OFFSET', async () => {
    vi.stubEnv('BASE_PORT_OFFSET', '14000');
    vi.stubEnv('E2E_REDIS_URL', 'redis://127.0.0.1:20379');
    await expect(resetLoginRateLimit()).rejects.toThrow(/development Redis/);
    expect(ctor).not.toHaveBeenCalled();
  });

  it('rejects a URL that does not parse', async () => {
    vi.stubEnv('E2E_REDIS_URL', 'not a url');
    await expect(resetLoginRateLimit()).rejects.toThrow(/not a valid URL/);
    expect(ctor).not.toHaveBeenCalled();
  });

  it('clears the login counters on a throwaway Redis', async () => {
    vi.stubEnv('E2E_REDIS_URL', 'redis://127.0.0.1:18379');
    await resetLoginRateLimit();
    expect(keys).toHaveBeenCalledWith('rate_limit:/api/auth/login:*');
    expect(del).toHaveBeenCalledWith('rate_limit:/api/auth/login:x');
  });
});
