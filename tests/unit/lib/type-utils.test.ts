import { describe, it, expect } from 'vitest';
import { getErrorMessage } from '@/app/lib/type-utils';

describe('type-utils', () => {
  it('should safely extract error messages', () => {
    const error = new Error('Test error');
    expect(getErrorMessage(error)).toBe('Test error');
    expect(getErrorMessage('String error')).toBe('String error');
    expect(getErrorMessage(null)).toBe('');
    expect(getErrorMessage(undefined)).toBe('');
    expect(getErrorMessage({ message: 'Object error' })).toBe(
      '{"message":"Object error"}'
    );
  });
});
