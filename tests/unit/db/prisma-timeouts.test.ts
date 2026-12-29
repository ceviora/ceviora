/**
 * db-timeouts: statement / idle-in-transaction timeouts are sent as pg startup parameters (Prisma 6 ignored them
 * in the URL). Verified against a real PostgreSQL during development (SHOW statement_timeout, 57014 on overrun);
 * this pins the configuration passed to the pg pool, the strict env parsing and the timeout logging.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const logWarn = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/logger', () => ({
  logWarn,
  logError: vi.fn(),
  logInfo: vi.fn(),
  logDebug: vi.fn(),
  default: {},
}));

const adapterConfigs: Record<string, unknown>[] = [];
let extension: {
  query: { $allOperations: (a: Record<string, unknown>) => Promise<unknown> };
} | null = null;
vi.mock('@prisma/adapter-pg', () => ({
  PrismaPg: class {
    constructor(config: Record<string, unknown>) {
      adapterConfigs.push(config);
    }
  },
}));
vi.mock('@/lib/generated/prisma/client', () => ({
  PrismaClient: class {
    $extends(ext: typeof extension) {
      extension = ext;
      return this;
    }
  },
}));

describe('createPrismaClient timeouts', () => {
  beforeEach(() => {
    adapterConfigs.length = 0;
    extension = null;
    vi.resetModules();
    (globalThis as { prisma?: unknown }).prisma = undefined;
    (globalThis as { prismaBatch?: unknown }).prismaBatch = undefined;
    logWarn.mockClear();
    // vi.unstubAllEnvs does not always remove variables that were unset before the stub
    for (const key of [
      'DATABASE_STATEMENT_TIMEOUT_MS',
      'DATABASE_API_STATEMENT_TIMEOUT_MS',
      'DATABASE_LOCK_TIMEOUT_MS',
      'DATABASE_IDLE_TX_TIMEOUT_MS',
      'DATABASE_CONNECTION_LIMIT',
    ]) {
      delete process.env[key];
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('defaults: statement 10 min, idle in transaction 60 s', async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    createPrismaClient();
    expect(adapterConfigs[0]).toMatchObject({
      statement_timeout: 600_000,
      idle_in_transaction_session_timeout: 60_000,
    });
  });

  it.each([
    ['0', 0],
    ['30000', 30_000],
    [' 45000 ', 45_000],
    ['30s', 600_000],
    ['1e5', 600_000],
    ['-5', 600_000],
    ['2147483648', 600_000],
  ])(
    'DATABASE_STATEMENT_TIMEOUT_MS=%j -> %d (digits only, at most int32)',
    async (raw, expected) => {
      vi.stubEnv('DATABASE_STATEMENT_TIMEOUT_MS', raw);
      const { createPrismaClient } = await import('@/lib/prisma-client');
      createPrismaClient();
      expect(adapterConfigs[0]).toMatchObject({ statement_timeout: expected });
    }
  );

  it('per-client pool settings win over the defaults', async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    createPrismaClient({}, { statement_timeout: 5_000 });
    expect(adapterConfigs[0]).toMatchObject({ statement_timeout: 5_000 });
  });

  it('createPrismaClient() leaves lock_timeout to the server unless a client sets it', async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    createPrismaClient();
    expect(adapterConfigs[0]).not.toHaveProperty('lock_timeout');
  });

  it('the shared API client (app/lib/prisma): statement 15 s, lock 10 s, idle in tx 60 s, its own pool size', async () => {
    vi.stubEnv('DATABASE_CONNECTION_LIMIT', '7');
    await import('@/app/lib/prisma');
    expect(adapterConfigs[0]).toMatchObject({
      max: 7,
      statement_timeout: 15_000,
      lock_timeout: 10_000,
      idle_in_transaction_session_timeout: 60_000,
    });
  });

  it('the shared client reads DATABASE_API_STATEMENT_TIMEOUT_MS / DATABASE_LOCK_TIMEOUT_MS (strict, 0 = server default)', async () => {
    vi.stubEnv('DATABASE_API_STATEMENT_TIMEOUT_MS', '25000');
    vi.stubEnv('DATABASE_LOCK_TIMEOUT_MS', '0');
    await import('@/app/lib/prisma');
    expect(adapterConfigs[0]).toMatchObject({
      statement_timeout: 25_000,
      lock_timeout: 0,
    });
  });

  it.each(['10s', '1e4', '-1', '2147483648'])(
    'a malformed DATABASE_LOCK_TIMEOUT_MS=%j falls back to 10 s',
    async raw => {
      vi.stubEnv('DATABASE_LOCK_TIMEOUT_MS', raw);
      await import('@/app/lib/prisma');
      expect(adapterConfigs[0]).toMatchObject({ lock_timeout: 10_000 });
    }
  );

  it.each([
    ['50', 100],
    ['120000', 60_000],
    ['100', 100],
    ['60000', 60_000],
  ])(
    'clamps the API statement timeout %s to %d ms (and warns when it had to)',
    async (raw, expected) => {
      vi.stubEnv('DATABASE_API_STATEMENT_TIMEOUT_MS', raw);
      await import('@/app/lib/prisma');
      expect(adapterConfigs[0]).toMatchObject({ statement_timeout: expected });
      expect(
        logWarn.mock.calls.some(c => /outside 100-60000/.test(String(c[0])))
      ).toBe(Number(raw) !== expected);
    }
  );

  it('clamps the lock timeout too', async () => {
    vi.stubEnv('DATABASE_LOCK_TIMEOUT_MS', '5');
    await import('@/app/lib/prisma');
    expect(adapterConfigs[0]).toMatchObject({ lock_timeout: 100 });
  });

  it('in production 0 is invalid for the API client: the default is used and a warning is logged', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DATABASE_API_STATEMENT_TIMEOUT_MS', '0');
    vi.stubEnv('DATABASE_LOCK_TIMEOUT_MS', '0');
    await import('@/app/lib/prisma');
    expect(adapterConfigs[0]).toMatchObject({
      statement_timeout: 15_000,
      lock_timeout: 10_000,
    });
    expect(
      logWarn.mock.calls.filter(c => /would disable/.test(String(c[0])))
    ).toHaveLength(2);
  });

  it('warns once at startup when only the old DATABASE_STATEMENT_TIMEOUT_MS is set', async () => {
    vi.stubEnv('DATABASE_STATEMENT_TIMEOUT_MS', '90000');
    await import('@/app/lib/prisma');
    expect(
      logWarn.mock.calls.filter(c =>
        /no longer applies to the API client/.test(String(c[0]))
      )
    ).toHaveLength(1);
  });

  it('does not warn about the old variable when the new one is set', async () => {
    vi.stubEnv('DATABASE_STATEMENT_TIMEOUT_MS', '90000');
    vi.stubEnv('DATABASE_API_STATEMENT_TIMEOUT_MS', '20000');
    await import('@/app/lib/prisma');
    expect(logWarn).not.toHaveBeenCalled();
  });

  it('the shared client ignores DATABASE_STATEMENT_TIMEOUT_MS (that one is for batch / report clients)', async () => {
    vi.stubEnv('DATABASE_STATEMENT_TIMEOUT_MS', '90000');
    await import('@/app/lib/prisma');
    expect(adapterConfigs[0]).toMatchObject({ statement_timeout: 15_000 });
  });

  it('the batch client keeps the long default, a small pool and no lock_timeout, and connects lazily', async () => {
    const { batchPrisma, getBatchPrisma } =
      await import('@/app/lib/prisma-batch');
    expect(adapterConfigs).toHaveLength(0);
    getBatchPrisma();
    expect(adapterConfigs[0]).toMatchObject({
      max: 3,
      statement_timeout: 600_000,
    });
    expect(adapterConfigs[0]).not.toHaveProperty('lock_timeout');
    expect(getBatchPrisma()).toBe(getBatchPrisma());
    expect(batchPrisma).toBeDefined();
    expect(adapterConfigs).toHaveLength(1);
  });

  it('logs db.statement_timeout for SQLSTATE 57014 and rethrows', async () => {
    const error = Object.assign(new Error('Raw query failed. Code: `57014`'), {
      meta: { driverAdapterError: { cause: { code: '57014' } } },
    });
    const { logger } = await import('@/app/lib/monitoring/logger');
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const { createPrismaClient, isStatementTimeoutError } =
      await import('@/lib/prisma-client');
    createPrismaClient();
    await expect(
      extension!.query.$allOperations({
        model: 'Alert',
        operation: 'findMany',
        args: {},
        query: async () => {
          throw error;
        },
      })
    ).rejects.toBe(error);
    expect(isStatementTimeoutError(error)).toBe(true);
    expect(isStatementTimeoutError(new Error('unique constraint'))).toBe(false);
    expect(log.mock.calls.map(c => String(c[0])).join('\n')).toContain(
      '"event":"db.statement_timeout"'
    );
  });

  const counter = async (kind: string, model: string) => {
    const { dbTimeoutsTotal } = await import('@/app/lib/monitoring/metrics');
    const { values } = await dbTimeoutsTotal.get();
    return (
      values.find(v => v.labels['kind'] === kind && v.labels['model'] === model)
        ?.value ?? 0
    );
  };
  const run = async (error: unknown, model: string | undefined) => {
    const { logger } = await import('@/app/lib/monitoring/logger');
    vi.spyOn(logger, 'error').mockImplementation(() => {});
    const { createPrismaClient } = await import('@/lib/prisma-client');
    createPrismaClient();
    await expect(
      extension!.query.$allOperations({
        model,
        operation: 'findMany',
        args: {},
        query: async () => {
          throw error;
        },
      })
    ).rejects.toBe(error);
  };

  it('counts statement timeouts in ceviora_db_timeouts_total{kind="statement"} (raw queries as model "raw")', async () => {
    const before = await counter('statement', 'Alert');
    const beforeRaw = await counter('statement', 'raw');
    await run(
      Object.assign(new Error('x'), {
        meta: { driverAdapterError: { cause: { code: '57014' } } },
      }),
      'Alert'
    );
    await run(new Error('Raw query failed. Code: `57014`'), undefined);
    expect(await counter('statement', 'Alert')).toBe(before + 1);
    expect(await counter('statement', 'raw')).toBe(beforeRaw + 1);
  });

  it('logs db.lock_timeout and counts kind="lock" for SQLSTATE 55P03', async () => {
    const before = await counter('lock', 'Alert');
    const { logger } = await import('@/app/lib/monitoring/logger');
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    await run(
      Object.assign(new Error('x'), {
        meta: { driverAdapterError: { cause: { code: '55P03' } } },
      }),
      'Alert'
    );
    expect(await counter('lock', 'Alert')).toBe(before + 1);
    expect(log.mock.calls.map(c => String(c[0])).join('\n')).toContain(
      '"event":"db.lock_timeout"'
    );
  });

  it('does not count other database errors', async () => {
    const before = await counter('statement', 'Alert');
    await run(
      Object.assign(new Error('unique'), {
        meta: { driverAdapterError: { cause: { code: '23505' } } },
      }),
      'Alert'
    );
    expect(await counter('statement', 'Alert')).toBe(before);
  });
});
