/** The socket event and the HTTP route share one schema: a webhook may leave its url and headers out */
import { describe, expect, it } from 'vitest';
import {
  notificationPreferencesSchema,
  notificationPreferencesUpdateSchema,
} from '@/app/lib/notifications/preference-schema';

const parse = (settings: unknown) =>
  notificationPreferencesSchema.safeParse([
    { channel: 'WEBHOOK', isEnabled: true, settings },
  ]);

describe('the socket schema for a webhook', () => {
  it('accepts settings without a url, a null url and null headers', () => {
    expect(parse({}).success).toBe(true);
    expect(parse({ url: null }).success).toBe(true);
    expect(parse({ method: 'POST', headers: null }).success).toBe(true);
    expect(
      notificationPreferencesSchema.safeParse([
        { channel: 'WEBHOOK', isEnabled: true },
      ]).success
    ).toBe(true);
  });

  it('still refuses an internal URL, http, an unknown key and too many headers', () => {
    expect(parse({ url: 'https://169.254.169.254/' }).success).toBe(false);
    expect(parse({ url: 'http://hooks.example.com/' }).success).toBe(false);
    expect(parse({ proxy: 'x' }).success).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: 21 }, (_, i) => [`H${i}`, 'v'])
    );
    expect(parse({ headers: many }).success).toBe(false);
  });

  it('the HTTP name is the same schema', () => {
    expect(notificationPreferencesUpdateSchema).toBe(
      notificationPreferencesSchema
    );
  });
});
