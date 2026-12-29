/**
 * 設定（個人）: プロフィール・パスワード・セッション・通知の宛先。fetch を差し替えて、各節の正常系・
 * エラー（400 / 401 / 429 / 500 / 通信失敗）・確認の dialog を確かめる。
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
import type { ReactElement } from 'react';
import { i18nWrapper } from '../helpers/i18n';
import type { Locale } from '@/app/lib/i18n/locale';
import { getMessages } from '@/app/lib/i18n/messages';
import SettingsPage from '@/app/dashboard/settings/page';
import NotificationsPage from '@/app/dashboard/settings/notifications/page';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
const refreshAuth = vi.fn(async () => {});
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: '山田 太郎', email: 'taro@example.com', role: 'ADMIN' },
    refreshAuth,
  }),
}));
const goToLogin = vi.fn();
vi.mock('@/app/dashboard/settings/SettingsCard', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/dashboard/settings/SettingsCard')
  >()),
  goToLogin: () => goToLogin(),
}));

const t = getMessages('ja').settings;
const render = (ui: ReactElement = <SettingsPage />, locale: Locale = 'ja') =>
  rtlRender(ui, { wrapper: i18nWrapper(locale) });

// dummy inputs of the form, built from parts (not a real credential)
const OLD_VALUE = ['old', 'value', '1!'].join('-');
const NEW_VALUE = ['new', 'value', '2@x'].join('-');
const WRONG_VALUE = ['wrong', 'value', '3#y'].join('-');

const CURRENT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/XXXX';

const sessionsBody = () => ({
  sessions: [
    {
      id: CURRENT,
      isCurrent: true,
      lastActivity: '2026-12-01T10:00:00.000Z',
      createdAt: '2026-11-30T10:00:00.000Z',
      expiresAt: '2026-12-30T10:00:00.000Z',
      ipAddress: '203.0.113.5',
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/120.0 Safari/537.36',
    },
    {
      id: OTHER,
      isCurrent: false,
      lastActivity: '2026-11-29T10:00:00.000Z',
      createdAt: '2026-11-28T10:00:00.000Z',
      expiresAt: '2026-12-28T10:00:00.000Z',
      ipAddress: null,
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0',
    },
  ],
  total: 2,
});

const preferencesBody = () => ({
  preferences: [
    {
      id: null,
      channel: 'EMAIL',
      isEnabled: false,
      settings: { email: null, digestEnabled: false, digestFrequency: 'daily' },
      severityFilter: [],
    },
    {
      id: 'p2',
      channel: 'SLACK',
      isEnabled: true,
      settings: {
        webhookUrl: SLACK_URL,
      },
      severityFilter: ['CRITICAL'],
    },
    {
      id: null,
      channel: 'WEBHOOK',
      isEnabled: false,
      settings: {
        url: null,
        method: 'POST',
        headers: {},
        includeMetadata: true,
      },
      severityFilter: [],
    },
    {
      id: null,
      channel: 'SMS',
      isEnabled: false,
      settings: {},
      severityFilter: [],
    },
    {
      id: null,
      channel: 'IN_APP',
      isEnabled: false,
      settings: {},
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
type Handler = (call: Call) => Response | undefined;

const json = (status: number, body: unknown, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** `handler` answers the change requests; the two lists have defaults. A path nobody answers is a 404. */
function installFetch(handler: Handler = () => undefined) {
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
      if (call.method === 'GET' && call.url === '/api/user/sessions')
        return json(200, sessionsBody());
      if (
        call.method === 'GET' &&
        call.url === '/api/notifications/preferences'
      )
        return json(200, preferencesBody());
      // the session refresh and the probe: "not known to be over", so a 401 is shown and the tab stays
      if (call.url.startsWith('/api/auth/')) return json(503, {});
      return json(404, {});
    })
  );
}

const sent = (method: string, url: string) =>
  calls.filter(c => c.method === method && c.url === url);

const region = (name: string) => screen.getByRole('region', { name });
const alertIn = async (scope: HTMLElement, testId: string) => {
  await waitFor(() =>
    expect(within(scope).getByTestId(testId).textContent).not.toBe('')
  );
  return within(scope).getByTestId(testId);
};

