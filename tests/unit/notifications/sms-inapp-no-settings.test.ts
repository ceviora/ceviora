// @vitest-environment node
/**
 * SMS and in-app are not sent (ADR-0031), so they have no settings: the schema accepts an empty object only (a phone
 * number or an in-app key is refused, no grace period), the defaults and the public keys are empty, a test has no
 * recipient from `settings.phoneNumber`, and nothing returned to the client carries a phone number.
 */
import { describe, expect, it } from 'vitest';
import { notificationPreferencesSchema } from '@/app/lib/notifications/preference-schema';
import { getDefaultSettings } from '@/app/lib/notifications/default-settings';
import {
  PUBLIC_KEYS,
  redactPreference,
  redactSettings,
} from '@/app/lib/notifications/preference-redact';
import { getTestRecipient } from '@/app/api/_lib/notifications/test-recipient';

const accepts = (channel: string, settings?: unknown) =>
  notificationPreferencesSchema.safeParse([
    {
      channel,
      isEnabled: true,
      ...(settings === undefined ? {} : { settings }),
    },
  ]).success;

describe.each(['SMS', 'IN_APP'])('%s settings', channel => {
  it('accepts no settings and an empty object', () => {
    expect(accepts(channel)).toBe(true);
    expect(accepts(channel, {})).toBe(true);
  });

  it.each([
    ['phoneNumber', '+819012345678'],
    ['phoneNumber', null],
    ['provider', 'twilio'],
    ['desktopNotifications', true],
    ['soundEnabled', true],
    ['badgeEnabled', true],
    ['showPopups', true],
    ['playSound', true],
    ['unknown', 1],
  ])('refuses the key %s (%j)', (key, value) => {
    expect(accepts(channel, { [key]: value })).toBe(false);
  });

  it('has no defaults and no public keys', () => {
    expect(getDefaultSettings(channel)).toEqual({});
    expect(PUBLIC_KEYS[channel]).toEqual([]);
  });

  it('never echoes a stored phone number or in-app key', () => {
    const stored = {
      phoneNumber: '+819012345678',
      provider: 'twilio',
      desktopNotifications: true,
      showPopups: true,
    };
    expect(redactSettings(channel, stored)).toEqual({});
    const out = redactPreference({ channel, settings: stored });
    expect(JSON.stringify(out)).not.toContain('phoneNumber');
    expect(JSON.stringify(out)).not.toContain('+8190');
  });
});

describe('getTestRecipient', () => {
  it('SMS has no destination even when a phone number is stored', () => {
    expect(
      getTestRecipient(
        { channel: 'SMS', settings: { phoneNumber: '+819012345678' } },
        { id: 'u1', email: 'a@example.test' }
      )
    ).toBe('');
  });
});
