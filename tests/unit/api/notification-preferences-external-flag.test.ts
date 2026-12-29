/**
 * ADR-0031 section 4: GET /api/notifications/preferences tells the screen whether incidents reach Slack and webhooks
 * (`externalNotify`, the server's EXTERNAL_NOTIFY_ENABLED), and still requires a session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const verify = vi.fn();
const db = { notificationSetting: { findMany: vi.fn(async () => []) } };
vi.mock('@/app/lib/prisma', () => ({
  get prisma() {
    return db;
  },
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
  return GET(
    new NextRequest('http://localhost:33000/api/notifications/preferences')
  );
};

beforeEach(() => verify.mockResolvedValue({ id: 'u1', sub: 'u1' }));
afterEach(() => vi.unstubAllEnvs());

describe('GET externalNotify', () => {
  it('is false by default and unless the switch is exactly true', async () => {
    for (const v of ['', 'false', '1']) {
      vi.stubEnv('EXTERNAL_NOTIFY_ENABLED', v);
      expect((await (await get()).json()).externalNotify).toBe(false);
    }
  });

  it('is true while the switch is on, and the preferences are still there', async () => {
    vi.stubEnv('EXTERNAL_NOTIFY_ENABLED', 'true');
    const body = await (await get()).json();
    expect(body.externalNotify).toBe(true);
    expect(body.preferences).toHaveLength(5);
  });

  it('answers 401 without a session, and says nothing about the switch', async () => {
    verify.mockResolvedValue(null);
    vi.stubEnv('EXTERNAL_NOTIFY_ENABLED', 'true');
    const response = await get();
    expect(response.status).toBe(401);
    expect(JSON.stringify(await response.json())).not.toContain(
      'externalNotify'
    );
  });
});
