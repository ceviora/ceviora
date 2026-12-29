// @vitest-environment node
/**
 * The budget of concurrent bcrypt comparisons of login: a full budget refuses without calling the check, and the room
 * comes back when the check settles, whether it returned or threw.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PASSWORD_CHECK_CONCURRENCY,
  passwordCheckBudgetFull,
  passwordCheckConcurrency,
  passwordCheckConcurrencyProblem,
  passwordChecksInFlight,
  withPasswordCheckBudget,
} from '@/app/lib/auth/password-check-budget';

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>(r => (open = r));
  return { open, opened };
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('passwordCheckConcurrency', () => {
  it('is a small default, and the environment sets it from 1 to 64', () => {
    expect(passwordCheckConcurrency({})).toBe(
      DEFAULT_PASSWORD_CHECK_CONCURRENCY
    );
    expect(DEFAULT_PASSWORD_CHECK_CONCURRENCY).toBeLessThanOrEqual(8);
    expect(
      passwordCheckConcurrency({ LOGIN_PASSWORD_CHECK_CONCURRENCY: '1' })
    ).toBe(1);
    expect(
      passwordCheckConcurrency({ LOGIN_PASSWORD_CHECK_CONCURRENCY: ' 64 ' })
    ).toBe(64);
  });

  it.each(['0', '65', '-1', '2.5', 'abc', '', '1e1', '0x4'])(
    'ignores %j',
    value => {
      expect(
        passwordCheckConcurrency({ LOGIN_PASSWORD_CHECK_CONCURRENCY: value })
      ).toBe(DEFAULT_PASSWORD_CHECK_CONCURRENCY);
    }
  );
});

describe('withPasswordCheckBudget', () => {
  it('runs the check and returns its value', async () => {
    expect(await withPasswordCheckBudget(async () => 7)).toStrictEqual({
      admitted: true,
      value: 7,
    });
    expect(passwordChecksInFlight()).toBe(0);
  });

  it('refuses over the limit without calling the check, and admits again once one settles', async () => {
    vi.stubEnv('LOGIN_PASSWORD_CHECK_CONCURRENCY', '2');
    const g = gate();
    const held = [
      withPasswordCheckBudget(() => g.opened),
      withPasswordCheckBudget(() => g.opened),
    ];
    expect(passwordChecksInFlight()).toBe(2);
    const check = vi.fn(async () => 'x');
    expect(await withPasswordCheckBudget(check)).toStrictEqual({
      admitted: false,
    });
    expect(check).not.toHaveBeenCalled();
    g.open();
    await Promise.all(held);
    expect(passwordChecksInFlight()).toBe(0);
    expect((await withPasswordCheckBudget(check)).admitted).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('gives the room back when the check throws, and the error goes on', async () => {
    vi.stubEnv('LOGIN_PASSWORD_CHECK_CONCURRENCY', '1');
    await expect(
      withPasswordCheckBudget(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(passwordChecksInFlight()).toBe(0);
    expect((await withPasswordCheckBudget(async () => 1)).admitted).toBe(true);
  });
});

describe('passwordCheckConcurrencyProblem and passwordCheckBudgetFull', () => {
  it('reports a value that is set but unusable, and nothing for unset, empty or valid', () => {
    expect(passwordCheckConcurrencyProblem(undefined)).toBeNull();
    expect(passwordCheckConcurrencyProblem('  ')).toBeNull();
    expect(passwordCheckConcurrencyProblem('4')).toBeNull();
    expect(passwordCheckConcurrencyProblem('64')).toBeNull();
    for (const bad of ['0', '65', 'abc', '2.5', '-1'])
      expect(passwordCheckConcurrencyProblem(bad), bad).toMatch(
        /LOGIN_PASSWORD_CHECK_CONCURRENCY must be a whole number from 1 to 64/
      );
  });

  it('tells whether the budget is full without taking a place', async () => {
    vi.stubEnv('LOGIN_PASSWORD_CHECK_CONCURRENCY', '1');
    expect(passwordCheckBudgetFull()).toBe(false);
    expect(passwordChecksInFlight()).toBe(0);
    const g = gate();
    const held = withPasswordCheckBudget(() => g.opened);
    expect(passwordCheckBudgetFull()).toBe(true);
    expect(passwordChecksInFlight()).toBe(1);
    g.open();
    await held;
    expect(passwordCheckBudgetFull()).toBe(false);
  });
});