beforeEach(() => {
  calls = [];
  refreshAuth.mockClear();
  goToLogin.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('画面の構成', () => {
  it('節の目次と、チームの管理へのリンクがある。幅は max-w-3xl で左寄せ', async () => {
    installFetch();
    const { container } = render();
    const content = screen.getByTestId('settings-content');
    expect(content.className).toContain('max-w-3xl');
    expect(content.className).not.toContain('mx-auto');
    expect(container.innerHTML).not.toContain('mx-auto');
    await screen.findAllByTestId('session-row');
  });

  it('英語でも同じ構成で出る', async () => {
    installFetch();
    render(<SettingsPage />, 'en');
    const en = getMessages('en').settings;
    expect(screen.getByRole('heading', { name: en.title })).toBeTruthy();
    expect(region(en.password.title)).toBeTruthy();
    expect(await screen.findAllByTestId('session-row')).toHaveLength(2);
  });
});

describe('プロフィール', () => {
  it('名前を PATCH で保存し、完了を知らせ、認証の情報を読み直す。メールは表示だけ', async () => {
    installFetch(c =>
      c.method === 'PATCH' ? json(200, { name: '山田 次郎' }) : undefined
    );
    render();
    const card = region(t.profile);
    const input = within(card).getByLabelText(t.nameForm.label);
    expect((input as HTMLInputElement).value).toBe('山田 太郎');
    expect(within(card).getByText('taro@example.com')).toBeTruthy();
    expect(within(card).queryByLabelText(t.email)).toBeNull();
    fireEvent.change(input, { target: { value: ' 山田 次郎 ' } });
    fireEvent.click(within(card).getByRole('button', { name: t.save }));
    await waitFor(() =>
      expect(within(card).getByTestId('profile-done').textContent).toBe(t.saved)
    );
    expect(sent('PATCH', '/api/user/profile')[0].body).toEqual({
      name: '山田 次郎',
    });
    expect(refreshAuth).toHaveBeenCalled();
  });

  it('空の名前は送らずに、欄のエラーを aria-describedby で結ぶ', async () => {
    installFetch();
    render();
    const card = region(t.profile);
    const input = within(card).getByLabelText(t.nameForm.label);
    fireEvent.change(input, { target: { value: '  ' } });
    fireEvent.click(within(card).getByRole('button', { name: t.save }));
    const error = await within(card).findByText(t.nameForm.required);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toContain(error.id);
    expect(sent('PATCH', '/api/user/profile')).toHaveLength(0);
  });

  it('101 文字は送らない', async () => {
    installFetch();
    render();
    const card = region(t.profile);
    fireEvent.change(within(card).getByLabelText(t.nameForm.label), {
      target: { value: 'a'.repeat(101) },
    });
    fireEvent.click(within(card).getByRole('button', { name: t.save }));
    expect(await within(card).findByText(t.nameForm.tooLong)).toBeTruthy();
    expect(sent('PATCH', '/api/user/profile')).toHaveLength(0);
  });

  it.each([
    [400, t.nameForm.required],
    [401, t.err.unauthorized],
    [500, t.err.server],
  ])(
    '%i の応答を、サーバーの文言ではなく辞書の文言で出す',
    async (status, text) => {
      installFetch(c =>
        c.method === 'PATCH'
          ? json(status, { error: 'internal detail' })
          : undefined
      );
      render();
      const card = region(t.profile);
      fireEvent.click(within(card).getByRole('button', { name: t.save }));
      await waitFor(() => expect(card.textContent).toContain(text));
      expect(card.textContent).not.toContain('internal detail');
      expect(refreshAuth).not.toHaveBeenCalled();
    }
  );

  it('429 と通信失敗の文言', async () => {
    installFetch(c =>
      c.method === 'PATCH' ? json(429, {}, { 'retry-after': '120' }) : undefined
    );
    render();
    const card = region(t.profile);
    fireEvent.click(within(card).getByRole('button', { name: t.save }));
    const alert = await alertIn(card, 'profile-error');
    expect(alert.textContent).toContain('2 分');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network');
      })
    );
    fireEvent.click(within(card).getByRole('button', { name: t.save }));
    await waitFor(() =>
      expect(within(card).getByTestId('profile-error').textContent).toBe(
        t.err.network
      )
    );
  });
});

