import { describe, expect, it } from 'vitest';
import {
  hasUsableRetryAfter,
  isTemporaryLimit,
} from '@/app/lib/github/temporary-limit';

const h = (init: Record<string, string> = {}) => new Headers(init);

describe('hasUsableRetryAfter', () => {
  it.each([
    [{ 'retry-after': '30' }, true],
    [{ 'retry-after': '0' }, false],
    [{ 'retry-after': '' }, false],
    [{ 'retry-after': 'soon' }, false],
    [{}, false],
  ])('%j -> %s', (headers, expected) => {
    expect(hasUsableRetryAfter(h(headers))).toBe(expected);
  });
});

describe('isTemporaryLimit', () => {
  it('is true for a 429', () => {
    expect(isTemporaryLimit(429, h(), undefined)).toBe(true);
  });

  it.each([
    ['retry-after', { 'retry-after': '30' }, undefined],
    ['retry-after 0 (present)', { 'retry-after': '0' }, undefined],
    ['an empty retry-after (present)', { 'retry-after': '' }, undefined],
    ['an empty budget', { 'x-ratelimit-remaining': '0' }, undefined],
    ['the secondary message', {}, 'You have exceeded a Secondary Rate Limit'],
  ])('is true for a 403 with %s', (_name, headers, message) => {
    expect(isTemporaryLimit(403, h(headers), message)).toBe(true);
  });

  it.each([
    ['a plain 403', {}, undefined],
    ['budget left', { 'x-ratelimit-remaining': '12' }, undefined],
    ['another message', {}, 'Resource not accessible by integration'],
  ])('is false for %s', (_name, headers, message) => {
    expect(isTemporaryLimit(403, h(headers), message)).toBe(false);
  });

  it.each([200, 404, 500])('is false for a %s', status => {
    expect(
      isTemporaryLimit(
        status,
        h({ 'retry-after': '30' }),
        'secondary rate limit'
      )
    ).toBe(false);
  });
});
