import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The logger prints a warning through console.warn. (tests/setup.ts loads lib/prisma-client first, so the logger
// module cannot be mocked from here: the console is the seam.)
const warn = vi.hoisted(() => vi.fn());

import { intEnv, readIntEnv, type IntEnvSpec } from '@/lib/config/int-env';

beforeEach(() => {
  warn.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(warn);
});
afterEach(() => vi.restoreAllMocks());

const NAME = 'TEST_INT_ENV_VALUE';
const spec: IntEnvSpec = { name: NAME, min: 1, max: 64, fallback: 8 };
const read = (value: string | undefined, s: IntEnvSpec = spec) =>
  readIntEnv(s, value === undefined ? {} : { [s.name]: value });

describe('readIntEnv', () => {
  it.each([undefined, '', ' ', '\t\n '])(
    'unset or blank (%j) is the fallback without a problem',
    value => {
      expect(read(value)).toEqual({ value: 8, problem: null });
    }
  );

  it.each([
    ['1', 1],
    ['64', 64],
    ['007', 7],
    [' 12 ', 12],
    ['\n5\t', 5],
  ])('%j is accepted as %i', (value, expected) => {
    expect(read(value)).toEqual({ value: expected, problem: null });
  });

  it('accepts 0 when the minimum is 0 and refuses it when the minimum is 1', () => {
    expect(read('0', { ...spec, min: 0 })).toEqual({
      value: 0,
      problem: null,
    });
    expect(read('0').value).toBe(8);
    expect(read('0').problem).not.toBeNull();
  });

  it.each([
    '-1',
    '+5',
    '1.5',
    '2.',
    '.5',
    '1e3',
    '0x10',
    '10s',
    '5 # comment',
    '1 2',
    'abc',
    '١٢', // Arabic-Indic digits
    '１２', // full-width digits
    '65', // above max
    '0', // below min
    '9'.repeat(20),
    '9'.repeat(400),
  ])(
    '%j is not accepted: the fallback and a problem, nothing is rounded',
    value => {
      const reading = read(value);
      expect(reading.value).toBe(8);
      expect(reading.problem).not.toBeNull();
    }
  );

  it('keeps both ends of the range and refuses the values next to them', () => {
    const s: IntEnvSpec = { name: NAME, min: 10, max: 20, fallback: 15 };
    expect(read('10', s).value).toBe(10);
    expect(read('20', s).value).toBe(20);
    expect(read('9', s).value).toBe(15);
    expect(read('21', s).value).toBe(15);
  });

  it('without a maximum accepts any safe integer and refuses one beyond it', () => {
    const s: IntEnvSpec = { name: NAME, min: 1, fallback: 4 };
    expect(read(String(Number.MAX_SAFE_INTEGER), s)).toEqual({
      value: Number.MAX_SAFE_INTEGER,
      problem: null,
    });
    expect(read(String(Number.MAX_SAFE_INTEGER + 2), s).value).toBe(4);
    expect(read('9'.repeat(20), s).value).toBe(4);
  });

  it('writes the problem as one sentence of two forms and never contains the given value', () => {
    const given = 'secret-looking-value';
    expect(read(given).problem).toBe(
      `${NAME} must be a whole number from 1 to 64 (got an invalid value; 8 is used)`
    );
    expect(read(given, { name: NAME, min: 1, fallback: 4 }).problem).toBe(
      `${NAME} must be a whole number of 1 or more (got an invalid value; 4 is used)`
    );
    expect(read('1e3').problem).not.toContain('1e3');
  });

  it('does not read process.env when an env is given and does not throw', () => {
    process.env[NAME] = '33';
    try {
      expect(readIntEnv(spec, {}).value).toBe(8);
      expect(readIntEnv(spec).value).toBe(33);
    } finally {
      delete process.env[NAME];
    }
  });

  it('does not log', () => {
    warn.mockClear();
    read('nope');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('intEnv', () => {
  it('returns the value of readIntEnv and does not warn for unset, empty or valid values', () => {
    const s = { name: 'TEST_INT_ENV_QUIET', min: 1, max: 9, fallback: 3 };
    expect(intEnv(s, {})).toBe(3);
    expect(intEnv(s, { TEST_INT_ENV_QUIET: '' })).toBe(3);
    expect(intEnv(s, { TEST_INT_ENV_QUIET: '7' })).toBe(7);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once per name for an unusable value, and never writes the given value', () => {
    const s = { name: 'TEST_INT_ENV_ONCE', min: 1, max: 9, fallback: 3 };
    const given = 'secret-looking-value';
    expect(intEnv(s, { TEST_INT_ENV_ONCE: given })).toBe(3);
    expect(intEnv(s, { TEST_INT_ENV_ONCE: given })).toBe(3);
    expect(intEnv(s, { TEST_INT_ENV_ONCE: '10' })).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(given);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'TEST_INT_ENV_ONCE must be a whole number from 1 to 9'
    );
  });

  it('warns separately for each name', () => {
    const a = { name: 'TEST_INT_ENV_A', min: 1, fallback: 1 };
    const b = { name: 'TEST_INT_ENV_B', min: 1, fallback: 1 };
    intEnv(a, { TEST_INT_ENV_A: 'x' });
    intEnv(b, { TEST_INT_ENV_B: 'x' });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keeps the marker of the names it warned about on globalThis (route bundles are separate module instances)', () => {
    const s = { name: 'TEST_INT_ENV_MARK', min: 1, fallback: 1 };
    intEnv(s, { TEST_INT_ENV_MARK: 'x' });
    const marker = (globalThis as Record<symbol, unknown>)[
      Symbol.for('ceviora.intEnvProblems')
    ] as Set<string>;
    expect(marker.has('TEST_INT_ENV_MARK')).toBe(true);
  });
});