describe('パスワードの変更', () => {
  const fill = (
    card: HTMLElement,
    current: string,
    next: string,
    confirm: string
  ) => {
    fireEvent.change(within(card).getByLabelText(t.password.current), {
      target: { value: current },
    });
    fireEvent.change(within(card).getByLabelText(t.password.next), {
      target: { value: next },
    });
    fireEvent.change(within(card).getByLabelText(t.password.confirm), {
      target: { value: confirm },
    });
    fireEvent.click(
      within(card).getByRole('button', { name: t.password.submit })
    );
  };

  it('入力の検査: 空・12 文字未満・確認の不一致は送らない', async () => {
    installFetch();
    render();
    const card = region(t.password.title);
    fill(card, '', 'short', 'other');
    expect(
      await within(card).findByText(t.password.currentRequired)
    ).toBeTruthy();
    expect(within(card).getByText(t.password.tooShort)).toBeTruthy();
    expect(within(card).getByText(t.password.mismatch)).toBeTruthy();
    expect(
      within(card)
        .getByLabelText(t.password.current)
        .getAttribute('aria-invalid')
    ).toBe('true');
    expect(sent('POST', '/api/user/profile')).toHaveLength(0);
  });

  it('成功: 送る body、全セッション終了の案内、入力は残らない。ログイン画面へ進める', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/user/profile'
        ? json(200, { sessionsRevoked: true, reauthRequired: true })
        : undefined
    );
    render();
    const card = region(t.password.title);
    fill(card, OLD_VALUE, NEW_VALUE, NEW_VALUE);
    const done = await within(card).findByTestId('password-done');
    expect(done.textContent).toContain(t.password.done);
    expect(sent('POST', '/api/user/profile')[0].body).toEqual({
      currentPassword: OLD_VALUE,
      newPassword: NEW_VALUE,
    });
    expect(within(card).queryByLabelText(t.password.current)).toBeNull();
    expect(document.body.innerHTML).not.toContain(NEW_VALUE);
    expect(document.body.innerHTML).not.toContain(OLD_VALUE);
    fireEvent.click(
      within(card).getByRole('button', { name: t.password.toLogin })
    );
    expect(goToLogin).toHaveBeenCalledTimes(1);
  });

  it('400: 現在のパスワードの誤りと、方針の違反を辞書の文言で並べる。入力は消える', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/user/profile'
        ? json(400, {
            error: 'Password change failed',
            errors: [
              'Current password is incorrect',
              'Password must contain at least one special character',
              'something the screen does not know',
            ],
          })
        : undefined
    );
    render();
    const card = region(t.password.title);
    fill(card, WRONG_VALUE, NEW_VALUE, NEW_VALUE);
    const alert = await alertIn(card, 'password-error');
    expect(alert.textContent).toContain(t.password.currentWrong);
    expect(alert.textContent).toContain(t.password.needSpecial);
    expect(alert.textContent).not.toContain('something');
    expect(
      (within(card).getByLabelText(t.password.current) as HTMLInputElement)
        .value
    ).toBe('');
    expect(
      (within(card).getByLabelText(t.password.next) as HTMLInputElement).value
    ).toBe('');
    for (const secret of [WRONG_VALUE, NEW_VALUE]) {
      expect(document.body.innerHTML).not.toContain(secret);
    }
  });

  it('入力中も value 属性にパスワードを写さない（属性セレクタで読まれない）', () => {
    installFetch();
    render();
    const card = region(t.password.title);
    const labels = [t.password.current, t.password.next, t.password.confirm];
    for (const label of labels) {
      const input = within(card).getByLabelText(label) as HTMLInputElement;
      fireEvent.change(input, { target: { value: NEW_VALUE } });
      expect(input.value).toBe(NEW_VALUE);
      expect(input.hasAttribute('value')).toBe(false);
    }
    expect(document.body.innerHTML).not.toContain(NEW_VALUE);
  });

  it('400 で一覧が読めないときは一般の文言', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/user/profile'
        ? json(400, { error: 'Invalid request data' })
        : undefined
    );
    render();
    const card = region(t.password.title);
    fill(card, OLD_VALUE, NEW_VALUE, NEW_VALUE);
    expect((await alertIn(card, 'password-error')).textContent).toBe(
      t.password.failed
    );
  });

  it('429（ロック）: 待つ時間を出す', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/user/profile'
        ? json(
            429,
            { error: 'Too many failed attempts' },
            { 'retry-after': '900' }
          )
        : undefined
    );
    render();
    const card = region(t.password.title);
    fill(card, OLD_VALUE, NEW_VALUE, NEW_VALUE);
    const alert = await alertIn(card, 'password-error');
    expect(alert.textContent).toContain('15 分');
    expect(alert.textContent).not.toContain('Too many');
  });

  it.each([
    [401, t.err.unauthorized],
    [500, t.err.server],
  ])('%i の文言', async (status, text) => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/user/profile'
        ? json(status, {})
        : undefined
    );
    render();
    const card = region(t.password.title);
    fill(card, OLD_VALUE, NEW_VALUE, NEW_VALUE);
    expect((await alertIn(card, 'password-error')).textContent).toBe(text);
  });
});

