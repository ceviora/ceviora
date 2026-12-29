// @vitest-environment node
/**
 * Prisma's interactive-transaction timeouts (P2028) against a real PostgreSQL are timeouts for `isDbTimeoutError`
 * (so a route answers 503, not 500): a transaction past its `timeout`, and one that cannot get a connection within
 * `maxWait`.
 * A query that waits past pg's `connectionTimeoutMillis` for a free connection is not a P2028 (pg-pool rejects with
 * `timeout exceeded when trying to connect`), but `isDbTimeoutError` treats it as a timeout too.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/transaction-timeout.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { isDbTimeoutError, isTransactionTimeoutError } from '@/lib/db-errors';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

const failureOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the transaction to fail');
};

describe.skipIf(!url)('interactive transaction timeouts (PostgreSQL)', () => {
  let db: PrismaClient;
  let single: PrismaClient;
  let impatient: PrismaClient;

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    single = createPrismaClient({}, { connectionString: url, max: 1 });
    impatient = createPrismaClient(
      {},
      { connectionString: url, max: 1, connectionTimeoutMillis: 200 }
    );
  });

  afterAll(async () => {
    await db?.$disconnect();
    await single?.$disconnect();
    await impatient?.$disconnect();
  });

  it('a transaction that runs past its timeout fails with a timeout error', async () => {
    const error = await failureOf(() =>
      db.$transaction(
        async tx => {
          await new Promise(r => setTimeout(r, 50));
          await tx.$queryRaw`SELECT 1`;
        },
        { timeout: 10 }
      )
    );
    expect((error as { code?: string }).code).toBe('P2028');
    expect(isTransactionTimeoutError(error)).toBe(true);
    expect(isDbTimeoutError(error)).toBe(true);
  });

  it('a transaction that cannot get the only connection within maxWait fails with a timeout error', async () => {
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let holding!: () => void;
    const holdingP = new Promise<void>(r => (holding = r));
    const holder = single.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT 1`;
        holding();
        await held;
      },
      { timeout: 30_000 }
    );
    try {
      await holdingP;
      const error = await failureOf(() =>
        single.$transaction(async tx => tx.$queryRaw`SELECT 1`, {
          maxWait: 10,
        })
      );
      expect((error as { code?: string }).code).toBe('P2028');
      expect(isTransactionTimeoutError(error)).toBe(true);
      expect(isDbTimeoutError(error)).toBe(true);
    } finally {
      release();
      await holder;
    }
  });

  it("a query that waits longer than the pool allows for the only connection fails with a timeout error (pg-pool's own text)", async () => {
    // warm the only connection, so that the 200 ms below bounds the wait for a free one, not the first connect
    await impatient.$queryRaw`SELECT 1`;
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let holding!: () => void;
    const holdingP = new Promise<void>(r => (holding = r));
    const holder = impatient.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT 1`;
        holding();
        await held;
      },
      { timeout: 30_000 }
    );
    try {
      await holdingP;
      const error = await failureOf(() => impatient.$queryRaw`SELECT 1`);
      expect((error as Error).message).toBe(
        'timeout exceeded when trying to connect'
      );
      expect(isDbTimeoutError(error)).toBe(true);
    } finally {
      release();
      await holder;
    }
  });
});
