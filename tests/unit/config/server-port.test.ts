import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serverPort } from '@/lib/config/server-port';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('serverPort', () => {
  it.each([undefined, '', '  '])('unset or blank (%j) is 33000', value => {
    expect(serverPort(value === undefined ? {} : { PORT: value })).toBe(33000);
  });

  it.each([
    ['1', 1],
    ['3000', 3000],
    [' 43000 ', 43000],
    ['65535', 65535],
  ])('takes %j', (value, expected) => {
    expect(serverPort({ PORT: value })).toBe(expected);
  });

  it.each(['0', '65536', '-1', 'abc', '3000abc', '3e3', '0x10', '80.5'])(
    'does not take %j (it was half read, or NaN, before): 33000',
    value => {
      expect(serverPort({ PORT: value })).toBe(33000);
    }
  );
});