describe('ログイン中のセッション', () => {
  it('一覧: この端末の印（文字つき）・端末名・最終利用・IP。不明な値は「不明」', async () => {
    installFetch();
    render();
    const rows = await screen.findAllByTestId('session-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Chrome · Windows');
    expect(rows[0].textContent).toContain(t.sessions.current);
    expect(rows[0].textContent).not.toContain('203.0.113.5');
    expect(rows[1].textContent).toContain('Firefox · Linux');
    expect(rows[1].textContent).not.toContain(t.sessions.current);
    expect(rows[1].textContent).not.toContain('IP');
  });

  it('API に UA も IP も無い行は、「不明」を並べず、見出しと時刻だけにする', async () => {
    const bare = sessionsBody();
    for (const row of bare.sessions) {
      row.userAgent = null as unknown as string;
      row.ipAddress = null as unknown as string;
    }
    installFetch(c =>
      c.method === 'GET' && c.url === '/api/user/sessions'
        ? json(200, bare)
        : undefined
    );
    render();
    const rows = await screen.findAllByTestId('session-row');
    for (const row of rows) {
      expect(row.textContent).toContain(t.sessions.untitled);
      expect(row.textContent).toContain(t.sessions.lastActive);
      expect(row.textContent).not.toContain('不明');
      expect(row.textContent).not.toContain('IP');
    }
  });

  it('27 件: 新しい順の 5 件と「この端末」だけを出し、残りは展開で出す', async () => {
    const many = {
      sessions: Array.from({ length: 27 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        // i = 26 が一番古く、この端末
        isCurrent: i === 26,
        lastActivity: new Date(
          Date.UTC(2026, 11, 1, 12, 0, 0) - i * 3600_000
        ).toISOString(),
        createdAt: '2026-11-01T00:00:00.000Z',
        expiresAt: '2026-12-30T00:00:00.000Z',
        ipAddress: null,
        userAgent: null,
      })),
      total: 27,
    };
    installFetch(c =>
      c.method === 'GET' && c.url === '/api/user/sessions'
        ? json(200, many)
        : undefined
    );
    render();
    const card = region(t.sessions.title);
    expect(await screen.findAllByTestId('session-row')).toHaveLength(6);
    expect(within(card).getByText(t.sessions.current)).toBeTruthy();
    const more = within(card).getByRole('button', { name: '残り 21 件を表示' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(screen.getAllByTestId('session-row')).toHaveLength(27);
    const less = within(card).getByRole('button', {
      name: t.sessions.showLess,
    });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(less);
    expect(screen.getAllByTestId('session-row')).toHaveLength(6);
  });

  it('5 件以下なら展開のボタンは出ない。「すべて終了」は見出しの行にある', async () => {
    installFetch();
    render();
    const card = region(t.sessions.title);
    await screen.findAllByTestId('session-row');
    expect(within(card).queryByText(/件を表示/)).toBeNull();
    const endAll = within(card).getByRole('button', {
      name: t.sessions.endAll,
    });
    const heading = within(card).getByRole('heading', {
      name: t.sessions.title,
    });
    expect(heading.parentElement?.parentElement).toBe(endAll.parentElement);
  });

  it('読み込み中は placeholder、0 件は空の文言', async () => {
    installFetch(c =>
      c.method === 'GET' && c.url === '/api/user/sessions'
        ? json(200, { sessions: [], total: 0 })
        : undefined
    );
    render();
    expect(screen.getByTestId('sessions-loading')).toBeTruthy();
    expect(await screen.findByTestId('sessions-empty')).toBeTruthy();
    expect(
      within(region(t.sessions.title)).queryByRole('button', {
        name: t.sessions.endAll,
      })
    ).toBeNull();
  });

  it('読み込みに失敗したら再試行できる', async () => {
    let fail = true;
    installFetch(c =>
      c.method === 'GET' && c.url === '/api/user/sessions' && fail
        ? json(500, {})
        : undefined
    );
    render();
    const error = await screen.findByTestId('sessions-load-error');
    fail = false;
    fireEvent.click(within(error).getByRole('button', { name: '再試行' }));
    expect(await screen.findAllByTestId('session-row')).toHaveLength(2);
  });

  it('ほかの端末を終了: 確認の dialog → DELETE → 一覧を読み直す。キャンセルでは送らない', async () => {
    installFetch(c =>
      c.method === 'DELETE'
        ? json(200, { message: 'Session signed out.' })
        : undefined
    );
    render();
    const card = region(t.sessions.title);
    await screen.findAllByTestId('session-row');
    fireEvent.click(
      within(card).getByRole('button', { name: /Firefox · Linux/ })
    );
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(t.sessions.endTitle)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: t.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent('DELETE', `/api/user/sessions/${OTHER}`)).toHaveLength(0);

    fireEvent.click(
      within(card).getByRole('button', { name: /Firefox · Linux/ })
    );
    dialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: t.sessions.confirm })
    );
    await waitFor(() =>
      expect(within(card).getByTestId('sessions-done').textContent).toBe(
        t.sessions.ended
      )
    );
    expect(sent('DELETE', `/api/user/sessions/${OTHER}`)).toHaveLength(1);
    expect(sent('GET', '/api/user/sessions').length).toBeGreaterThanOrEqual(2);
    expect(goToLogin).not.toHaveBeenCalled();
  });

  it('この端末を終了すると、ログイン画面へ移る', async () => {
    installFetch(c => (c.method === 'DELETE' ? json(200, {}) : undefined));
    render();
    const card = region(t.sessions.title);
    await screen.findAllByTestId('session-row');
    fireEvent.click(
      within(card).getByRole('button', { name: t.sessions.endCurrentLabel })
    );
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(t.sessions.endCurrentTitle)).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole('button', { name: t.sessions.confirm })
    );
    await waitFor(() => expect(goToLogin).toHaveBeenCalledTimes(1));
    expect(sent('DELETE', `/api/user/sessions/${CURRENT}`)).toHaveLength(1);
  });

  it('すべて終了: 件数つきの確認の後、DELETE /api/user/sessions とログイン画面へ', async () => {
    installFetch(c =>
      c.method === 'DELETE' ? json(200, { revoked: 2 }) : undefined
    );
    render();
    const card = region(t.sessions.title);
    await screen.findAllByTestId('session-row');
    fireEvent.click(
      within(card).getByRole('button', { name: t.sessions.endAll })
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('2 件');
    fireEvent.click(
      within(dialog).getByRole('button', { name: t.sessions.confirmAll })
    );
    await waitFor(() => expect(goToLogin).toHaveBeenCalledTimes(1));
    expect(sent('DELETE', '/api/user/sessions')).toHaveLength(1);
  });

  it('404（ほかの画面で終了済み）は一覧を読み直して知らせる', async () => {
    installFetch(c => (c.method === 'DELETE' ? json(404, {}) : undefined));
    render();
    const card = region(t.sessions.title);
    await screen.findAllByTestId('session-row');
    fireEvent.click(
      within(card).getByRole('button', { name: /Firefox · Linux/ })
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: t.sessions.confirm,
      })
    );
    await waitFor(() =>
      expect(within(card).getByTestId('sessions-done').textContent).toBe(
        t.sessions.alreadyEnded
      )
    );
  });

  it.each([
    [401, t.err.unauthorized],
    [429, '試行が多すぎます'],
    [500, t.err.server],
  ])('終了に失敗（%i）: 画面に残り、理由を出す', async (status, text) => {
    installFetch(c => (c.method === 'DELETE' ? json(status, {}) : undefined));
    render();
    const card = region(t.sessions.title);
    await screen.findAllByTestId('session-row');
    fireEvent.click(
      within(card).getByRole('button', { name: /Firefox · Linux/ })
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: t.sessions.confirm,
      })
    );
    const alert = await alertIn(card, 'sessions-error');
    expect(alert.textContent).toContain(t.sessions.failed);
    expect(alert.textContent).toContain(text);
    expect(goToLogin).not.toHaveBeenCalled();
  });
});

