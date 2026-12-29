/** GET /api/notifications/preferences says when no notice of a finding is sent, and nothing without a session. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const verify = vi.fn();
vi.mock('@/app/lib/prisma', () => ({
  prisma: { notificationSetting: { findMany: vi.fn(async () => []) } },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/app/api/_lib/auth', () => ({
  verifyAuth: vi.fn(),
  verifyAuthWithBearer: (...a: unknown[]) => verify(...a),
}));

const get = async () => {
  const { GET } = await import('@/app/api/notifications/preferences/route');
  const response = await GET(
    new NextRequest('http://localhost:33000/api/notifications/preferences')
  );
  return response.json();
};

beforeEach(() => {
  verify.mockResolvedValue({ id: 'u1', sub: 'u1' });
  vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', 'true');
  vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_SINCE', '2026-12-24T00:00:00Z');
  vi.stubEnv('SUPPLY_CHAIN_NOTIFY_QUEUE', '');
});
afterEach(() => vi.unstubAllEnvs());

it('is there only while notices are not sent', async () => {
  expect(await get()).not.toHaveProperty('noticesOff');
  vi.stubEnv('SUPPLY_CHAIN_NOTIFY_QUEUE', 'off');
  expect((await get()).noticesOff).toBe(true);
  vi.stubEnv('SUPPLY_CHAIN_NOTIFY_QUEUE', '');
  vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', 'false');
  expect((await get()).noticesOff).toBe(true);
});

it('says nothing without a session', async () => {
  verify.mockResolvedValue(null);
  vi.stubEnv('SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED', 'false');
  expect(await get()).not.toHaveProperty('noticesOff');
});
