/**
 * The seam's length limit and its fail-closed environments (ADR-0027 section 3).
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPasswordHasher,
  comparePassword,
  hashPassword,
  isPasswordHasherUnavailable,
  MAX_PASSWORD_LENGTH,
  registerPasswordHasher,
} from '@/app/lib/auth/password-hasher';

afterEach(() => {
  clearPasswordHasher();
  vi.unstubAllEnvs();
});

describe('the length limit', () => {
  it('is 1024 code units, the same as the login body', () => {
    expect(MAX_PASSWORD_LENGTH).toBe(1024);
  });

  it('never passes a password over the limit to the registered hasher: a plain Error, not unavailable', async () => {
    const compare = vi.fn().mockResolvedValue(true);
    const hash = vi.fn().mockResolvedValue('x');
    registerPasswordHasher({ compare, hash });
    const long = 'p'.repeat(MAX_PASSWORD_LENGTH + 1);
    for (const run of [
      () => comparePassword(long, 'h'),
      () => hashPassword(long, 4),
    ]) {
      const error = await run().then(
        () => null,
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(Error);
      expect(isPasswordHasherUnavailable(error)).toBe(false);
    }
    expect(compare).not.toHaveBeenCalled();
    expect(hash).not.toHaveBeenCalled();
  });

  it('a 10 MB password is refused without being copied anywhere', async () => {
    const compare = vi.fn();
    registerPasswordHasher({ compare, hash: vi.fn() });
    await expect(
      comparePassword('p'.repeat(10 * 1024 * 1024), 'h')
    ).rejects.toThrow(/too long/);
    expect(compare).not.toHaveBeenCalled();
  });

  it('exactly the limit goes through', async () => {
    const compare = vi.fn().mockResolvedValue(false);
    registerPasswordHasher({ compare, hash: vi.fn() });
    expect(await comparePassword('p'.repeat(MAX_PASSWORD_LENGTH), 'h')).toBe(
      false
    );
    expect(compare).toHaveBeenCalledTimes(1);
  });

  it('a value that is not a string is refused too', async () => {
    registerPasswordHasher({ compare: vi.fn(), hash: vi.fn() });
    await expect(
      comparePassword(undefined as unknown as string, 'h')
    ).rejects.toThrow();
  });
});

describe('environments without a registered hasher', () => {
  it.each(['production', 'staging', 'pilot'])(
    'NODE_ENV=%s with nothing registered is unavailable (fail-closed)',
    async env => {
      vi.stubEnv('NODE_ENV', env);
      await expect(comparePassword('pw', 'h')).rejects.toMatchObject({
        code: 'not-registered',
      });
      await expect(hashPassword('pw', 4)).rejects.toMatchObject({
        code: 'not-registered',
      });
    }
  );

  it.each(['development', 'test'])(
    'NODE_ENV=%s with nothing registered runs bcrypt in the process',
    async env => {
      vi.stubEnv('NODE_ENV', env);
      expect(await hashPassword('pw', 4)).toMatch(/^\$2[aby]\$04\$/);
    }
  );
});
