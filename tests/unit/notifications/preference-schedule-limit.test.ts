/** A preference's schedule is bounded in size (10,000 characters as JSON), on the one schema of HTTP and the socket */
import { describe, expect, it } from 'vitest';
import { notificationPreferencesSchema } from '@/app/lib/notifications/preference-schema';

const withSchedule = (schedule: unknown) => [
  { channel: 'EMAIL', isEnabled: true, schedule },
];

describe('schedule size', () => {
  it('accepts a schedule up to the limit', () => {
    const schedule = { note: 'x'.repeat(9_000) };
    expect(
      notificationPreferencesSchema.safeParse(withSchedule(schedule)).success
    ).toBe(true);
  });

  it('refuses a schedule over the limit', () => {
    const schedule = { note: 'x'.repeat(10_001) };
    const result = notificationPreferencesSchema.safeParse(
      withSchedule(schedule)
    );
    expect(result.success).toBe(false);
  });
});
