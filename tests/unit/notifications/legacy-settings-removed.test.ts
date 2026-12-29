/**
 * PR-C cleanup (ADR-0031): the e-mail settings `email` / `digestEnabled` / `digestFrequency` and the Slack settings
 * `channel` / `username` / `iconEmoji` are gone from the schema, the defaults and the public keys; the Slack sender
 * posts the message with none of them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { notificationPreferenceSchema } from '@/app/lib/notifications/preference-schema';
import { getDefaultSettings } from '@/app/lib/notifications/default-settings';
import {
  PUBLIC_KEYS,
  redactSettings,
} from '@/app/lib/notifications/preference-redact';

const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/XXXX';
const parse = (channel: string, settings: unknown) =>
  notificationPreferenceSchema.safeParse({
    channel,
    isEnabled: true,
    settings,
  });

describe('removed settings keys are rejected by the strict schema', () => {
  it.each([
    ['EMAIL', { email: 'other@example.com' }],
    ['EMAIL', { digestEnabled: true }],
    ['EMAIL', { digestFrequency: 'daily' }],
    ['SLACK', { channel: '#security' }],
    ['SLACK', { username: 'Ceviora' }],
    ['SLACK', { iconEmoji: ':shield:' }],
    ['SLACK', { webhookUrl: SLACK_URL, channel: null }],
  ])('%s %j is a 400 for an old client', (channel, settings) => {
    expect(parse(channel, settings).success).toBe(false);
  });

  it('what is left still saves', () => {
    expect(parse('EMAIL', {}).success).toBe(true);
    expect(parse('SLACK', { webhookUrl: SLACK_URL }).success).toBe(true);
    expect(parse('SLACK', {}).success).toBe(true);
  });
});

describe('defaults and the public keys no longer name them', () => {
  it('the default settings of EMAIL and SLACK', () => {
    expect(getDefaultSettings('EMAIL')).toEqual({});
    expect(getDefaultSettings('SLACK')).toEqual({ webhookUrl: null });
  });

  it('a stored row that still holds the keys never echoes them', () => {
    expect(PUBLIC_KEYS['EMAIL']).toEqual([]);
    expect(PUBLIC_KEYS['SLACK']).toEqual([]);
    const email = redactSettings('EMAIL', {
      email: 'other@example.com',
      digestEnabled: true,
      digestFrequency: 'weekly',
    });
    expect(JSON.stringify(email)).not.toContain('other@example.com');
    expect(email).not.toHaveProperty('digestEnabled');
    const slack = redactSettings('SLACK', {
      webhookUrl: SLACK_URL,
      channel: '#x',
      username: 'u',
      iconEmoji: ':e:',
    });
    expect(slack).not.toHaveProperty('channel');
    expect(slack).not.toHaveProperty('username');
    expect(slack).not.toHaveProperty('iconEmoji');
  });
});

describe('the Slack sender', () => {
  const sent = { messages: [] as unknown[] };
  beforeEach(() => {
    sent.messages.length = 0;
    vi.resetModules();
    vi.doMock('@slack/webhook', () => ({
      IncomingWebhook: class {
        send = async (message: unknown) => {
          sent.messages.push(message);
        };
      },
    }));
  });

  it('posts a message with no channel, username or icon_emoji', async () => {
    const { SlackChannel } =
      await import('@/app/api/_lib/notifications/channels/slack');
    const result = await new SlackChannel().send({
      alertId: 'a',
      userId: 'u',
      channel: 'SLACK',
      recipient: SLACK_URL,
      subject: 'title',
      content: 'body',
    } as never);
    expect(result).toMatchObject({ success: true, channel: 'SLACK' });
    expect(sent.messages).toHaveLength(1);
    const message = sent.messages[0] as Record<string, unknown>;
    for (const key of ['channel', 'username', 'icon_emoji', 'icon_url'])
      expect(message).not.toHaveProperty(key);
  });
});
