// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';
import { isDbTimeoutError } from '@/lib/db-errors';

describe('request text is never a database timeout', () => {
  it('a ZodError for an unknown key that names a timeout', () => {
    const r = z
      .object({})
      .strict()
      .safeParse({ 'driverAdapterError Code: `57014` statement timeout': 1 });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.message).toMatch(/57014/);
      expect(isDbTimeoutError(r.error)).toBe(false);
      expect(dbTimeoutResponseOrNull(r.error)).toBeNull();
    }
  });

  it('a SyntaxError from invalid JSON that quotes a timeout', () => {
    let error: unknown;
    try {
      JSON.parse('{"driverAdapterError Code: `57014` statement timeout" x}');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SyntaxError);
    expect(dbTimeoutResponseOrNull(error)).toBeNull();
  });
});
