/** The socket answer of `notifications:update-preferences` carries no URL and no header value, and the write is the shared one. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { notificationPreferencesSchema } from '@/app/lib/socket-handlers/notification-preferences';
import { redactPreference } from '@/app/lib/notifications/preference-redact';

const server = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');

describe('notifications:update-preferences answer', () => {
  it('server.ts answers with the stored rows, redacted: never the request as it came', () => {
    expect(server).toContain('saved.map(redactPreference)');
    expect(server).not.toContain('parsed.data.map(redactPreference)');
    expect(server).not.toMatch(
      /emit\(\s*'notifications:preferences-updated',\s*parsed\.data\s*\)/
    );
  });

  it('a row that savePreference returns is answered without its secrets', async () => {
    const { savePreference } =
      await import('@/app/lib/notifications/preference-write');
    const row = {
      id: 'r',
      userId: 'u1',
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: {
        url: 'https://hooks.example.com/notify/abcdef123456',
        headers: { Authorization: 'Bearer dummy-header-value' },
      },
      severityFilter: [],
    };
    const db = {
      notificationSetting: {
        findUnique: async () => null,
        upsert: async () => row,
      },
      $queryRaw: async () => [],
      $executeRaw: async () => 1,
      $transaction: async (fn: (t: unknown) => unknown) => fn(db),
    };
    const saved = await savePreference(db as never, 'u1', {
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: { url: 'https://hooks.example.com/notify/abcdef123456' },
    } as never);
    const text = JSON.stringify([saved].map(redactPreference));
    for (const secret of ['abcdef', 'dummy-header-value', 'hooks.example.com'])
      expect(text, secret).not.toContain(secret);
    expect(text).toContain('Authorization');
  });

  it('needsSecretMerge is true only for Slack / webhook settings', async () => {
    const { needsSecretMerge } =
      await import('@/app/lib/notifications/preference-write');
    expect(needsSecretMerge({ channel: 'SLACK', settings: {} } as never)).toBe(
      true
    );
    expect(
      needsSecretMerge({ channel: 'WEBHOOK', settings: {} } as never)
    ).toBe(true);
    expect(needsSecretMerge({ channel: 'SLACK' } as never)).toBe(false);
    expect(needsSecretMerge({ channel: 'EMAIL', settings: {} } as never)).toBe(
      false
    );
  });

  it('what the handler would send has no URL and no header value', () => {
    const parsed = notificationPreferencesSchema.parse([
      {
        channel: 'WEBHOOK',
        isEnabled: true,
        settings: {
          url: 'https://hooks.example.com/notify/abcdef123456',
          headers: { Authorization: 'Bearer dummy-header-value' },
        },
      },
      {
        channel: 'SLACK',
        isEnabled: true,
        settings: {
          webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXX',
        },
      },
    ]);
    const text = JSON.stringify(parsed.map(redactPreference));
    for (const secret of [
      'abcdef',
      'dummy-header-value',
      'T000',
      'hooks.slack.com',
    ])
      expect(text, secret).not.toContain(secret);
    expect(text).toContain('Authorization');
  });
});
