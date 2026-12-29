/**
 * spendPasswordCheck keeps its hash when only the comparison is unavailable, and makes it again when the hash itself
 * failed (ADR-0027 section 3).
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logSecurityEvent: vi.fn(), log: vi.fn() },
}));
vi.mock('@/app/api/_lib/auth/session-store', () => ({
  cutOffFor: vi.fn(),
  lockUser: vi.fn(),
  revokeAllSessions: vi.fn(),
}));

import {
  clearPasswordHasher,
  PasswordHasherUnavailableError,
  registerPasswordHasher,
} from '@/app/lib/auth/password-hasher';

const HASH = '$2b$12$' + 'a'.repeat(53);

describe('spendPasswordCheck', () => {
  const hash = vi.fn();
  const compare = vi.fn();
  let PasswordService: typeof import('@/app/lib/auth/password').PasswordService;

  beforeEach(async () => {
    vi.resetModules();
    hash.mockReset().mockResolvedValue(HASH);
    compare.mockReset();
    registerPasswordHasher({ compare, hash });
    ({ PasswordService } = await import('@/app/lib/auth/password'));
  });
  afterEach(() => clearPasswordHasher());

  it('after a compare-stage unavailable, the next call compares once and does not hash again', async () => {
    compare.mockRejectedValueOnce(
      new PasswordHasherUnavailableError('timeout')
    );
    await expect(PasswordService.spendPasswordCheck('x')).rejects.toMatchObject(
      { name: 'PasswordHasherUnavailableError' }
    );
    expect(hash).toHaveBeenCalledTimes(1);

    compare.mockResolvedValueOnce(false);
    await PasswordService.spendPasswordCheck('x');
    expect(hash).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledTimes(2);
  });

  it('when the hash itself is unavailable, the next call hashes again', async () => {
    hash.mockRejectedValueOnce(
      new PasswordHasherUnavailableError('queue-full')
    );
    await expect(PasswordService.spendPasswordCheck('x')).rejects.toMatchObject(
      { name: 'PasswordHasherUnavailableError' }
    );
    compare.mockResolvedValue(false);
    await PasswordService.spendPasswordCheck('x');
    expect(hash).toHaveBeenCalledTimes(2);
  });

  it('any other failure is swallowed (a 401 must not become a 500)', async () => {
    compare.mockRejectedValueOnce(new Error('password hash failed'));
    await expect(
      PasswordService.spendPasswordCheck('x')
    ).resolves.toBeUndefined();
  });
});
