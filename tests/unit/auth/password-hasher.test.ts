/**
 * The seam between the password code and where bcrypt runs (ADR-0027 section 3).
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import {
  clearPasswordHasher,
  comparePassword,
  hashPassword,
  PasswordHasherUnavailableError,
  registerPasswordHasher,
} from '@/app/lib/auth/password-hasher';

const total = async (reason: string) =>
  (
    (
      await metricsRegistry
        .getSingleMetric('ceviora_auth_password_hasher_unavailable_total')!
        .get()
    ).values as Array<{ value: number; labels: { reason?: string } }>
  )
    .filter(v => v.labels.reason === reason)
    .reduce((sum, v) => sum + v.value, 0);

afterEach(() => {
  clearPasswordHasher();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('not registered', () => {
  it('outside production, bcrypt runs in the process (looked up at call time, so a spy sees it)', async () => {
    const hash = bcrypt.hashSync('pw', 4);
    const spy = vi.spyOn(bcrypt, 'compare');
    expect(await comparePassword('pw', hash)).toBe(true);
    expect(await comparePassword('other', hash)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await hashPassword('pw', 4)).toMatch(/^\$2[aby]\$04\$/);
  });

  it('in production, it is unavailable (fail-closed) and counted, and bcrypt is not run', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const spy = vi.spyOn(bcrypt, 'compare');
    const before = await total('not-registered');
    await expect(comparePassword('pw', 'h')).rejects.toMatchObject({
      name: 'PasswordHasherUnavailableError',
      code: 'not-registered',
    });
    await expect(hashPassword('pw', 4)).rejects.toBeInstanceOf(
      PasswordHasherUnavailableError
    );
    expect(spy).not.toHaveBeenCalled();
    expect(await total('not-registered')).toBe(before + 2);
  });
});

describe('registered', () => {
  it('delegates compare and hash to the implementation, in production too', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const compare = vi.fn().mockResolvedValue(true);
    const hash = vi.fn().mockResolvedValue('$2b$12$x');
    registerPasswordHasher({ compare, hash });
    expect(await comparePassword('a', 'b')).toBe(true);
    expect(await hashPassword('a', 12)).toBe('$2b$12$x');
    expect(compare).toHaveBeenCalledWith('a', 'b');
    expect(hash).toHaveBeenCalledWith('a', 12);
  });

  it.each([['true'], [1], ['yes'], [{}], [undefined], [null]])(
    'a compare result of %j is not true or false: unavailable, never a pass',
    async value => {
      registerPasswordHasher({
        compare: () => Promise.resolve(value as unknown as boolean),
        hash: () => Promise.resolve('x'),
      });
      const before = await total('bad-result');
      await expect(comparePassword('a', 'b')).rejects.toMatchObject({
        code: 'bad-result',
      });
      expect(await total('bad-result')).toBe(before + 1);
    }
  );

  it('a hash result that is not a string is unavailable', async () => {
    registerPasswordHasher({
      compare: () => Promise.resolve(true),
      hash: () => Promise.resolve(5 as unknown as string),
    });
    await expect(hashPassword('a', 4)).rejects.toMatchObject({
      code: 'bad-result',
    });
  });

  it('an unavailable error from another copy of the module is counted and made again with this class', async () => {
    class Other extends Error {
      code = 'timeout';
      constructor() {
        super('x');
        this.name = 'PasswordHasherUnavailableError';
      }
    }
    registerPasswordHasher({
      compare: () => Promise.reject(new Other()),
      hash: () => Promise.reject(new Other()),
    });
    const before = await total('timeout');
    const error = await comparePassword('a', 'b').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PasswordHasherUnavailableError);
    expect(await total('timeout')).toBe(before + 1);
  });

  it('any other error of the implementation goes on unchanged and is not counted as unavailable', async () => {
    const failure = new Error('password hash failed');
    registerPasswordHasher({
      compare: () => Promise.reject(failure),
      hash: () => Promise.reject(failure),
    });
    const before = await total('thread-failed');
    await expect(comparePassword('a', 'b')).rejects.toBe(failure);
    expect(await total('thread-failed')).toBe(before);
  });

  it('clearPasswordHasher returns to the in-process path', async () => {
    registerPasswordHasher({
      compare: () => Promise.resolve(true),
      hash: () => Promise.resolve('x'),
    });
    clearPasswordHasher();
    expect(await comparePassword('a', bcrypt.hashSync('b', 4))).toBe(false);
  });
});
