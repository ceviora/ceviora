/**
 * Prisma client for long-running batch work (data retention, cleanup jobs).
 *
 * The shared client (app/lib/prisma.ts) is tuned for the API path: statement_timeout 15 s, so a runaway query cannot
 * hold a pooled connection for long. Batch jobs use this separate, small pool with the long default of
 * createPrismaClient() (DATABASE_STATEMENT_TIMEOUT_MS, 10 min) and no short lock_timeout. It connects lazily, on the
 * first query, so importing it costs nothing in processes that never run a batch.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { createPrismaClient } from '@/lib/prisma-client';

declare global {
  var prismaBatch: PrismaClient | undefined;
}

const BATCH_POOL_MAX = 3;

function create(): PrismaClient {
  return createPrismaClient(
    {
      log: ['error'],
      errorFormat:
        process.env['NODE_ENV'] === 'production' ? 'minimal' : 'pretty',
    },
    { max: BATCH_POOL_MAX }
  );
}

let instance: PrismaClient | undefined = globalThis.prismaBatch;

/** The batch client, created on first use (one per process; reused across dev hot reloads). */
export function getBatchPrisma(): PrismaClient {
  if (!instance) {
    instance = create();
    if (process.env['NODE_ENV'] !== 'production')
      globalThis.prismaBatch = instance;
  }
  return instance;
}

/** Lazy proxy so callers can write `batchPrisma.securityNews.deleteMany(...)` like with the shared client. */
export const batchPrisma: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = getBatchPrisma() as unknown as Record<
      string | symbol,
      unknown
    >;
    const value = client[prop];
    return typeof value === 'function'
      ? (value as (...a: unknown[]) => unknown).bind(client)
      : value;
  },
});
