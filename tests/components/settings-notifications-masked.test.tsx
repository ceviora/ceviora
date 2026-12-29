/**
 * 通知の宛先: サーバーが URL・header の値を返さない（有無と末尾 4 文字・header 名だけ）ときの画面。
 * 保存済みの URL は送り返さず、打ち直したときだけ送る。テスト送信の 429 と EMAIL の宛先の文言。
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
import { getMessages } from '@/app/lib/i18n/messages';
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

const t = getMessages('ja').settings;
const NEW_SLACK = 'https://hooks.slack.com/services/T000/B000/YYYY';

const body = () => ({
  preferences: [
    {
      channel: 'EMAIL',
      isEnabled: true,
      settings: { email: null, digestEnabled: false, digestFrequency: 'daily' },
      severityFilter: [],
    },
    {
      channel: 'SLACK',
      isEnabled: true,
      settings: {
        webhookUrlSet: true,
        webhookUrlLast4: 'XXXX',
      },
      severityFilter: ['CRITICAL'],
    },
    {
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: {
        urlSet: true,
        urlLast4: '3456',
        headerNames: ['Authorization'],
        method: 'POST',
        includeMetadata: true,
      },
      severityFilter: [],
    },
  ],
});

interface Call {
  url: string;
  method: string;
  body: unknown;
}
let calls: Call[] = [];
const json = (status: number, b: unknown, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(b), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

function installFetch(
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
        return json(200, body());
      if (call.url.startsWith('/api/auth/')) return json(503, {});
      return json(404, {});
    })
  );
}
const posts = () =>
  calls.filter(
    c => c.method === 'POST' && c.url === '/api/notifications/preferences'
  );
const okSave = (c: Call) =>
  c.method === 'POST' && c.url === '/api/notifications/preferences'
    ? json(200, { preferences: [] })
    : undefined;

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

describe('サーバーが伏せた値の表示', () => {
  it('末尾 4 文字だけを出す。URL の全文はどこにも無い', async () => {
    installFetch();
    const slack = await open('slack');
    expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
      '…XXXX'
    );
    const webhook = screen.getByTestId('notify-webhook');
    expect(
      within(webhook).getByTestId('notify-webhook-masked').textContent
    ).toBe('…3456');
    expect(document.body.textContent).not.toContain('hooks.slack.com');
  });

  it('保存済みの URL がある Slack は、URL が空でも「必須」と言われない', async () => {
    installFetch(okSave);
    const slack = await open('slack');
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    await waitFor(() => expect(posts()).toHaveLength(1));
  });
});

describe('保存: URL は打ち直したときだけ送る', () => {
  it('Slack: 有効・無効だけ変えて保存すると webhookUrl を送らない（サーバーが保存済みを保つ）', async () => {
    installFetch(okSave);
    const slack = await open('slack');
    fireEvent.click(within(slack).getByLabelText(t.notify.enabled));
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const sent = JSON.stringify(posts()[0].body);
    expect(sent).not.toContain('webhookUrl');
    expect(sent).not.toContain('XXXX');
    expect(posts()[0].body).toEqual({
      preferences: [
        {
          channel: 'SLACK',
          isEnabled: false,
          severityFilter: ['CRITICAL'],
          settings: {},
        },
      ],
    });
  });

  it('Slack: 「変更する」で打った URL は送り、保存の後も画面に全文は出ない', async () => {
    installFetch(okSave);
    const slack = await open('slack');
    fireEvent.click(
      within(slack).getByRole('button', { name: t.notify.change })
    );
    fireEvent.change(within(slack).getByLabelText(t.notify.slack.url), {
      target: { value: NEW_SLACK },
    });
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect((posts()[0].body as any).preferences[0].settings.webhookUrl).toBe(
      NEW_SLACK
    );
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
        'https://hooks.slack.com/services/…YYYY'
      )
    );
    expect(document.body.textContent).not.toContain('T000/B000');
  });

  it('webhook: URL も header も送らない。method などの表に出さない値は保つ', async () => {
    installFetch(okSave);
    const webhook = await open('webhook');
    fireEvent.click(within(webhook).getByLabelText(t.notify.enabled));
    fireEvent.click(
      within(webhook).getByRole('button', { name: t.notify.save })
    );
    await waitFor(() => expect(posts()).toHaveLength(1));
    const sent = (posts()[0].body as any).preferences[0];
    expect(sent.settings).toEqual({ method: 'POST', includeMetadata: true });
    expect(JSON.stringify(sent)).not.toContain('3456');
    expect(JSON.stringify(sent)).not.toContain('Authorization');
  });
});

describe('テスト送信', () => {
  it('429 は上限の文言を出す', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/test'
        ? json(429, { error: 'Too many' }, { 'Retry-After': '300' })
        : undefined
    );
    const slack = await open('slack');
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.test }));
    await waitFor(() =>
      expect(
        within(slack).getByTestId('notify-slack-error').textContent
      ).toContain('5 分')
    );
    expect(
      within(slack).getByTestId('notify-slack-error').textContent
    ).not.toContain(t.notify.testFailed);
  });

  it('EMAIL が本人以外の宛先で 400（コード付き）なら、その説明を出す', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/test'
        ? json(400, { code: 'TEST_EMAIL_OWN_ADDRESS_ONLY' })
        : undefined
    );
    const email = await open('email');
    fireEvent.click(within(email).getByRole('button', { name: t.notify.test }));
    await waitFor(() =>
      expect(within(email).getByTestId('notify-email-error').textContent).toBe(
        t.notify.testEmailOwnOnly
      )
    );
  });
});

describe('秘密を省いた保存の後も「保存済み」は変わらない', () => {
  const save = (scope: HTMLElement) =>
    fireEvent.click(within(scope).getByRole('button', { name: t.notify.save }));
  const settingsOf = (i: number) =>
    (
      posts()[i].body as {
        preferences: { settings: Record<string, unknown> }[];
      }
    ).preferences[0].settings;

  it('Slack: 2 回続けて保存しても、2 回目も webhookUrl を送らず、伏せた表示が残る', async () => {
    installFetch(okSave);
    const slack = await open('slack');
    const enabled = within(slack).getByLabelText(t.notify.enabled);
    fireEvent.click(enabled);
    save(slack);
    await waitFor(() => expect(posts()).toHaveLength(1));
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-done').textContent).toBe(
        t.saved
      )
    );
    expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
      '…XXXX'
    );
    fireEvent.click(enabled);
    save(slack);
    await waitFor(() => expect(posts()).toHaveLength(2));
    for (const i of [0, 1]) {
      expect(JSON.stringify(settingsOf(i))).not.toContain('webhookUrl');
    }
    expect(settingsOf(1)).toEqual({});
    expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
      '…XXXX'
    );
    expect(JSON.stringify(posts().map(c => c.body))).not.toContain('null');
  });

  it('Slack: オフにして保存しても webhookUrl を送らない（消さない）', async () => {
    installFetch(okSave);
    const slack = await open('slack');
    fireEvent.click(within(slack).getByLabelText(t.notify.enabled));
    save(slack);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect((posts()[0].body as any).preferences[0].isEnabled).toBe(false);
    expect(JSON.stringify(settingsOf(0))).not.toContain('webhookUrl');
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
        '…XXXX'
      )
    );
  });

  it('webhook: 続けて保存しても url・headers を送らず、伏せた表示が残る。header 名も残る', async () => {
    installFetch(okSave);
    const webhook = await open('webhook');
    fireEvent.click(within(webhook).getByLabelText(t.notify.enabled));
    save(webhook);
    await waitFor(() => expect(posts()).toHaveLength(1));
    await waitFor(() =>
      expect(
        within(webhook).getByTestId('notify-webhook-done').textContent
      ).toBe(t.saved)
    );
    fireEvent.click(within(webhook).getByLabelText(t.notify.enabled));
    save(webhook);
    await waitFor(() => expect(posts()).toHaveLength(2));
    for (const i of [0, 1]) {
      expect(settingsOf(i)).toEqual({ method: 'POST', includeMetadata: true });
    }
    expect(
      within(webhook).getByTestId('notify-webhook-masked').textContent
    ).toBe('…3456');
  });

  it('応答の行がある: その Set / Last4 / headerNames を表示に使う（画面で規則を作り直さない）', async () => {
    const answer = (c: Call) =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(200, {
            preferences: [
              {
                channel: 'WEBHOOK',
                isEnabled: true,
                settings: {
                  urlSet: true,
                  urlLast4: 'ZZZZ',
                  headerNames: ['X-From-Server'],
                  method: 'POST',
                  includeMetadata: true,
                },
                severityFilter: [],
              },
            ],
          })
        : undefined;
    installFetch(answer);
    const webhook = await open('webhook');
    fireEvent.click(within(webhook).getByLabelText(t.notify.enabled));
    save(webhook);
    await waitFor(() =>
      expect(
        within(webhook).getByTestId('notify-webhook-masked').textContent
      ).toBe('…ZZZZ')
    );
  });

  it('応答の行がある: 打ち直した URL は伏せた形だけを足す（全文は持たない）', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(200, {
            preferences: [
              {
                channel: 'SLACK',
                isEnabled: true,
                settings: {
                  webhookUrlSet: true,
                  webhookUrlLast4: 'YYYY',
                },
                severityFilter: ['CRITICAL'],
              },
            ],
          })
        : undefined
    );
    const slack = await open('slack');
    fireEvent.click(
      within(slack).getByRole('button', { name: t.notify.change })
    );
    fireEvent.change(within(slack).getByLabelText(t.notify.slack.url), {
      target: { value: NEW_SLACK },
    });
    save(slack);
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
        'https://hooks.slack.com/services/…YYYY'
      )
    );
    expect(document.body.textContent).not.toContain('T000/B000');
  });

  it('savedPreference: 応答の行を使い、無いときは前に見せていた Set / Last4 を保つ', async () => {
    const { savedPreference, storedUrl } =
      await import('@/app/dashboard/settings/model');
    const before = {
      channel: 'WEBHOOK',
      isEnabled: true,
      settings: { urlSet: true, urlLast4: '3456', method: 'POST' },
      severityFilter: [],
    };
    const input = {
      channel: 'WEBHOOK' as const,
      isEnabled: false,
      severityFilter: [],
      settings: { method: 'POST' },
    };
    const withRow = savedPreference(input, before, {
      ...before,
      settings: { urlSet: true, urlLast4: '9999', headerNames: ['A'] },
    });
    expect(withRow.settings).toMatchObject({
      urlLast4: '9999',
      headerNames: ['A'],
    });
    const without = savedPreference(input, before);
    expect(storedUrl('WEBHOOK', without)).toBe('…3456');
    expect(without.settings).not.toHaveProperty('headerNames', [
      'Authorization',
    ]);
  });
});
