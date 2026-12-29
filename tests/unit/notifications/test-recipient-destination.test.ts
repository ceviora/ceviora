/** ADR-0031: where a test of each channel goes (getTestRecipient) */
import { describe, expect, it } from 'vitest';
import { getTestRecipient } from '@/app/api/_lib/notifications/test-recipient';
import { getTestRecipient as reExported } from '@/app/api/_lib/notifications/notification-service';

const user = { id: 'u1', email: 'me@example.com' };

describe('getTestRecipient', () => {
  it('e-mail is always the account address; a saved settings.email is never read', () => {
    for (const settings of [
      { email: 'other@example.org' },
      { email: ['x'] },
      {},
      null,
    ])
      expect(getTestRecipient({ channel: 'EMAIL', settings }, user)).toBe(
        'me@example.com'
      );
  });

  it('Slack and webhook read their saved value; a value that is not a string is empty', () => {
    expect(
      getTestRecipient(
        {
          channel: 'SLACK',
          settings: { webhookUrl: 'https://hooks.slack.com/services/T/B/X' },
        },
        user
      )
    ).toBe('https://hooks.slack.com/services/T/B/X');
    expect(
      getTestRecipient(
        {
          channel: 'WEBHOOK',
          settings: { url: 'https://hooks.example.com/x' },
        },
        user
      )
    ).toBe('https://hooks.example.com/x');
    expect(
      getTestRecipient(
        { channel: 'SMS', settings: { phoneNumber: '+819012345678' } },
        user
      )
    ).toBe('');
    expect(
      getTestRecipient({ channel: 'SLACK', settings: { webhookUrl: 5 } }, user)
    ).toBe('');
    expect(getTestRecipient({ channel: 'WEBHOOK', settings: null }, user)).toBe(
      ''
    );
  });

  it('in-app has no destination, an unknown channel is empty, and notification-service still exports it', () => {
    expect(getTestRecipient({ channel: 'IN_APP', settings: {} }, user)).toBe(
      ''
    );
    expect(getTestRecipient({ channel: 'FAX', settings: {} }, user)).toBe('');
    expect(reExported).toBe(getTestRecipient);
  });
});
