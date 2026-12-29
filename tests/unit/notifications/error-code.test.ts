// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { errorCode } from '@/app/lib/monitoring/error-code';

describe('errorCode', () => {
  it('is the string code of an error, and never its message', () => {
    expect(errorCode(Object.assign(new Error('x'), { code: 'P2010' }))).toBe(
      'P2010'
    );
  });

  it.each([
    ['no code', new Error('x')],
    ['a numeric code', { code: 42 }],
    ['null', null],
    ['undefined', undefined],
    ['a string', 'boom'],
  ])('is undefined for %s', (_n, value) => {
    expect(errorCode(value)).toBeUndefined();
  });
});
