import { describe, expect, it } from 'vitest';
import {
  mergeSecrets,
  redactPreference,
  redactSettings,
} from '@/app/lib/notifications/preference-redact';
import { notificationPreferencesUpdateSchema } from '@/app/lib/notifications/preference-schema';

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const HOOK = 'https://hooks.example.com/notify/abcdef123456';

describe('redactSettings', () => {
  it('Slack: the URL is gone, only set and the last 4 characters remain', () => {
    const out = redactSettings('SLACK', { webhookUrl: SLACK });
    expect(JSON.stringify(out)).not.toContain('T000');
    expect(out).toEqual({
      webhookUrlSet: true,
      webhookUrlLast4: 'XXXX',
    });
  });

  it('webhook: no URL, no header value; header names only', () => {
    const out = redactSettings('WEBHOOK', {
      url: HOOK,
      headers: { Authorization: 'Bearer dummy-header-value', 'X-A': 'b' },
      method: 'POST',
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain('abcdef');
    expect(text).not.toContain('dummy-header-value');
    expect(out).toEqual({
      method: 'POST',
      urlSet: true,
      urlLast4: '3456',
      headerNames: ['Authorization', 'X-A'],
    });
  });

  it('nothing saved: set is false and last4 is null', () => {
    expect(redactSettings('SLACK', { webhookUrl: null })).toEqual({
      webhookUrlSet: false,
      webhookUrlLast4: null,
    });
    expect(redactSettings('WEBHOOK', {})).toMatchObject({
      urlSet: false,
      headerNames: [],
    });
  });

  it('other channels pass through; a row keeps its other fields', () => {
    expect(redactSettings('EMAIL', { email: 'a@example.com' })).toEqual({});
    const row = redactPreference({
      channel: 'SLACK',
      isEnabled: true,
      settings: { webhookUrl: SLACK },
    });
    expect(row.isEnabled).toBe(true);
    expect(JSON.stringify(row)).not.toContain('hooks.slack.com');
  });
});

describe('redactSettings: an allow-list, and idempotent', () => {
  it('keys outside the allow-list never leave', () => {
    const out = redactSettings('SLACK', {
      webhookUrl: SLACK,
      stray: 'dummy-stray-value',
      leaked: SLACK,
    });
    const text = JSON.stringify(out);
    expect(text).not.toContain('dummy-stray-value');
    expect(text).not.toContain('T000');
    expect(out).not.toHaveProperty('stray');
    expect(out).not.toHaveProperty('leaked');
    expect(
      JSON.stringify(
        redactSettings('WEBHOOK', { url: HOOK, stray: 'dummy-other-value' })
      )
    ).not.toContain('dummy-other-value');
    expect(redactSettings('EMAIL', { email: 'a@b.test', extra: 1 })).toEqual(
      {}
    );
    expect(redactSettings('UNKNOWN', { a: 1 })).toEqual({});
  });

  it('redacting a redacted value changes nothing (saved stays saved)', () => {
    const once = redactSettings('WEBHOOK', {
      url: HOOK,
      headers: { Authorization: 'x' },
      method: 'POST',
    });
    expect(redactSettings('WEBHOOK', once)).toEqual(once);
    const slack = redactSettings('SLACK', { webhookUrl: SLACK });
    expect(redactSettings('SLACK', slack)).toEqual(slack);
  });
});

describe('redactSettings: what is shown is bounded', () => {
  it('last4 is at most 4 characters even from an already redacted value', () => {
    const out = redactSettings('SLACK', {
      webhookUrlSet: true,
      webhookUrlLast4: 'a-very-long-secret-value',
    });
    expect(out['webhookUrlLast4']).toBe('alue');
    expect(String(out['webhookUrlLast4']).length).toBe(4);
  });

  it('header names: strings only, at most 100 characters, at most 20', () => {
    const headers: Record<string, string> = {};
    for (let i = 0; i < 30; i++)
      headers[`H${String(i).padStart(2, '0')}`] = 'v';
    headers['x'.repeat(101)] = 'v';
    const names = redactSettings('WEBHOOK', { url: HOOK, headers })[
      'headerNames'
    ] as string[];
    expect(names).toHaveLength(20);
    expect(names.every(n => n.length <= 100)).toBe(true);
    const fromNames = redactSettings('WEBHOOK', {
      urlSet: true,
      headerNames: ['a', 3, 'x'.repeat(101), ...Array(30).fill('b')],
    })['headerNames'] as string[];
    expect(fromNames).toHaveLength(20);
    expect(fromNames.every(n => typeof n === 'string' && n.length <= 100)).toBe(
      true
    );
  });
});

describe('mergeSecrets', () => {
  it('webhook headers always end as {}: sent or stored ones are dropped, never kept', () => {
    expect(
      mergeSecrets(
        'WEBHOOK',
        { url: HOOK },
        { url: 'https://old.example.com/', headers: { A: 'b' } }
      )
    ).toEqual({ url: HOOK, headers: {} });
    expect(
      mergeSecrets(
        'WEBHOOK',
        { url: HOOK, headers: { C: 'd' } },
        { url: 'https://old.example.com/', headers: { A: 'b' } }
      )
    ).toEqual({ url: HOOK, headers: {} });
    // the same URL again does not keep them either
    expect(
      mergeSecrets('WEBHOOK', { url: HOOK }, { url: HOOK, headers: { A: 'b' } })
    ).toEqual({ url: HOOK, headers: {} });
  });

  it('left out keeps the stored secret', () => {
    expect(
      mergeSecrets(
        'SLACK',
        { channel: '#a' },
        { webhookUrl: SLACK, channel: '#b' }
      )
    ).toEqual({ channel: '#a', webhookUrl: SLACK });
    expect(
      mergeSecrets(
        'WEBHOOK',
        { method: 'POST' },
        { url: HOOK, headers: { A: 'b' } }
      )
    ).toEqual({ method: 'POST', url: HOOK, headers: {} });
  });

  it('null clears; a value replaces', () => {
    expect(
      mergeSecrets('SLACK', { webhookUrl: null }, { webhookUrl: SLACK })
    ).toEqual({
      webhookUrl: null,
    });
    expect(
      mergeSecrets(
        'WEBHOOK',
        { url: HOOK, headers: null },
        { url: 'x', headers: { A: 'b' } }
      )
    ).toEqual({ url: HOOK, headers: {} });
    expect(
      mergeSecrets('SLACK', { webhookUrl: SLACK }, { webhookUrl: 'old' })
    ).toEqual({
      webhookUrl: SLACK,
    });
  });

  it('nothing stored and left out stays absent', () => {
    expect(mergeSecrets('WEBHOOK', { method: 'POST' }, null)).toEqual({
      method: 'POST',
    });
  });
});

describe('notificationPreferencesUpdateSchema', () => {
  const parse = (settings: unknown) =>
    notificationPreferencesUpdateSchema.safeParse([
      { channel: 'WEBHOOK', isEnabled: true, settings },
    ]);
  it('a webhook may leave url and headers out, or send null', () => {
    expect(parse({ method: 'POST' }).success).toBe(true);
    expect(parse({ url: null, headers: null }).success).toBe(true);
  });
  it('still refuses an internal URL and unknown keys', () => {
    expect(parse({ url: 'https://169.254.169.254/' }).success).toBe(false);
    expect(parse({ url: 'http://hooks.example.com/' }).success).toBe(false);
    expect(parse({ proxy: 'x' }).success).toBe(false);
  });
});
