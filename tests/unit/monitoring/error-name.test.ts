import { describe, expect, it } from 'vitest';
import { errorCode, errorName } from '@/app/lib/monitoring/error-code';

describe('errorName', () => {
  it('is the class name of an Error, never its message', () => {
    expect(errorName(new TypeError('secret detail'))).toBe('TypeError');
    class Custom extends Error {
      override name = 'CustomError';
    }
    expect(errorName(new Custom('x'))).toBe('CustomError');
  });

  it('is the type of what was thrown otherwise', () => {
    expect(errorName('a string with a secret')).toBe('string');
    expect(errorName(undefined)).toBe('undefined');
    expect(errorName(null)).toBe('object');
    expect(errorName({ message: 'x' })).toBe('object');
  });

  it('errorCode stays the string code only', () => {
    expect(errorCode({ code: 'P2010' })).toBe('P2010');
    expect(errorCode({ code: 42 })).toBeUndefined();
  });
});
