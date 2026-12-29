/** ADR-0031: the Slack payload and the webhook v1 body are pure functions of their input */
import { describe, expect, it } from 'vitest';
import {
  ELLIPSIS,
  EMPTY_BODY,
  EMPTY_TITLE,
  SLACK_HEADER_MAX,
  SLACK_SECTION_MAX,
  SLACK_TEXT_MAX,
  WEBHOOK_TEXT_MAX,
  buildSlackMessage,
  buildWebhookBody,
  escapeSlackText,
  notificationUrl,
  webhookHeaders,
} from '@/app/lib/notifications/outbound-message';

const BASE = 'https://app.example.com';
const message = {
  title: 'Acme confirms unauthorized access',
  text: 'Rotate the token.',
  path: '/dashboard/vendors?team=t1&incident=i1',
};
type Block = { type: string; text?: { type: string; text: string } };

describe('buildSlackMessage', () => {
  it('a header and a section in plain_text, and the link in one mrkdwn section when the origin is valid', () => {
    const out = buildSlackMessage(message, BASE);
    expect(out.text).toBe(message.title);
    // the top-level text is not read as mrkdwn
    expect(out.mrkdwn).toBe(false);
    const blocks = out.blocks as Block[];
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({
      type: 'header',
      text: { type: 'plain_text', text: message.title, emoji: false },
    });
    expect(blocks[1]).toEqual({
      type: 'section',
      text: { type: 'plain_text', text: message.text, emoji: false },
    });
    expect(blocks[2]).toEqual({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `<${BASE}${message.path}|Open in Ceviora>`,
      },
    });
    // no button: an Incoming Webhook has no interactivity
    expect(JSON.stringify(out)).not.toContain('"actions"');
    expect(JSON.stringify(out)).not.toContain('"button"');
  });

  it('has no link when the origin is not configured', () => {
    const out = buildSlackMessage(message, null);
    expect(out.blocks).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain('Open in Ceviora');
  });

  it('has no link for a path that is not an in-app path', () => {
    for (const path of [
      'https://evil.example/x',
      '//evil.example',
      '/a/../b',
      '/a b',
      undefined,
      null,
    ])
      expect(buildSlackMessage({ ...message, path }, BASE).blocks).toHaveLength(
        2
      );
  });

  it('has no link when the URL would end the mrkdwn link (| < > or white space)', () => {
    for (const path of ['/a|b', '/a<b', '/a>b'])
      expect(buildSlackMessage({ ...message, path }, BASE).blocks).toHaveLength(
        2
      );
    expect(notificationUrl('/ok', `${BASE}/x|y`)).toBeNull();
    expect(notificationUrl('/ok', `${BASE}/x y`)).toBeNull();
  });

  it('the text of a title with Slack markup is escaped and the blocks hold it as plain text', () => {
    const title = 'Hi <!channel> & <@U123> <https://evil.example|click>';
    const out = buildSlackMessage({ ...message, title }, BASE);
    expect(out.text).toBe(
      'Hi &lt;!channel&gt; &amp; &lt;@U123&gt; &lt;https://evil.example|click&gt;'
    );
    expect(out.text).not.toMatch(/[<>]/);
    const header = (out.blocks as Block[])[0]!;
    expect(header.text!.type).toBe('plain_text');
    expect(header.text!.text).toBe(title);
    // the only mrkdwn in the message is the link Ceviora builds
    const mrkdwn = (out.blocks as Block[]).filter(
      b => b.text?.type === 'mrkdwn'
    );
    expect(mrkdwn).toHaveLength(1);
    expect(mrkdwn[0]!.text!.text).not.toContain('evil.example');
  });

  it('a body with Slack markup never reaches mrkdwn', () => {
    const out = buildSlackMessage(
      { ...message, text: '<!here> *bold* <https://evil.example|x>' },
      BASE
    );
    const section = (out.blocks as Block[])[1]!;
    expect(section.text!.type).toBe('plain_text');
  });

  it('cuts a long title and a long body by code points, and the result fits', () => {
    const out = buildSlackMessage(
      { ...message, title: '😀'.repeat(400), text: 'あ'.repeat(5000) },
      BASE
    );
    const blocks = out.blocks as Block[];
    const header = Array.from(blocks[0]!.text!.text);
    expect(header).toHaveLength(SLACK_HEADER_MAX);
    expect(header.at(-1)).toBe(ELLIPSIS);
    const section = Array.from(blocks[1]!.text!.text);
    expect(section).toHaveLength(SLACK_SECTION_MAX);
    expect(section.at(-1)).toBe(ELLIPSIS);
    expect(Array.from(out.text).length).toBeLessThanOrEqual(SLACK_TEXT_MAX);
  });

  it('a text of exactly the limit is not cut', () => {
    const text = 'x'.repeat(SLACK_SECTION_MAX);
    const out = buildSlackMessage({ ...message, text }, BASE);
    expect((out.blocks as Block[])[1]!.text!.text).toBe(text);
  });

  it('an empty title or body is a fixed text (Slack refuses an empty block)', () => {
    const out = buildSlackMessage({ title: '  ', text: '', path: null }, BASE);
    const blocks = out.blocks as Block[];
    expect(out.text).toBe(EMPTY_TITLE);
    expect(blocks[0]!.text!.text).toBe(EMPTY_TITLE);
    expect(blocks[1]!.text!.text).toBe(EMPTY_BODY);
  });

  it('is deterministic', () => {
    expect(buildSlackMessage(message, BASE)).toEqual(
      buildSlackMessage(message, BASE)
    );
  });
});