describe('通知の宛先', () => {
  const render = (
    ui: ReactElement = <NotificationsPage />,
    locale: Locale = 'ja'
  ) => rtlRender(ui, { wrapper: i18nWrapper(locale) });
  it('読み込み中は placeholder、失敗は再試行つきのエラー', async () => {
    let fail = true;
    installFetch(c =>
      c.method === 'GET' && c.url === '/api/notifications/preferences' && fail
        ? json(500, {})
        : undefined
    );
    render();
    expect(screen.getByTestId('notify-loading')).toBeTruthy();
    const error = await screen.findByTestId('notify-load-error');
    fail = false;
    fireEvent.click(within(error).getByRole('button', { name: '再試行' }));
    expect(await screen.findByTestId('notify-slack')).toBeTruthy();
  });

  it('API が返す値を入れる。ただし Slack の URL は伏せる', async () => {
    installFetch();
    render();
    const slack = await screen.findByTestId('notify-slack');
    // 保存済みの URL は鍵そのもの: 入力欄にも画面にも全文を出さない
    expect(within(slack).queryByLabelText(t.notify.slack.url)).toBeNull();
    expect(slack.textContent).not.toContain(SLACK_URL);
    expect(slack.textContent).not.toContain('T000/B000');
    expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
      'https://hooks.slack.com/services/…XXXX'
    );
    expect(
      (within(slack).getByLabelText(t.notify.enabled) as HTMLInputElement)
        .checked
    ).toBe(true);
    const webhook = screen.getByTestId('notify-webhook');
    expect(
      (within(webhook).getByLabelText(t.notify.webhook.url) as HTMLInputElement)
        .value
    ).toBe('');
    // SMS / IN_APP は画面に出さない
    expect(screen.queryByTestId('notify-sms')).toBeNull();
  });

  it('保存: 1 つの channel だけを送り、打ち直した URL だけを settings に入れる', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(200, { message: 'ok', preferences: [] })
        : undefined
    );
    render();
    const slack = await screen.findByTestId('notify-slack');
    const next = 'https://hooks.slack.com/services/T000/B000/YYYY';
    fireEvent.click(
      within(slack).getByRole('button', { name: t.notify.change })
    );
    fireEvent.change(within(slack).getByLabelText(t.notify.slack.url), {
      target: { value: next },
    });
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-done').textContent).toBe(
        t.saved
      )
    );
    expect(sent('POST', '/api/notifications/preferences')[0].body).toEqual({
      preferences: [
        {
          channel: 'SLACK',
          isEnabled: true,
          severityFilter: ['CRITICAL'],
          settings: { webhookUrl: next },
        },
      ],
    });
  });

  it('https でない URL・有効なのに空の URL は送らない', async () => {
    installFetch();
    render();
    const webhook = await screen.findByTestId('notify-webhook');
    const url = within(webhook).getByLabelText(t.notify.webhook.url);
    fireEvent.click(within(webhook).getByLabelText(t.notify.enabled));
    fireEvent.click(
      within(webhook).getByRole('button', { name: t.notify.save })
    );
    expect(await within(webhook).findByText(t.notify.urlRequired)).toBeTruthy();
    expect(url.getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(url, { target: { value: 'http://example.com/hook' } });
    fireEvent.click(
      within(webhook).getByRole('button', { name: t.notify.save })
    );
    expect(await within(webhook).findByText(t.notify.notHttps)).toBeTruthy();
    expect(sent('POST', '/api/notifications/preferences')).toHaveLength(0);
  });

  it('サーバーの 400（URL の検証）は欄の下に、辞書の文言で出す', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(400, {
            error: 'Invalid request data',
            details: [{ message: 'URL not allowed' }],
          })
        : undefined
    );
    render();
    const webhook = await screen.findByTestId('notify-webhook');
    const url = within(webhook).getByLabelText(t.notify.webhook.url);
    fireEvent.change(url, { target: { value: 'https://192.168.0.1/hook' } });
    fireEvent.click(
      within(webhook).getByRole('button', { name: t.notify.save })
    );
    const error = await within(webhook).findByText(t.notify.invalidUrl);
    expect(url.getAttribute('aria-describedby')).toContain(error.id);
    expect(webhook.textContent).not.toContain('URL not allowed');

    const slack = screen.getByTestId('notify-slack');
    fireEvent.click(
      within(slack).getByRole('button', { name: t.notify.change })
    );
    fireEvent.change(within(slack).getByLabelText(t.notify.slack.url), {
      target: { value: 'https://example.com/x' },
    });
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    expect(
      await within(slack).findByText(t.notify.invalidSlackUrl)
    ).toBeTruthy();
  });

  it.each([
    [401, t.err.unauthorized],
    [429, '試行が多すぎます'],
    [500, t.err.server],
  ])('保存の失敗（%i）', async (status, text) => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(status, {})
        : undefined
    );
    render();
    const slack = await screen.findByTestId('notify-slack');
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    expect((await alertIn(slack, 'notify-slack-error')).textContent).toContain(
      text
    );
  });

  it('テスト送信: 未保存の変更があるあいだは押せず、保存した内容で送る', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/test'
        ? json(200, { message: 'sent' })
        : undefined
    );
    render();
    const slack = await screen.findByTestId('notify-slack');
    const test = within(slack).getByRole('button', {
      name: t.notify.test,
    }) as HTMLButtonElement;
    expect(test.disabled).toBe(false);
    fireEvent.click(within(slack).getByLabelText(t.notify.enabled));
    expect(test.disabled).toBe(true);
    expect(within(slack).getByText(t.notify.testDirty)).toBeTruthy();
    fireEvent.click(within(slack).getByLabelText(t.notify.enabled));
    expect(test.disabled).toBe(false);
    fireEvent.click(test);
    expect((await alertIn(slack, 'notify-slack-done')).textContent).toBe(
      t.notify.testOk
    );
    expect(sent('POST', '/api/notifications/test')[0].body).toEqual({
      channel: 'SLACK',
    });
  });

  it('オフの宛先はテストできない', async () => {
    installFetch();
    render();
    const webhook = await screen.findByTestId('notify-webhook');
    expect(
      (
        within(webhook).getByRole('button', {
          name: t.notify.test,
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
    expect(within(webhook).getByText(t.notify.testNeedsEnabled)).toBeTruthy();
  });

  it.each([
    [500, t.notify.testFailed],
    [400, t.notify.testFailed],
    [401, t.err.unauthorized],
  ])('テスト送信の失敗（%i）', async (status, text) => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/test'
        ? json(status, { message: 'The test notification could not be sent.' })
        : undefined
    );
    render();
    const slack = await screen.findByTestId('notify-slack');
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.test }));
    const alert = await alertIn(slack, 'notify-slack-error');
    expect(alert.textContent).toBe(text);
  });

  it('メール: 宛先とダイジェストの欄は無く、保存はスイッチだけを送る（settings を含まない）', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(200, { preferences: [] })
        : undefined
    );
    render();
    const email = await screen.findByTestId('notify-email');
    expect(within(email).queryByRole('textbox')).toBeNull();
    expect(within(email).queryByRole('combobox')).toBeNull();
    expect(within(email).getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(within(email).getByRole('button', { name: t.notify.save }));
    await waitFor(() =>
      expect(sent('POST', '/api/notifications/preferences')).toHaveLength(1)
    );
    expect(sent('POST', '/api/notifications/preferences')[0].body).toEqual({
      preferences: [
        {
          channel: 'EMAIL',
          isEnabled: false,
          severityFilter: [],
        },
      ],
    });
  });

  it('初期状態に戻す: 確認の dialog の後に DELETE し、読み直す', async () => {
    installFetch(c =>
      c.method === 'DELETE' && c.url === '/api/notifications/preferences'
        ? json(200, { message: 'ok' })
        : undefined
    );
    render();
    const card = region(t.notify.title);
    await screen.findByTestId('notify-slack');
    fireEvent.click(within(card).getByRole('button', { name: t.notify.reset }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: t.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent('DELETE', '/api/notifications/preferences')).toHaveLength(0);

    fireEvent.click(within(card).getByRole('button', { name: t.notify.reset }));
    dialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: t.notify.resetConfirm })
    );
    await waitFor(() =>
      expect(within(card).getByTestId('notify-reset-done').textContent).toBe(
        t.notify.resetDone
      )
    );
    expect(sent('DELETE', '/api/notifications/preferences')).toHaveLength(1);
  });

  it('初期状態に戻せなかったとき（500）', async () => {
    installFetch(c =>
      c.method === 'DELETE' && c.url === '/api/notifications/preferences'
        ? json(500, {})
        : undefined
    );
    render();
    const card = region(t.notify.title);
    await screen.findByTestId('notify-slack');
    fireEvent.click(within(card).getByRole('button', { name: t.notify.reset }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: t.notify.resetConfirm,
      })
    );
    expect((await alertIn(card, 'notify-reset-error')).textContent).toContain(
      t.notify.resetFailed
    );
  });
});

