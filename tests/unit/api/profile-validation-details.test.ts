/**
 * PR-H1 TDA-5: the profile route answers an invalid body with 400 and the Zod issues in `details` (it read
 * `error.errors`, which Zod 4 does not have, so `details` was missing). The issues must never carry what was typed:
 * a short new password must not come back in the answer.
 */
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.stubEnv('REDIS_URL', '');

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn(), findFirst: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logSecurityEvent: vi.fn(), log: vi.fn() },
}));
vi.mock('@/app/lib/auth/rbac', () => ({
  createProtectedHandler:
    (handler: (req: NextRequest, ctx: unknown) => Promise<Response>) =>
    (req: NextRequest, ctx: unknown) => {
      (req as unknown as { user: unknown }).user = {
        id: 'u1',
        email: 'u1@example.invalid',
      };
      return handler(req, ctx);
    },
}));

const request = (method: 'PATCH' | 'POST', body: unknown) =>
  new NextRequest('http://localhost:33000/api/user/profile', {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });

describe('profile: an invalid body gets 400 with the issues', () => {
  it('PATCH with an empty name answers 400 and an array of issues that names the field', async () => {
    const { PATCH } = await import('@/app/api/user/profile/route');
    const res = await PATCH(request('PATCH', { name: '' }), {});
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      details: Array<{ path: unknown[] }>;
    };
    expect(body.error).toBe('Invalid request data');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details.length).toBeGreaterThan(0);
    expect(body.details[0]?.path).toEqual(['name']);
  });

  it('POST with a too-short new password answers 400, and the answer does not contain either password', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    const current = 'Current-Secret-zq81';
    const short = 'Sh0rt!pw';
    const res = await POST(
      request('POST', { currentPassword: current, newPassword: short }),
      {}
    );
    expect(res.status).toBe(400);
    const text = await res.text();
    const body = JSON.parse(text) as { details: Array<{ path: unknown[] }> };
    expect(
      body.details.some(i => JSON.stringify(i.path) === '["newPassword"]')
    ).toBe(true);
    expect(text).not.toContain(short);
    expect(text).not.toContain(current);
  });
});
