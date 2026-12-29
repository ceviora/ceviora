/** A password change or a forced reset ends every Session row of the user (ADR-0027), after passwordChangedAt is written. */
import { describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as string[]);
const db = vi.hoisted(() => ({
  userUpdate: vi.fn(),
  sessionUpdateMany: vi.fn(),
  hash: '',
}));
vi.mock('@/app/lib/prisma', () => {
  const prisma = {
    user: {
      findUnique: vi.fn(async () => ({
        passwordHash: db.hash,
        passwordChangedAt: null,
      })),
      update: db.userUpdate,
    },
    session: {
      updateMany: db.sessionUpdateMany,
      findFirst: vi.fn().mockResolvedValue(null),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logSecurityEvent: vi.fn(), log: vi.fn() },
}));

const { PasswordService } = await import('@/app/lib/auth/password');

describe('password change and forced reset revoke the sessions', () => {
  it('forcePasswordReset: sessions are revoked after the password row is written', async () => {
    calls.length = 0;
    db.userUpdate.mockImplementation(async () => void calls.push('user'));
    db.sessionUpdateMany.mockImplementation(async () => {
      calls.push('sessions');
      return { count: 2 };
    });
    const r = await PasswordService.forcePasswordReset(
      'u1',
      'Brand-New-Password-123!x',
      'admin'
    );
    expect(r.success).toBe(true);
    expect(calls).toEqual(['user', 'sessions']);
    expect(db.sessionUpdateMany.mock.calls[0]![0]).toMatchObject({
      where: { userId: 'u1', revokedAt: null },
      data: { isActive: false },
    });
  });

  it('changePassword: the same, and nothing is revoked when the current password is wrong', async () => {
    db.sessionUpdateMany.mockClear();
    db.hash = await PasswordService.hashPassword('Old-Password-123!x');
    const wrong = await PasswordService.changePassword(
      'u2',
      'not-the-password',
      'New-Password-456@y'
    );
    expect(wrong.success).toBe(false);
    expect(db.sessionUpdateMany).not.toHaveBeenCalled();
    const ok = await PasswordService.changePassword(
      'u2',
      'Old-Password-123!x',
      'New-Password-456@y'
    );
    expect(ok.success).toBe(true);
    expect(db.sessionUpdateMany.mock.calls[0]![0]).toMatchObject({
      where: { userId: 'u2' },
    });
  });
});
