/**
 * The settings screen after the UX rework: a table of contents that marks where you are, the sessions grouped into
 * this device and the others, the state of each notification destination, and the reset as a dangerous action
 * that asks first.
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
import SettingsPage from '@/app/dashboard/settings/page';
import NotificationsPage from '@/app/dashboard/settings/notifications/page';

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
const en = getMessages('en').settings;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

interface Call {
  url: string;
  method: string;
}
let calls: Call[] = [];

const session = (
  id: string,
  isCurrent: boolean,
  lastActivity: string,
  userAgent: string | null = null
) => ({
  id,
  isCurrent,
  lastActivity,
  createdAt: '2026-11-01T00:00:00.000Z',
  expiresAt: '2026-12-30T00:00:00.000Z',
  ipAddress: null,
  userAgent,
});

const preferences = [
  { channel: 'EMAIL', isEnabled: true, settings: {}, severityFilter: [] },
  {
    channel: 'SLACK',
    isEnabled: true,
    settings: { webhookUrlSet: true, webhookUrlLast4: '2lkU' },
    severityFilter: [],
  },
  {
    channel: 'WEBHOOK',
    isEnabled: false,
    settings: { urlSet: true, urlLast4: '9abc' },
    severityFilter: [],
  },
];

function installFetch(sessions: unknown[], prefs: unknown[] = preferences) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const call = {
        url: String(input),
        method: (init.method ?? 'GET').toUpperCase(),
      };
      calls.push(call);
      if (call.method === 'GET' && call.url === '/api/user/sessions')
        return json(200, { sessions, total: sessions.length });
      if (
        call.method === 'GET' &&
        call.url === '/api/notifications/preferences'
      )
        return json(200, { preferences: prefs, externalNotify: true });
      if (
        call.method === 'DELETE' &&
        call.url === '/api/notifications/preferences'
      )
        return json(200, {});
      if (call.url.startsWith('/api/auth/')) return json(503, {});
      return json(404, {});
    })
  );
}

const open = (locale: 'ja' | 'en' = 'ja') =>
  rtlRender(<SettingsPage />, { wrapper: i18nWrapper(locale) });
const openNotifications = (locale: 'ja' | 'en' = 'ja') =>
  rtlRender(<NotificationsPage />, { wrapper: i18nWrapper(locale) });

beforeEach(() => {
  calls = [];
  window.location.hash = '';
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('sessions', () => {
  const chrome =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0 Safari/537.36';
  const firefox =
    'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0';

  it('pins this device on top and lists the others under their own heading, with the short device name', async () => {
    installFetch([
      session('b', false, '2026-12-03T10:00:00.000Z', firefox),
      session('a', true, '2026-12-01T10:00:00.000Z', chrome),
    ]);
    open();
    const rows = await screen.findAllByTestId('session-row');
    expect(rows[0].textContent).toContain('Chrome · macOS');
    expect(rows[0].textContent).toContain(t.sessions.current);
    expect(rows[1].textContent).toContain('Firefox · Linux');
    const card = screen.getByRole('region', { name: t.sessions.title });
    const others = within(card).getByRole('heading', {
      name: format(t.sessions.othersTitle, { count: 1 }),
    });
    const list = within(card).getByRole('list', { name: others.textContent! });
    expect(within(list).getAllByTestId('session-row')).toHaveLength(1);
  });

  it('tells the person when this device is the only one', async () => {
    installFetch([session('a', true, '2026-12-01T10:00:00.000Z', chrome)]);
    open();
    expect(await screen.findByTestId('sessions-alone')).toBeTruthy();
    expect(screen.getAllByTestId('session-row')).toHaveLength(1);
  });

  it('shows how long ago a session was last used, so unnamed rows can be told apart', async () => {
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    installFetch([
      session('a', true, new Date().toISOString(), chrome),
      session('b', false, hourAgo),
    ]);
    open();
    const rows = await screen.findAllByTestId('session-row');
    expect(rows[1].textContent).toContain(t.sessions.untitled);
    expect(rows[1].textContent).toContain('1 時間前');
  });

  it('names a row without a device by when it started, so no two rows read the same', async () => {
    installFetch([
      session('a', true, '2026-12-01T10:00:00.000Z', chrome),
      session('b', false, '2026-12-02T10:00:00.000Z'),
      session('c', false, '2026-12-03T10:00:00.000Z'),
    ]);
    open();
    const rows = await screen.findAllByTestId('session-row');
    const bare = rows.slice(1).map(r => r.querySelector('p')!.textContent);
    expect(bare[0]).toContain(t.sessions.untitled);
    expect(bare[0]).toContain('2026');
    // each title appears once: the started time is not repeated in the detail line
    for (const row of rows.slice(1))
      expect(row.textContent!.match(/開始/g)).toHaveLength(1);
  });

  it('ends this device with the same asking as before, from a danger-styled button', async () => {
    installFetch([session('a', true, '2026-12-01T10:00:00.000Z', chrome)]);
    open();
    const button = await screen.findByRole('button', {
      name: t.sessions.endCurrentLabel,
    });
    expect(button.className).toContain('text-danger');
  });
});

describe('notification destinations', () => {
  it.each([
    ['email', 'on'],
    ['slack', 'on'],
    ['webhook', 'off'],
  ])('%s is %s', async (channel, state) => {
    installFetch([]);
    openNotifications();
    const form = await screen.findByTestId(`notify-${channel}`);
    const badge = within(form).getByTestId(`notify-${channel}-state`);
    expect(badge.getAttribute('data-state')).toBe(state);
    // in words, not by colour alone
    expect(badge.textContent).toBe(t.notify.state[state as 'on' | 'off']);
  });

  it('says "not set" for a Slack or webhook with no saved URL, in both languages', async () => {
    installFetch([], []);
    openNotifications('en');
    const slack = await screen.findByTestId('notify-slack');
    expect(within(slack).getByTestId('notify-slack-state').textContent).toBe(
      en.notify.state.unset
    );
    expect(
      within(screen.getByTestId('notify-webhook')).getByTestId(
        'notify-webhook-state'
      ).textContent
    ).toBe(en.notify.state.unset);
  });

  it('flags unsaved changes and turns the save button into the primary one', async () => {
    installFetch([]);
    openNotifications();
    const email = await screen.findByTestId('notify-email');
    const save = within(email).getByRole('button', { name: t.notify.save });
    expect(within(email).queryByText(t.notify.unsaved)).toBeNull();
    expect(save.className).not.toContain('bg-primary');
    fireEvent.click(within(email).getByLabelText(t.notify.enabled));
    expect(within(email).getByText(t.notify.unsaved)).toBeTruthy();
    expect(save.className).toContain('bg-primary');
  });

  it('keeps the long rules in a closed disclosure, and the description short', async () => {
    installFetch([]);
    const { container } = openNotifications();
    await screen.findByTestId('notify-email');
    const rules = within(screen.getByTestId('notify-email')).getByText(
      format(t.notify.email.rules, { max: MAX_EMAIL_BATCHES_PER_HOUR })
    );
    expect(rules.closest('details')).not.toBeNull();
    expect(rules.closest('details')!.open).toBe(false);
    const detail = screen.getByText(t.notify.detailBody);
    expect(detail.closest('details')!.open).toBe(false);
    expect(t.notify.description.length).toBeLessThan(90);
    expect(container.querySelectorAll('details').length).toBeGreaterThan(1);
  });

  it('puts the reset apart as a dangerous action, and asks before it sends anything', async () => {
    installFetch([]);
    openNotifications();
    await screen.findByTestId('notify-slack');
    const group = screen.getByRole('group', { name: t.notify.dangerTitle });
    const reset = within(group).getByRole('button', { name: t.notify.reset });
    expect(reset.className).toContain('text-danger');
    fireEvent.click(reset);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: t.cancel }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(
      calls.filter(c => c.method === 'DELETE' && c.url.includes('preferences'))
    ).toHaveLength(0);
    fireEvent.click(reset);
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: t.notify.resetConfirm,
      })
    );
    await waitFor(() =>
      expect(
        calls.filter(
          c =>
            c.method === 'DELETE' && c.url === '/api/notifications/preferences'
        )
      ).toHaveLength(1)
    );
  });

  it('save and test sit in one footer row of the destination', async () => {
    installFetch([]);
    openNotifications();
    const slack = await screen.findByTestId('notify-slack');
    const save = within(slack).getByRole('button', { name: t.notify.save });
    const test = within(slack).getByRole('button', { name: t.notify.test });
    expect(save.parentElement).toBe(test.parentElement);
  });
});
