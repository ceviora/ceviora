/**
 * ADR-0031: the notification settings screen only offers what takes effect. E-mail is on for a person with no saved
 * row, has no address or digest field and says what it covers; a failed test shows the sentence of its code; a webhook
 * URL on Slack's host is explained.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { format, getMessages } from '@/app/lib/i18n/messages';
import { MAX_EMAIL_BATCHES_PER_HOUR } from '@/app/lib/supply-chain/email-cap';
import SettingsPage from '@/app/dashboard/settings/notifications/page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: '山田 太郎', email: 'taro@example.com', role: 'ADMIN' },
    refreshAuth: vi.fn(async () => {}),
  }),
}));

const ja = getMessages('ja').settings;
const en = getMessages('en').settings;

interface Call {
  url: string;
  method: string;
  body: unknown;
}
let calls: Call[] = [];
const json = (status: number, b: unknown) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function installFetch(
  preferences: unknown[],
  handler: (c: Call) => Response | undefined = () => undefined
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const call: Call = {
        url: String(input),
        method: (init.method ?? 'GET').toUpperCase(),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
      };
      calls.push(call);
      const answered = handler(call);
      if (answered) return answered;
      if (
        call.method === 'GET' &&
        call.url === '/api/notifications/preferences'
      )
        return json(200, { preferences });
      if (call.url.startsWith('/api/auth/')) return json(503, {});
      return json(404, {});
    })
  );
}

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const open = async (channel: 'slack' | 'webhook' | 'email') => {
  rtlRender(<SettingsPage />, { wrapper: i18nWrapper('ja') });
  return screen.findByTestId(`notify-${channel}`);
};

const saved = (channel: string, settings: object, isEnabled = true) => ({
  channel,
  isEnabled,
  settings,
  severityFilter: [],
});

describe('メール', () => {
  it('行が無い人にはオンと表示し、アカウントのアドレスと対象の説明を出す', async () => {
    installFetch([]);
    const email = await open('email');
    const toggle = within(email).getByLabelText(
      ja.notify.enabled
    ) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(within(email).getByText(/taro@example\.com/)).toBeTruthy();
    expect(
      within(email).getByText(
        format(ja.notify.email.rules, { max: MAX_EMAIL_BATCHES_PER_HOUR })
      )
    ).toBeTruthy();
    // the cap quoted on the screen is the constant the sender uses
    expect(email.textContent).toContain(`${MAX_EMAIL_BATCHES_PER_HOUR} 通`);
    expect(ja.notify.email.rules).toContain('不審な送信');
    expect(email.textContent).not.toContain(ja.notify.email.account); // the {email} is filled in
  });

  it('保存済みのオフは、オフのまま表示する', async () => {
    installFetch([saved('EMAIL', {}, false)]);
    const email = await open('email');
    expect(
      (within(email).getByLabelText(ja.notify.enabled) as HTMLInputElement)
        .checked
    ).toBe(false);
  });

  it('別のアドレスとダイジェストの欄は無い。保存はスイッチだけを送る', async () => {
    installFetch(
      [saved('EMAIL', { email: 'x@example.org', digestEnabled: true })],
      c =>
        c.method === 'POST' && c.url === '/api/notifications/preferences'
          ? json(200, { preferences: [] })
          : undefined
    );
    const email = await open('email');
    expect(within(email).queryByRole('textbox')).toBeNull();
    expect(within(email).queryByRole('combobox')).toBeNull();
    fireEvent.click(within(email).getByLabelText(ja.notify.enabled));
    fireEvent.click(
      within(email).getByRole('button', { name: ja.notify.save })
    );
    await waitFor(() =>
      expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
    );
    expect(calls.find(c => c.method === 'POST')!.body).toEqual({
      preferences: [{ channel: 'EMAIL', isEnabled: false, severityFilter: [] }],
    });
  });
});

describe('テスト送信の失敗', () => {
  const failWith = (status: number, code: string) => (c: Call) =>
    c.method === 'POST' && c.url === '/api/notifications/test'
      ? json(status, { code, error: 'x' })
      : undefined;

  it.each([
    [400, 'CHANNEL_NOT_ENABLED'],
    [400, 'DESTINATION_MISSING'],
    [400, 'WEBHOOK_URL_IS_SLACK'],
    [422, 'DESTINATION_NOT_ALLOWED'],
    [422, 'DESTINATION_REJECTED'],
    [422, 'DESTINATION_RATE_LIMITED'],
    [422, 'DESTINATION_UNAVAILABLE'],
  ] as const)('%i %s は、その文を出す', async (status, code) => {
    installFetch(
      [saved('SLACK', { webhookUrlSet: true, webhookUrlLast4: 'XXXX' })],
      failWith(status, code)
    );
    const slack = await open('slack');
    fireEvent.click(
      within(slack).getByRole('button', { name: ja.notify.test })
    );
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-error').textContent).toBe(
        ja.notify.testFailures[code]
      )
    );
  });

  it('メールの未確認と、知らないコードや本文は、その文を出さない（固定の文）', async () => {
    installFetch(
      [saved('EMAIL', {})],
      failWith(400, 'TEST_EMAIL_NOT_VERIFIED')
    );
    const email = await open('email');
    fireEvent.click(
      within(email).getByRole('button', { name: ja.notify.test })
    );
    await waitFor(() =>
      expect(within(email).getByTestId('notify-email-error').textContent).toBe(
        ja.notify.testFailures.TEST_EMAIL_NOT_VERIFIED
      )
    );
    cleanup();
    calls = [];
    installFetch(
      [saved('SLACK', { webhookUrlSet: true, webhookUrlLast4: 'XXXX' })],
      c =>
        c.method === 'POST' && c.url === '/api/notifications/test'
          ? json(422, {
              code: 'invalid_token for workspace acme',
              error: 'acme says no',
            })
          : undefined
    );
    const slack = await open('slack');
    fireEvent.click(
      within(slack).getByRole('button', { name: ja.notify.test })
    );
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-error')).toBeTruthy()
    );
    const text = within(slack).getByTestId('notify-slack-error').textContent!;
    expect(text).not.toContain('acme');
    expect(text).not.toContain('invalid_token');
  });

  it('ja と en のすべてのコードに文がある', () => {
    for (const m of [ja, en]) {
      for (const code of [
        'CHANNEL_NOT_ENABLED',
        'DESTINATION_MISSING',
        'CHANNEL_NOT_SUPPORTED',
        'WEBHOOK_URL_IS_SLACK',
        'TEST_EMAIL_NOT_VERIFIED',
        'DESTINATION_NOT_ALLOWED',
        'DESTINATION_REJECTED',
        'DESTINATION_RATE_LIMITED',
        'DESTINATION_UNAVAILABLE',
      ] as const)
        expect(m.notify.testFailures[code].length).toBeGreaterThan(10);
    }
  });
});

describe('Webhook に Slack の URL', () => {
  it('保存の 400（WEBHOOK_URL_IS_SLACK）は、Slack の欄へ案内する', async () => {
    installFetch([], c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(400, {
            error: 'Invalid request data',
            details: [
              {
                code: 'custom',
                message: 'WEBHOOK_URL_IS_SLACK',
                path: [0, 'settings', 'url'],
              },
            ],
          })
        : undefined
    );
    const webhook = await open('webhook');
    fireEvent.change(within(webhook).getByLabelText(ja.notify.webhook.url), {
      target: { value: 'https://hooks.slack.com/services/T000/B000/XXXX' },
    });
    fireEvent.click(
      within(webhook).getByRole('button', { name: ja.notify.save })
    );
    expect(
      await within(webhook).findByText(ja.notify.webhookUrlIsSlack)
    ).toBeTruthy();
  });

  it('ほかの 400 は、これまでの URL の文のまま', async () => {
    installFetch([], c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(400, {
            error: 'Invalid request data',
            details: [{ code: 'custom', message: 'URL not allowed' }],
          })
        : undefined
    );
    const webhook = await open('webhook');
    fireEvent.change(within(webhook).getByLabelText(ja.notify.webhook.url), {
      target: { value: 'https://10.0.0.1/x' },
    });
    fireEvent.click(
      within(webhook).getByRole('button', { name: ja.notify.save })
    );
    expect(await within(webhook).findByText(ja.notify.invalidUrl)).toBeTruthy();
  });
});

describe('行の無い人のメールのテスト', () => {
  it('保存せずにテスト送信でき、サーバーへ要求が飛ぶ（既定でオンだから）', async () => {
    installFetch([], c =>
      c.method === 'POST' && c.url === '/api/notifications/test'
        ? json(200, { message: 'ok' })
        : undefined
    );
    const email = await open('email');
    const button = within(email).getByRole('button', {
      name: ja.notify.test,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() =>
      expect(
        calls.filter(c => c.url === '/api/notifications/test')
      ).toHaveLength(1)
    );
  });
});

describe('テスト送信の成功', () => {
  const ok = (body: object) => (c: Call) =>
    c.method === 'POST' && c.url === '/api/notifications/test'
      ? json(200, body)
      : undefined;
  it('外へ出さない環境（delivery: local）では、届かないと言う。普通は届いたか確かめるよう言う', async () => {
    installFetch(
      [saved('EMAIL', {})],
      ok({ message: 'ok', delivery: 'local' })
    );
    const email = await open('email');
    fireEvent.click(
      within(email).getByRole('button', { name: ja.notify.test })
    );
    await waitFor(() =>
      expect(within(email).getByTestId('notify-email-done').textContent).toBe(
        ja.notify.testLocal
      )
    );
    cleanup();
    installFetch([saved('EMAIL', {})], ok({ message: 'ok' }));
    const again = await open('email');
    fireEvent.click(
      within(again).getByRole('button', { name: ja.notify.test })
    );
    await waitFor(() =>
      expect(within(again).getByTestId('notify-email-done').textContent).toBe(
        ja.notify.testOk
      )
    );
  });
  it('en にも文がある', () => {
    expect(en.notify.testLocal).toContain('SMTP_HOST');
    expect(ja.notify.testLocal).toContain('SMTP_HOST');
  });
});

describe('説明文', () => {
  it('Slack と Webhook へ事案を送る機能が準備中であることを、ja と en の両方で言う', () => {
    expect(ja.notify.description).toContain('準備中');
    expect(en.notify.description).toContain('not available yet');
  });
});
