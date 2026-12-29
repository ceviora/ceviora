import { beforeAll, afterAll, afterEach } from 'vitest';
import { PrismaClient } from '@/lib/generated/prisma/client';
import '@testing-library/jest-dom/vitest';
import { createPrismaClient } from '@/lib/prisma-client';
import { decideDbReset, resolveDatabaseUrl } from './helpers/db-reset-guard';

// Type-safe environment setup for tests
process.env = {
  ...process.env,
  REDIS_URL: process.env['REDIS_URL'] || 'redis://localhost:46379',
  JWT_SECRET: 'test-secret-key-for-testing-0123456789abcdef',
  NEXT_PUBLIC_APP_URL: 'http://localhost:33000',
  NODE_ENV: 'test',
};

// Type guard utilities for tests
export function isNonNull<T>(
  value: T | null | undefined
): value is NonNullable<T> {
  return value != null;
}

export function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}

export function assertExists<T>(
  value: T | null | undefined,
  message?: string
): asserts value is NonNullable<T> {
  if (value == null) {
    throw new Error(message || 'Value must not be null or undefined');
  }
}

// Safe environment variable access
export function createTestEnvironment(overrides: Record<string, string>): void {
  process.env = { ...process.env, ...overrides };
}

// SEC-12: no default DB. Without DATABASE_URL we run DB-less (no connection) and DATABASE_URL points at an unreachable
// address. TRUNCATE is not done here (it would run per test file, in parallel with other files): see tests/global-setup.ts.
const dbDecision = decideDbReset(process.env);
process.env['DATABASE_URL'] = resolveDatabaseUrl(process.env);

// Prisma 7: connection comes from the pg driver adapter (DATABASE_URL) via createPrismaClient
export const prisma: PrismaClient = dbDecision.connect
  ? createPrismaClient()
  : (new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          throw new Error(
            `tests/setup: prisma.${String(prop)} used but DATABASE_URL is not set (${dbDecision.reason})`
          );
        },
      }
    ) as PrismaClient);

// with isolate:false another file's vi.mock('@/lib/prisma-client') can leak in, and createPrismaClient() then returns a
// stub without $connect / $disconnect: connect only a real client
const isRealClient = () =>
  dbDecision.connect &&
  typeof (prisma as { $connect?: unknown }).$connect === 'function';

beforeAll(async () => {
  if (isRealClient()) await prisma.$connect();
});

afterAll(async () => {
  if (isRealClient()) await prisma.$disconnect();
});

afterEach(async () => {
  // Clean up after each test if needed
});
