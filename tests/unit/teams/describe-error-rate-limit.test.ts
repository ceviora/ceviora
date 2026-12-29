import { describe, expect, it } from 'vitest';
import { describeError } from '@/app/dashboard/settings/team/model';
import { getMessages } from '@/app/lib/i18n/messages';

describe('describeError for a rate limited invitation', () => {
  it.each(['ja', 'en'] as const)(
    'a 429 has its own text that says to wait (%s)',
    locale => {
      const errors = getMessages(locale).teamSettings.errors;
      const text = describeError({ status: 429 }, errors);
      expect(text).toBe(errors.tooManyRequests);
      expect(text).not.toBe(errors.failed);
      expect(text).toMatch(/1 時間|hour/);
    }
  );
});
