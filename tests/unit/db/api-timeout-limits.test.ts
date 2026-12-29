/**
 * The limits the API client really runs with, read for the CI check to narrow and never widen (ADR-0023 section 7).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {} }));
vi.mock('@/lib/generated/prisma/client', () => ({
  PrismaClient: class {
    $extends() {
      return this;
    }
  },
}));

const KEYS = [
  'DATABASE_API_STATEMENT_TIMEOUT_MS',
  'DATABASE_LOCK_TIMEOUT_MS',
  'NODE_ENV',
];

describe('apiStatementTimeoutMs / apiLockTimeoutMs', () => {
  beforeEach(() => {
    vi.resetModules();
    (globalThis as { prisma?: unknown }).prisma = undefined;
    for (const k of KEYS) vi.stubEnv(k, '');
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => vi.unstubAllEnvs());

  const load = () => import('@/app/lib/prisma');

  it('gives the defaults (15 s, 10 s) when nothing is set', async () => {
    const m = await load();
    expect(m.apiStatementTimeoutMs()).toBe(15_000);
    expect(m.apiLockTimeoutMs()).toBe(10_000);
  });

  it('gives the value the client runs with, clamped to 100 ms - 60 s', async () => {
    process.env['DATABASE_API_STATEMENT_TIMEOUT_MS'] = '5000';
    process.env['DATABASE_LOCK_TIMEOUT_MS'] = '50';
    const m = await load();
    expect(m.apiStatementTimeoutMs()).toBe(5_000);
    expect(m.apiLockTimeoutMs()).toBe(100);
    process.env['DATABASE_API_STATEMENT_TIMEOUT_MS'] = '999999';
    expect(m.apiStatementTimeoutMs()).toBe(60_000);
  });

  it('gives 0 (no limit set by the app) outside production, and the default in production', async () => {
    process.env['DATABASE_API_STATEMENT_TIMEOUT_MS'] = '0';
    process.env['DATABASE_LOCK_TIMEOUT_MS'] = '0';
    const m = await load();
    expect(m.apiStatementTimeoutMs()).toBe(0);
    expect(m.apiLockTimeoutMs()).toBe(0);
    vi.stubEnv('NODE_ENV', 'production');
    expect(m.apiStatementTimeoutMs()).toBe(15_000);
    expect(m.apiLockTimeoutMs()).toBe(10_000);
  });
});