describe('buildSlackMessage with the configured origin (validatedAppBaseUrl)', () => {
  const keys = ['NEXT_PUBLIC_APP_URL', 'APP_URL'] as const;
  const saved = keys.map(k => process.env[k]);
  const set = (value: string | undefined) => {
    delete process.env['APP_URL'];
    if (value === undefined) delete process.env['NEXT_PUBLIC_APP_URL'];
    else process.env['NEXT_PUBLIC_APP_URL'] = value;
  };
  const restore = () =>
    keys.forEach((k, i) => {
      if (saved[i] === undefined) delete process.env[k];
      else process.env[k] = saved[i];
    });

  it('unset: no link. A javascript: or credentialed origin: no link. https: a link', () => {
    try {
      set(undefined);
      expect(buildSlackMessage(message).blocks).toHaveLength(2);
      for (const bad of [
        'javascript:alert(1)',
        'https://user:pw@app.example.com',
        'app.example.com',
        'https://app.example.com/?x=1',
      ]) {
        set(bad);
        expect(buildSlackMessage(message).blocks, bad).toHaveLength(2);
      }
      set('https://app.example.com/');
      expect(buildSlackMessage(message).blocks).toHaveLength(3);
    } finally {
      restore();
    }
  });
});

describe('buildWebhookBody', () => {
  const meta = { id: 'out-1', createdAt: new Date('2026-12-04T00:00:00Z') };

  it('is ceviora.notification.v1 with every field', () => {
    expect(
      buildWebhookBody(
        {
          type: 'vendor.incident.detected',
          severity: 'HIGH',
          ...message,
          data: { teamId: 't1', incidentId: 'i1' },
        },
        meta,
        BASE
      )
    ).toEqual({
      schema: 'ceviora.notification.v1',
      id: 'out-1',
      type: 'vendor.incident.detected',
      severity: 'HIGH',
      title: message.title,
      text: message.text,
      url: `${BASE}${message.path}`,
      createdAt: '2026-12-04T00:00:00.000Z',
      data: { teamId: 't1', incidentId: 'i1' },
    });
  });

  it('url is null without a valid origin or a safe path, data defaults to {}', () => {
    const body = (path: string | undefined, base: string | null) =>
      buildWebhookBody(
        { type: 'test', severity: 'INFO', ...message, path },
        meta,
        base
      );
    expect(body(message.path, null).url).toBeNull();
    expect(body('//evil', BASE).url).toBeNull();
    expect(body(undefined, BASE).url).toBeNull();
    expect(body(undefined, BASE).data).toEqual({});
  });

  it('cuts the text at 8000 code points and fills an empty one', () => {
    const long = buildWebhookBody(
      { type: 'test', severity: 'INFO', title: 't', text: '😀'.repeat(9000) },
      meta,
      BASE
    );
    expect(Array.from(long.text)).toHaveLength(WEBHOOK_TEXT_MAX);
    expect(
      buildWebhookBody(
        { type: 'test', severity: 'INFO', title: '', text: '' },
        meta,
        BASE
      )
    ).toMatchObject({ title: EMPTY_TITLE, text: EMPTY_BODY });
  });

  it('the headers carry the user agent and the delivery id', () => {
    expect(webhookHeaders('out-1')).toEqual({
      'Content-Type': 'application/json',
      'User-Agent': 'Ceviora-Notify/1',
      'X-Ceviora-Delivery': 'out-1',
    });
  });
});

describe('helpers', () => {
  it('escapeSlackText escapes the three characters, & first', () => {
    expect(escapeSlackText('&lt; <b>')).toBe('&amp;lt; &lt;b&gt;');
  });
});
