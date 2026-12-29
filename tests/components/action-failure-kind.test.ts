/** One mapping from an HTTP status to what the user can do about the failure. */
import { describe, expect, it } from 'vitest';
import { failureKind } from '@/app/dashboard/_shared/action-outcome';

describe('failureKind', () => {
  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'forbidden'],
    [429, 'rate-limited'],
    [409, 'other'],
    [500, 'other'],
    [undefined, 'other'],
  ])('%s -> %s', (status, kind) => {
    expect(failureKind(status)).toBe(kind);
  });
});