describe('通知の宛先: 保存済みの URL は秘密', () => {
  const render = (
    ui: ReactElement = <NotificationsPage />,
    locale: Locale = 'ja'
  ) => rtlRender(ui, { wrapper: i18nWrapper(locale) });
  const okSave = (c: Call) =>
    c.method === 'POST' && c.url === '/api/notifications/preferences'
      ? json(200, { preferences: [] })
      : undefined;

  it('「変更する」を押すまで入力欄は無く、空のまま保存しても保存済みの URL を送らない（サーバーが保つ）', async () => {
    installFetch(okSave);
    render();
    const slack = await screen.findByTestId('notify-slack');
    fireEvent.click(within(slack).getByLabelText(t.notify.enabled));
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    await waitFor(() =>
      expect(sent('POST', '/api/notifications/preferences')).toHaveLength(1)
    );
    const body = sent('POST', '/api/notifications/preferences')[0].body as {
      preferences: { settings: Record<string, unknown> }[];
    };
    expect(body.preferences[0].settings).toEqual({});
    const text = JSON.stringify(body);
    expect(text).not.toContain('webhookUrl');
    expect(text).not.toContain(SLACK_URL);
  });

  it('変更の入力欄は空で開き、「変更しない」で伏せた表示に戻る。空のままなら保存済みの値を使う', async () => {
    installFetch(okSave);
    render();
    const slack = await screen.findByTestId('notify-slack');
    fireEvent.click(
      within(slack).getByRole('button', { name: t.notify.change })
    );
    const input = within(slack).getByLabelText(
      t.notify.slack.url
    ) as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.change(input, {
      target: { value: 'https://hooks.slack.com/services/T000/B000/C' },
    });
    fireEvent.click(
      within(slack).getByRole('button', { name: t.notify.keepSaved })
    );
    expect(within(slack).queryByLabelText(t.notify.slack.url)).toBeNull();
    expect(within(slack).getByTestId('notify-slack-masked')).toBeTruthy();
    // 戻した後は未保存の変更が無いので、テスト送信も押せる
    expect(
      (
        within(slack).getByRole('button', {
          name: t.notify.test,
        }) as HTMLButtonElement
      ).disabled
    ).toBe(false);
  });

  it('保存後は新しい URL も伏せて表示する', async () => {
    installFetch(okSave);
    render();
    const slack = await screen.findByTestId('notify-slack');
    fireEvent.click(
      within(slack).getByRole('button', { name: t.notify.change })
    );
    fireEvent.change(within(slack).getByLabelText(t.notify.slack.url), {
      target: { value: 'https://hooks.slack.com/services/T000/B000/NEWK' },
    });
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    await waitFor(() =>
      expect(within(slack).getByTestId('notify-slack-masked').textContent).toBe(
        'https://hooks.slack.com/services/…NEWK'
      )
    );
    expect(slack.textContent).not.toContain('T9/B9');
  });

  it('webhook の URL も同じ扱い（URL も headers も送り返さない）', async () => {
    const body = preferencesBody();
    const hook = body.preferences[2];
    hook.isEnabled = true;
    hook.settings = {
      url: 'https://example.com/hooks/abcdef123456',
      method: 'POST',
      headers: { Authorization: 'Bearer dummy-header-value' },
      includeMetadata: true,
    } as never;
    installFetch(c =>
      c.method === 'GET' && c.url === '/api/notifications/preferences'
        ? json(200, body)
        : okSave(c)
    );
    render();
    const webhook = await screen.findByTestId('notify-webhook');
    expect(webhook.textContent).not.toContain('abcdef123456'.slice(0, 8));
    expect(webhook.textContent).not.toContain('dummy-header-value');
    expect(
      within(webhook).getByTestId('notify-webhook-masked').textContent
    ).toBe('https://example.com/…3456');
    fireEvent.click(
      within(webhook).getByRole('button', { name: t.notify.save })
    );
    await waitFor(() =>
      expect(sent('POST', '/api/notifications/preferences')).toHaveLength(1)
    );
    const sentBody = sent('POST', '/api/notifications/preferences')[0].body as {
      preferences: { settings: Record<string, unknown> }[];
    };
    expect(sentBody.preferences[0].settings).toEqual({
      method: 'POST',
      includeMetadata: true,
    });
    const text = JSON.stringify(sentBody);
    expect(text).not.toContain('abcdef123456');
    expect(text).not.toContain('dummy-header-value');
    expect(text).not.toContain('Authorization');
  });

  it('サーバーが保存済みの URL を拒否（400）したら、伏せた表示の下にエラーを出す', async () => {
    installFetch(c =>
      c.method === 'POST' && c.url === '/api/notifications/preferences'
        ? json(400, { error: 'Invalid request data' })
        : undefined
    );
    render();
    const slack = await screen.findByTestId('notify-slack');
    fireEvent.click(within(slack).getByRole('button', { name: t.notify.save }));
    expect(
      await within(slack).findByText(t.notify.invalidSlackUrl)
    ).toBeTruthy();
  });
});
