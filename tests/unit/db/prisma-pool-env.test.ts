/**
 * The pool settings of the shared client (app/lib/prisma.ts) go through lib/config/int-env.ts: digits only, a range
 * that keeps the seconds-to-milliseconds product inside a 32 bit timer, one warning per name without the given value.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logWarn = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/logger', () => ({
  logWarn,
  logError: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
  default: {},
}));
// The logger prints a warning through console.warn
const warn = vi.hoisted(() => vi.fn());

const adapterConfigs: Record<string, unknown>[] = [];
vi.mock('@prisma/adapter-pg', () => ({
  PrismaPg: class {
    constructor(config: Record<string, unknown>) {
      adapterConfigs.push(config);
    }
  },
}));
vi.mock('@/lib/generated/prisma/client', () => ({
  PrismaClient: class {
    $extends() {
      return this;
    }
  },
}));

const SECRET = 'secret-looking-value';
const KEYS = [
  'DATABASE_CONNECTION_LIMIT',
  'DATABASE_POOL_TIMEOUT',
  'DATABASE_CONNECTION_TIMEOUT',
  'DATABASE_API_STATEMENT_TIMEOUT_MS',
  'DATABASE_LOCK_TIMEOUT_MS',
  'DATABASE_STATEMENT_TIMEOUT_MS',
  'DATABASE_IDLE_TX_TIMEOUT_MS',
];

async function load(env: Record<string, string>) {
  vi.resetModules();
  (globalThis as { prisma?: unknown }).prisma = undefined;
  adapterConfigs.length = 0;
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  await import('@/app/lib/prisma');
  return adapterConfigs[0] as Record<string, unknown>;
}

describe('pool settings of the shared client', () => {
  beforeEach(() => {
    warn.mockClear();
    logWarn.mockClear();
    // The once-per-name marker lives on globalThis: each case starts without it
    delete (globalThis as Record<symbol, unknown>)[
      Symbol.for('ceviora.intEnvProblems')
    ];
    for (const key of KEYS) delete process.env[key];
    vi.spyOn(console, 'warn').mockImplementation(warn);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const key of KEYS) delete process.env[key];
  });

  it('defaults: 25 connections, 10 s (the larger of the two timeouts)', async () => {
    const config = await load({});
    expect(config).toMatchObject({ max: 25, connectionTimeoutMillis: 10_000 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('takes whole numbers: the pool size, and the larger timeout in seconds as milliseconds', async () => {
    const config = await load({
      DATABASE_CONNECTION_LIMIT: '7',
      DATABASE_POOL_TIMEOUT: '3',
      DATABASE_CONNECTION_TIMEOUT: '20',
    });
    expect(config).toMatchObject({ max: 7, connectionTimeoutMillis: 20_000 });
  });

  it.each(['10s', '2.5', '1e3', '+5', '25 # comment', '0', '-3', SECRET])(
    'DATABASE_CONNECTION_LIMIT=%j is the default 25 (a value with only a leading number is not taken) and warns',
    async value => {
      const config = await load({ DATABASE_CONNECTION_LIMIT: value });
      expect(config).toMatchObject({ max: 25 });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(
        'DATABASE_CONNECTION_LIMIT'
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
    }
  );

  it('DATABASE_CONNECTION_LIMIT with 20 digits is the default, not a pool of 1e20', async () => {
    const config = await load({ DATABASE_CONNECTION_LIMIT: '9'.repeat(20) });
    expect(config).toMatchObject({ max: 25 });
  });

  it.each([
    ['DATABASE_POOL_TIMEOUT', '10s'],
    ['DATABASE_POOL_TIMEOUT', '1e3'],
    ['DATABASE_POOL_TIMEOUT', '2.5'],
    ['DATABASE_CONNECTION_TIMEOUT', '+5'],
    ['DATABASE_CONNECTION_TIMEOUT', '5 # comment'],
    ['DATABASE_CONNECTION_TIMEOUT', SECRET],
  ])(
    '%s=%j is the default (10 s / 5 s in seconds) and warns',
    async (name, value) => {
      const config = await load({ [name]: value });
      expect(config).toMatchObject({ connectionTimeoutMillis: 10_000 });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(name);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
    }
  );

  it.each([
    ['DATABASE_POOL_TIMEOUT', '2147484'],
    ['DATABASE_CONNECTION_TIMEOUT', '2147484'],
  ])(
    '%s=%j (x 1000 would not fit a 32 bit timer, and every connection would time out after 1 ms) is the default',
    async (name, value) => {
      const config = await load({ [name]: value });
      expect(config).toMatchObject({ connectionTimeoutMillis: 10_000 });
    }
  );

  it('the last whole second that fits a 32 bit timer is taken', async () => {
    const config = await load({ DATABASE_POOL_TIMEOUT: '2147483' });
    expect(config).toMatchObject({ connectionTimeoutMillis: 2_147_483_000 });
  });

  it('API timeouts: the warning of a clamped value names the variable and the value in force, not the value given', async () => {
    const config = await load({
      DATABASE_API_STATEMENT_TIMEOUT_MS: '70000',
      DATABASE_LOCK_TIMEOUT_MS: '5',
    });
    expect(config).toMatchObject({
      statement_timeout: 60_000,
      lock_timeout: 100,
    });
    const messages = logWarn.mock.calls.map(c => String(c[0]));
    expect(messages).toEqual([
      'DATABASE_API_STATEMENT_TIMEOUT_MS is outside 100-60000 ms; using 60000 ms',
      'DATABASE_LOCK_TIMEOUT_MS is outside 100-60000 ms; using 100 ms',
    ]);
  });

  it('an unusable DATABASE_API_STATEMENT_TIMEOUT_MS is warned about once, without the value', async () => {
    await load({ DATABASE_API_STATEMENT_TIMEOUT_MS: SECRET });
    await load({ DATABASE_API_STATEMENT_TIMEOUT_MS: SECRET });
    const own = warn.mock.calls.filter(c =>
      /DATABASE_API_STATEMENT_TIMEOUT_MS/.test(String(c[0]))
    );
    expect(own).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
  });
});
