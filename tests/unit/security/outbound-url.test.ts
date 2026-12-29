/**
 * SEC-1: webhook / Slack notification URLs are user-supplied. A send to an internal destination must be refused
 * before fetch() is called; redirects are re-validated; the settings schema refuses such URLs up front.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertSafeOutboundUrl,
  checkSlackWebhookUrl,
  isPublicIp,
  safeOutboundFetch,
  UnsafeOutboundUrlError,
  MAX_OUTBOUND_REDIRECTS,
} from '@/lib/security/outbound-url';
import { notificationPreferencesSchema } from '@/app/lib/notifications/preference-schema';

const PUBLIC = '93.184.216.34';
const publicLookup = async () => [{ address: PUBLIC }];
const resolvesTo =
  (...addresses: string[]) =>
  async () =>
    addresses.map(address => ({ address }));

const INTERNAL_URLS = [
  'http://169.254.169.254/latest/meta-data/',
  'https://169.254.169.254/latest/meta-data/',
  'http://127.0.0.1:6379/',
  'https://127.0.0.1:6379/',
  'http://[::ffff:10.0.0.1]/',
  'https://[::ffff:10.0.0.1]/',
  'https://[::ffff:7f00:1]/',
  'https://[::1]/',
  'https://[fd00::1]/',
  'https://[fe80::1]/',
  'https://10.0.0.5/',
  'https://172.16.0.1/',
  'https://192.168.1.1/',
  'https://100.64.0.1/',
  'https://0.0.0.0/',
  'https://2130706433/', // 127.0.0.1 as one decimal number
  'https://0x7f.0.0.1/',
  'https://localhost/',
  'https://LOCALHOST./',
  'https://metadata.google.internal/',
  'https://metadata/',
  'https://redis/',
  'https://db.internal/',
  'https://printer.local/',
  'https://user:pass@example.com/',
  'ftp://example.com/',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'not a url',
];

describe('assertSafeOutboundUrl: refuses the destination and never reaches fetch', () => {
  it.each(INTERNAL_URLS)('%s', async url => {
    const fetchImpl = vi.fn();
    await expect(
      safeOutboundFetch(
        url,
        { method: 'POST' },
        { lookup: publicLookup, fetchImpl }
      )
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a public-looking host name that resolves to 127.0.0.1 (DNS to an internal address)', async () => {
    const fetchImpl = vi.fn();
    await expect(
      safeOutboundFetch(
        'https://hooks.example.com/x',
        {},
        { lookup: resolvesTo('127.0.0.1'), fetchImpl }
      )
    ).rejects.toMatchObject({ code: 'blocked-address' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses when ANY resolved address is internal (a public one next to a private one)', async () => {
    await expect(
      assertSafeOutboundUrl('https://hooks.example.com/x', {
        lookup: resolvesTo(PUBLIC, '10.0.0.1'),
      })
    ).rejects.toMatchObject({
      code: 'blocked-address',
    });
    await expect(
      assertSafeOutboundUrl('https://hooks.example.com/x', {
        lookup: resolvesTo(PUBLIC, '::ffff:127.0.0.1'),
      })
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
  });

  it('refuses when the name does not resolve (fail closed)', async () => {
    await expect(
      assertSafeOutboundUrl('https://nx.example.com/', {
        lookup: async () => [],
      })
    ).rejects.toMatchObject({ code: 'dns-failure' });
    await expect(
      assertSafeOutboundUrl('https://nx.example.com/', {
        lookup: async () => {
          throw new Error('ENOTFOUND');
        },
      })
    ).rejects.toMatchObject({ code: 'dns-failure' });
  });

  it('the error does not describe the network (generic message)', async () => {
    const error = await assertSafeOutboundUrl('https://127.0.0.1/').catch(
      e => e
    );
    expect(error.message).toBe('Destination not allowed');
    expect(error.message).not.toMatch(/127|loopback|private/);
  });

  it('accepts a public https URL', async () => {
    const url = await assertSafeOutboundUrl(
      'https://hooks.example.com/notify?x=1',
      { lookup: publicLookup }
    );
    expect(url.hostname).toBe('hooks.example.com');
    await expect(
      assertSafeOutboundUrl('https://93.184.216.34/', {})
    ).resolves.toBeInstanceOf(URL);
  });

  it('isPublicIp: unicast only', () => {
    expect(isPublicIp('93.184.216.34')).toBe(true);
    expect(isPublicIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);
    for (const ip of [
      '127.0.0.1',
      '10.1.1.1',
      '169.254.169.254',
      '::1',
      '::',
      'fc00::1',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
      'garbage',
    ])
      expect(isPublicIp(ip), ip).toBe(false);
  });
});

describe('safeOutboundFetch', () => {
  const ok = () => new Response('ok', { status: 200 });
  const redirect = (location: string, status = 302) =>
    new Response(null, { status, headers: { location } });

  it('sends a public https URL with redirect: manual', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const response = await safeOutboundFetch(
      'https://hooks.example.com/x',
      { method: 'POST', body: '{}' },
      { lookup: publicLookup, fetchImpl }
    );
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      redirect: 'manual',
    });
  });

  it('refuses a redirect from a public host to 127.0.0.1 (the second request is never made)', async () => {
    const fetchImpl = vi.fn(async () => redirect('https://127.0.0.1:6379/'));
    await expect(
      safeOutboundFetch(
        'https://hooks.example.com/x',
        {},
        { lookup: publicLookup, fetchImpl }
      )
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to the metadata address, to http, and to a name that resolves internally', async () => {
    for (const location of [
      'http://169.254.169.254/',
      'http://example.com/',
      '//169.254.169.254/',
      'https://[::ffff:10.0.0.1]/',
    ]) {
      const fetchImpl = vi.fn(async () => redirect(location, 301));
      await expect(
        safeOutboundFetch(
          'https://hooks.example.com/x',
          {},
          { lookup: publicLookup, fetchImpl }
        ),
        location
      ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
    const fetchImpl = vi.fn(async () =>
      redirect('https://rebind.example.net/')
    );
    const lookup = async (host: string) => [
      { address: host === 'rebind.example.net' ? '192.168.0.9' : PUBLIC },
    ];
    await expect(
      safeOutboundFetch(
        'https://hooks.example.com/x',
        {},
        { lookup, fetchImpl }
      )
    ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect to another public https URL (validated) and stops after the limit', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => (n++ === 0 ? redirect('/next') : ok()));
    await expect(
      safeOutboundFetch(
        'https://hooks.example.com/x',
        {},
        { lookup: publicLookup, fetchImpl }
      )
    ).resolves.toMatchObject({ status: 200 });
    expect(fetchImpl.mock.calls[1]![0]).toBe('https://hooks.example.com/next');

    const loop = vi.fn(async () => redirect('/again'));
    await expect(
      safeOutboundFetch(
        'https://hooks.example.com/x',
        {},
        { lookup: publicLookup, fetchImpl: loop }
      )
    ).rejects.toMatchObject({
      code: 'too-many-redirects',
    });
    expect(loop).toHaveBeenCalledTimes(MAX_OUTBOUND_REDIRECTS + 1);
  });

  it('cancels the body of every 3xx it follows, and of the last one when it gives up', async () => {
    const cancelled: number[] = [];
    let n = 0;
    const withBody = (location: string) => {
      const id = n++;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('redirect body'));
          },
          cancel() {
            cancelled.push(id);
          },
        }),
        { status: 302, headers: { location } }
      );
    };
    const loop = vi.fn(async () => withBody('/again'));
    await expect(
      safeOutboundFetch(
        'https://hooks.example.com/x',
        {},
        { lookup: publicLookup, fetchImpl: loop }
      )
    ).rejects.toMatchObject({ code: 'too-many-redirects' });
    expect(cancelled).toEqual([0, 1, 2, 3]);
  });
});

describe('the notification channels validate right before sending', () => {
  it('WebhookChannel does not call fetch for an internal URL', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok'));
    try {
      const { WebhookChannel } =
        await import('@/app/api/_lib/notifications/channels/webhook');
      for (const recipient of [
        'http://169.254.169.254/',
        'http://127.0.0.1:6379/',
        'http://[::ffff:10.0.0.1]/',
      ]) {
        await expect(
          new WebhookChannel().send({
            alertId: 'a',
            userId: 'u',
            channel: 'WEBHOOK',
            recipient,
            subject: 's',
            content: 'c',
            metadata: {},
          } as never)
        ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('SlackChannel refuses anything but https://hooks.slack.com/services/... before building a webhook', async () => {
    const { SlackChannel } =
      await import('@/app/api/_lib/notifications/channels/slack');
    for (const recipient of [
      'http://127.0.0.1:6379/',
      'https://127.0.0.1/services/x',
      'https://evil.example.com/services/T/B/x',
      'https://hooks.slack.com.evil.example.com/services/x',
      'https://hooks.slack.com/other',
    ]) {
      await expect(
        new SlackChannel().send({
          alertId: 'a',
          userId: 'u',
          channel: 'SLACK',
          recipient,
          subject: 's',
          content: 'c',
          metadata: {},
        } as never),
        recipient
      ).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    }
  });

  it('every fetch / webhook send in the channels goes through the helper (source check)', () => {
    const dir = resolve(__dirname, '../../../app/api/_lib/notifications');
    expect(readFileSync(resolve(dir, 'channels/webhook.ts'), 'utf8')).toMatch(
      /safeOutboundFetch\(webhookUrl/
    );
    expect(
      readFileSync(resolve(dir, 'channels/webhook.ts'), 'utf8')
    ).not.toMatch(/[^.]\bfetch\(/);
    const slack = readFileSync(resolve(dir, 'channels/slack.ts'), 'utf8');
    expect(slack.indexOf('checkSlackWebhookUrl(webhookUrl)')).toBeGreaterThan(
      0
    );
    expect(slack.indexOf('checkSlackWebhookUrl(webhookUrl)')).toBeLessThan(
      slack.indexOf('new IncomingWebhook')
    );
  });

  it('the test route answers with a generic message, not error.message (CWE-209)', () => {
    const route = readFileSync(
      resolve(__dirname, '../../../app/api/notifications/test/route.ts'),
      'utf8'
    );
    expect(route).not.toMatch(/error\.message/);
  });
});

describe('checkSlackWebhookUrl', () => {
  it('accepts the Slack form and nothing else', () => {
    expect(
      checkSlackWebhookUrl('https://hooks.slack.com/services/T000/B000/XXXX')
        .hostname
    ).toBe('hooks.slack.com');
    for (const bad of [
      'http://hooks.slack.com/services/x',
      'https://hooks.slack.com/',
      'https://slack.com/services/x',
    ])
      expect(() => checkSlackWebhookUrl(bad), bad).toThrow(
        UnsafeOutboundUrlError
      );
  });
});

describe('notification preference settings schema (HTTP route and socket share it)', () => {
  const parse = (pref: unknown) =>
    notificationPreferencesSchema.safeParse([pref]);
  const webhook = (url: unknown, extra: object = {}) => ({
    channel: 'WEBHOOK',
    isEnabled: true,
    settings: { url, ...extra },
  });
  const slack = (webhookUrl: unknown) => ({
    channel: 'SLACK',
    isEnabled: true,
    settings: { webhookUrl },
  });

  it('accepts a public https webhook and a Slack webhook', () => {
    expect(
      parse(
        webhook('https://hooks.example.com/notify', {
          method: 'POST',
          headers: { 'X-Token': 'abc' },
          includeMetadata: true,
        })
      ).success
    ).toBe(true);
    expect(
      parse(slack('https://hooks.slack.com/services/T000/B000/XXXX')).success
    ).toBe(true);
    expect(
      parse({
        channel: 'EMAIL',
        isEnabled: true,
        settings: {},
      }).success
    ).toBe(true);
  });

  it.each(INTERNAL_URLS.filter(u => !u.startsWith('https://hooks')))(
    'rejects the webhook URL %s',
    url => {
      expect(parse(webhook(url)).success).toBe(false);
    }
  );

  it.each([
    'http://hooks.slack.com/services/x',
    'https://169.254.169.254/services/x',
    'https://example.com/services/x',
    'https://hooks.slack.com/',
  ])('rejects the Slack URL %s', url => {
    expect(parse(slack(url)).success).toBe(false);
  });

  it.each([
    ['a webhook with an empty url', webhook('')],
    [
      'a webhook with method GET',
      webhook('https://hooks.example.com/', { method: 'GET' }),
    ],
    [
      'an unknown key in settings (strict)',
      webhook('https://hooks.example.com/', { proxy: 'http://127.0.0.1' }),
    ],
    [
      'a webhook key on a Slack setting',
      {
        channel: 'SLACK',
        isEnabled: true,
        settings: { url: 'https://hooks.example.com/' },
      },
    ],
    ['an unknown channel', { channel: 'FAX', isEnabled: true }],
    [
      'settings that are not an object',
      { channel: 'EMAIL', isEnabled: true, settings: 'x' },
    ],
    [
      'a bad email',
      { channel: 'EMAIL', isEnabled: true, settings: { email: 'nope' } },
    ],
    [
      'an oversized header value',
      webhook('https://hooks.example.com/', {
        headers: { a: 'x'.repeat(2000) },
      }),
    ],
  ])('rejects %s', (_label, pref) => {
    expect(parse(pref).success).toBe(false);
  });

  it('HTTP route and server.ts use this schema (not their own z.unknown / z.record(z.any()))', () => {
    const root = resolve(__dirname, '../../..');
    const route = readFileSync(
      resolve(root, 'app/api/notifications/preferences/route.ts'),
      'utf8'
    );
    expect(route).toContain("from '@/app/lib/notifications/preference-schema'");
    expect(route).not.toMatch(/z\.record\(z\.any\(\)\)/);
    expect(
      readFileSync(
        resolve(root, 'app/lib/socket-handlers/notification-preferences.ts'),
        'utf8'
      )
    ).toContain('preference-schema');
  });
});
