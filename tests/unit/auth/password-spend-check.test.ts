/**
 * The hash a login for a missing account is checked against: the same cost as the hashes of real accounts (the time
 * is the only thing that differs otherwise), made on first use, and a failure to make it is logged and retried.
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/monitoring/logger', () => ({
  authLogger: { warn, info: vi.fn(), error: vi.fn() },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logSecurityEvent: vi.fn(), log: vi.fn() },
}));
vi.mock('@/app/api/_lib/auth/session-store', () => ({}));

const load = async () => {
  vi.resetModules();
  const bcrypt = (await import('bcryptjs')).default;
  const password = await import('@/app/lib/auth/password');
  return { bcrypt, ...password };
};

describe('PasswordService.spendPasswordCheck', () => {
  beforeEach(() => {
    warn.mockClear();
    vi.restoreAllMocks();
  });

  it('checks against a hash made with the cost of every other hash, and makes it only once', async () => {
    const { bcrypt, PasswordService, PASSWORD_HASH_COST } = await load();
    const compare = vi.spyOn(bcrypt, 'compare');
    const hashed = vi.spyOn(PasswordService, 'hashPassword');
    await PasswordService.spendPasswordCheck('anything');
    await PasswordService.spendPasswordCheck('anything else');
    expect(compare).toHaveBeenCalledTimes(2);
    const hash = compare.mock.calls[0]![1] as string;
    expect(bcrypt.getRounds(hash)).toBe(PASSWORD_HASH_COST);
    expect(bcrypt.getRounds(await PasswordService.hashPassword('x'))).toBe(
      PASSWORD_HASH_COST
    );
    expect(compare.mock.calls[1]![1]).toBe(hash);
    // once for the check hash, once for the explicit call above
    expect(hashed).toHaveBeenCalledTimes(2);
  });

  it('resolves when making the hash fails, logs it once without the input, and makes the hash again on the next call', async () => {
    const { bcrypt, PasswordService } = await load();
    const hashed = vi
      .spyOn(PasswordService, 'hashPassword')
      .mockRejectedValueOnce(new Error('hash failed'))
      .mockResolvedValue('stored-hash');
    const compare = vi.spyOn(bcrypt, 'compare').mockResolvedValue(false);
    await expect(
      PasswordService.spendPasswordCheck('typed-input')
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toBe('Password check spend failed');
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain('typed-input');
    expect(compare).not.toHaveBeenCalled();
    await PasswordService.spendPasswordCheck('typed-input');
    expect(hashed).toHaveBeenCalledTimes(2);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('resolves when the comparison throws', async () => {
    const { bcrypt, PasswordService } = await load();
    vi.spyOn(PasswordService, 'hashPassword').mockResolvedValue('stored-hash');
    vi.spyOn(bcrypt, 'compare').mockRejectedValue(new Error('compare failed'));
    await expect(
      PasswordService.spendPasswordCheck('x')
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
