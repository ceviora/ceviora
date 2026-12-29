/**
 * SEC-2: the current-password check of a password change is rate limited per user (5 failures -> 429), with the
 * real AccountLockout (in-memory AuditLog store instead of the database, no Redis). CRO-2: changePassword writes
 * passwordChangedAt as a Date (the value resolveUserFromToken compares with iat).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

vi.stubEnv('REDIS_URL', '');

const store = vi.hoisted(() => ({
  audit: [] as Array<{ action: string; resourceId: string; details: string }>,
  userUpdate: vi.fn(),
  passwordHash: '',
}));
vi.mock('@/app/lib/prisma', () => {
  const prisma = {
    auditLog: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: { action: string; resourceId: string; details: string };
        }) => {
          store.audit.push(data);
        }
      ),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { action: string; resourceId: string };
        }) => {
          const rows = store.audit.filter(
            r => r.action === where.action && r.resourceId === where.resourceId
          );
          return rows.at(-1) ?? null;
        }
      ),
    },
    session: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    user: {
      findUnique: vi.fn(async () => ({
        passwordHash: store.passwordHash,
        passwordChangedAt: null,
      })),
      update: store.userUpdate,
    },
    // the password write and the session revocation are one transaction: the callback gets the same client
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});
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
vi.mock('@/app/lib/auth/socket-identity', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/lib/auth/socket-identity')>()),
  disconnectUserSockets: vi.fn(),
}));

const OLD = 'Old-Password-123!x';
const NEW = 'New-Password-456@y';

const post = (currentPassword: string) =>
  new NextRequest('http://localhost:33000/api/user/profile', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword: NEW }),
    headers: { 'content-type': 'application/json' },
  });

beforeEach(async () => {
  store.audit.length = 0;
  store.userUpdate.mockReset();
  const { PasswordService } = await import('@/app/lib/auth/password');
  store.passwordHash = await PasswordService.hashPassword(OLD);
});

describe('SEC-2: wrong current password is rate limited', () => {
  it('answers 400 for the first 5 wrong passwords and 429 (with Retry-After) from the 6th, even with the right one', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    for (let i = 0; i < 5; i++) {
      expect((await POST(post('wrong-password-1'), {})).status).toBe(400);
    }
    const blocked = await POST(post('wrong-password-1'), {});
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await POST(post(OLD), {})).status).toBe(429);
    expect(store.userUpdate).not.toHaveBeenCalled();
  });

  it('a successful change before the limit works and does not count as a failure', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    expect((await POST(post('wrong-password-1'), {})).status).toBe(400);
    expect((await POST(post(OLD), {})).status).toBe(200);
    expect(store.userUpdate).toHaveBeenCalledTimes(1);
  });

  it('other failures (a weak new password) do not count', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    const weak = () =>
      new NextRequest('http://localhost:33000/api/user/profile', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: OLD,
          newPassword: 'weak'.repeat(3),
        }),
        headers: { 'content-type': 'application/json' },
      });
    for (let i = 0; i < 7; i++)
      expect((await POST(weak(), {})).status).toBe(400);
  });
});

describe('CRO-2: changePassword sets passwordChangedAt to a Date', () => {
  it('writes a Date no earlier than the call', async () => {
    const { PasswordService } = await import('@/app/lib/auth/password');
    const before = Date.now();
    const result = await PasswordService.changePassword('u1', OLD, NEW);
    expect(result.success).toBe(true);
    const data = store.userUpdate.mock.calls[0]![0].data;
    expect(data.passwordChangedAt).toBeInstanceOf(Date);
    expect(data.passwordChangedAt.getTime()).toBeGreaterThanOrEqual(before);
  });
  it('reports a wrong current password with a reason, without updating', async () => {
    const { PasswordService } = await import('@/app/lib/auth/password');
    const result = await PasswordService.changePassword(
      'u1',
      'nope-nope-nope',
      NEW
    );
    expect(result).toMatchObject({
      success: false,
      reason: 'invalid-current-password',
    });
    expect(store.userUpdate).not.toHaveBeenCalled();
  });
});
