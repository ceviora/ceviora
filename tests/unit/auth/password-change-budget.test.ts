/**
 * The limit on password changes that run their bcrypt at once (ADR-0027 section 3): the environment reading, the
 * global and the per-user limit, and the places given back.
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PASSWORD_CHANGE_CONCURRENCY,
  passwordChangeConcurrency,
  passwordChangeConcurrencyProblem,
  passwordChangesInFlight,
  withPasswordChangeBudget,
} from '@/app/lib/auth/password-change-budget';

const hold = () => {
  let release!: () => void;
  const held = new Promise<void>(r => (release = r));
  return { held, release };
};

describe('PASSWORD_CHANGE_CONCURRENCY', () => {
  it('is 2 when unset or empty, and 1 to 16 when set', () => {
    expect(DEFAULT_PASSWORD_CHANGE_CONCURRENCY).toBe(2);
    expect(passwordChangeConcurrency({})).toBe(2);
    expect(passwordChangeConcurrency({ PASSWORD_CHANGE_CONCURRENCY: '' })).toBe(
      2
    );
    expect(
      passwordChangeConcurrency({ PASSWORD_CHANGE_CONCURRENCY: '16' })
    ).toBe(16);
  });

  it.each(['0', '17', '-1', '1.5', 'x'])(
    'a value of %j is ignored and reported',
    value => {
      expect(
        passwordChangeConcurrency({ PASSWORD_CHANGE_CONCURRENCY: value })
      ).toBe(2);
      expect(passwordChangeConcurrencyProblem(value)).toMatch(
        /PASSWORD_CHANGE_CONCURRENCY must be a whole number from 1 to 16/
      );
    }
  );

  it('has no problem to report when unset or valid', () => {
    expect(passwordChangeConcurrencyProblem(undefined)).toBeNull();
    expect(passwordChangeConcurrencyProblem('4')).toBeNull();
  });
});

describe('withPasswordChangeBudget', () => {
  it('refuses a user whose change is running (user-busy) before the global limit, and a full process (budget-full)', async () => {
    const a = hold();
    const b = hold();
    const first = withPasswordChangeBudget('a', () => a.held);
    const second = withPasswordChangeBudget('b', () => b.held);
    expect(passwordChangesInFlight()).toBe(2);
    expect(await withPasswordChangeBudget('a', async () => 1)).toEqual({
      admitted: false,
      reason: 'user-busy',
    });
    expect(await withPasswordChangeBudget('c', async () => 1)).toEqual({
      admitted: false,
      reason: 'budget-full',
    });
    a.release();
    b.release();
    await first;
    await second;
    expect(passwordChangesInFlight()).toBe(0);
  });

  it('gives the places back when the change throws, and the error goes on', async () => {
    await expect(
      withPasswordChangeBudget('a', () => Promise.reject(new Error('boom')))
    ).rejects.toThrow('boom');
    expect(passwordChangesInFlight()).toBe(0);
    expect(await withPasswordChangeBudget('a', async () => 'ok')).toEqual({
      admitted: true,
      value: 'ok',
    });
  });
});
