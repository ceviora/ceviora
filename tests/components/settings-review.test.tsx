/**
 * Review fixes of the settings rework: the wording of "3 hours ago", the clock of each load, the scroll to a section
 * that keeps up with the cards above it, the name of a session with no device, the disclosure markers, and the
 * "test only" state of a destination while the server does not send incidents to Slack and webhooks.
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
import { connection } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
import * as model from '@/app/dashboard/settings/model';
import * as layoutModule from '@/app/dashboard/settings/layout';
import SettingsPage from '@/app/dashboard/settings/page';
import NotificationsPage from '@/app/dashboard/settings/notifications/page';
import GithubView, {
  type GithubViewProps,
} from '@/app/dashboard/settings/github/GithubView';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/settings',
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: 'a', email: 'a@example.com', role: 'USER' },
  }),
}));

const ja = getMessages('ja').settings;
const en = getMessages('en').settings;
const render = (ui: ReactElement, locale: 'ja' | 'en' = 'ja') =>
  rtlRender(ui, { wrapper: i18nWrapper(locale) });
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  isCurrent: false,
  lastActivity: iso(T0 - HOUR),
  createdAt: iso(T0 - 48 * HOUR),
  expiresAt: iso(T0 + 24 * HOUR),
  ipAddress: null,
  userAgent: null,
  ...over,
});

function installFetch(
  sessions: unknown[],
  prefs: { list?: unknown[]; externalNotify?: boolean } = {},
  onDelete?: () => void
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url === '/api/user/sessions')
        return json(200, { sessions });
      if (method === 'DELETE' && url.startsWith('/api/user/sessions/')) {
        onDelete?.();
        return json(200, {});
      }
      if (method === 'GET' && url === '/api/notifications/preferences')
        return json(200, {
          preferences: prefs.list ?? [],
          ...(prefs.externalNotify === undefined
            ? {}
            : { externalNotify: prefs.externalNotify }),
        });
      return json(503, {});
    })
  );
}

beforeEach(() => {
  history.replaceState(null, '', '#');
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('CRO-1: the relative time', () => {
  it('takes its brackets from the dictionary: full width in Japanese, half width in English', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    installFetch([row('a', { isCurrent: true })]);
    render(<SettingsPage />);
    const jaRow = (await screen.findAllByTestId('session-row'))[0];
    expect(jaRow.textContent).toMatch(/最終利用 .+（1 時間前）/);
    cleanup();
    render(<SettingsPage />, 'en');
    const enRow = (await screen.findAllByTestId('session-row'))[0];
    expect(enRow.textContent).toMatch(/Last active .+ \(1 hour ago\)/);
    expect(enRow.textContent).not.toContain('（');
    expect(ja.sessions.lastActiveAgo).toBe('{when}（{ago}）');
    expect(en.sessions.lastActiveAgo).toBe('{when} ({ago})');
  });

  it('takes the clock again when the list is loaded again', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(T0);
    installFetch([row('a', { isCurrent: true }), row('b')]);
    render(<SettingsPage />);
    let rows = await screen.findAllByTestId('session-row');
    expect(rows[1].textContent).toContain('1 時間前');
    now.mockReturnValue(T0 + 2 * HOUR);
    fireEvent.click(
      within(rows[1]).getByRole('button', { name: /のセッションを終了/ })
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: ja.sessions.confirm,
      })
    );
    await waitFor(() =>
      expect(screen.getByTestId('sessions-done').textContent).not.toBe('')
    );
    await waitFor(async () => {
      rows = await screen.findAllByTestId('session-row');
      expect(rows[1].textContent).toContain('3 時間前');
    });
  });
});

describe('CRO-2: the scroll to a section keeps up with the cards above', () => {
  let resized: () => void = () => {};
  beforeEach(() => {
    resized = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        live = true;
        constructor(callback: () => void) {
          resized = () => this.live && callback();
        }
        observe() {}
        disconnect() {
          this.live = false;
        }
      }
    );
  });

  it('puts the view back when the content changes height, until the person scrolls', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    installFetch([]);
    history.replaceState(null, '', '#sessions'); // sets the hash without a hashchange event
    render(<SettingsPage />);
    expect(scroll).toHaveBeenCalledTimes(1);
    resized();
    expect(scroll).toHaveBeenCalledTimes(2);
    resized();
    expect(scroll).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event('wheel'));
    resized();
    expect(scroll).toHaveBeenCalledTimes(3);
  });

  it.each(['touchstart', 'keydown', 'pointerdown'])(
    'stops for %s too',
    type => {
      const scroll = vi.fn();
      Element.prototype.scrollIntoView = scroll;
      installFetch([]);
      history.replaceState(null, '', '#password'); // sets the hash without a hashchange event
      render(<SettingsPage />);
      window.dispatchEvent(new Event(type));
      resized();
      expect(scroll).toHaveBeenCalledTimes(1);
    }
  );

  it('stops when the page is scrolled away from the section by other means (a scrollbar drag, CRO-8)', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    installFetch([]);
    history.replaceState(null, '', '#sessions'); // sets the hash without a hashchange event
    render(<SettingsPage />);
    expect(scroll).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('scroll')); // no move: still ours
    resized();
    expect(scroll).toHaveBeenCalledTimes(2);
    Object.defineProperty(window, 'scrollY', {
      value: 400,
      configurable: true,
    });
    window.dispatchEvent(new Event('scroll'));
    resized();
    expect(scroll).toHaveBeenCalledTimes(2);
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  });

  it('moves at once, whatever the scroll-behavior of the page, so its own scroll is never taken for one by the person (CRO-11)', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    installFetch([]);
    history.replaceState(null, '', '#sessions'); // sets the hash without a hashchange event
    render(<SettingsPage />);
    expect(scroll).toHaveBeenCalledWith({
      block: 'start',
      behavior: 'instant',
    });
  });

  it('stops by itself after a few seconds', () => {
    vi.useFakeTimers();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    installFetch([]);
    history.replaceState(null, '', '#profile'); // sets the hash without a hashchange event
    render(<SettingsPage />);
    vi.advanceTimersByTime(6000);
    resized();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('is not started without a section hash', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    installFetch([]);
    render(<SettingsPage />);
    resized();
    expect(scroll).not.toHaveBeenCalled();
  });
});

describe('CRO-3 and CRO-4: where the helpers live', () => {
  it('no longer has the unused visibleSessions', () => {
    expect('visibleSessions' in model).toBe(false);
  });
  it('keeps the path check in the model, and the layout file exports only the layout', () => {
    expect(typeof model.isCurrentSettingsPath).toBe('function');
    expect(Object.keys(layoutModule)).toEqual(['default']);
  });
  it('has the settings path once, in the model the layout reads (CRO-10)', () => {
    expect(model.SETTINGS_BASE).toBe('/dashboard/settings');
    expect(
      model.isCurrentSettingsPath(
        model.SETTINGS_BASE,
        '/dashboard/settings/team'
      )
    ).toBe(false);
    expect(
      model.isCurrentSettingsPath(model.SETTINGS_BASE, '/dashboard/settings')
    ).toBe(true);
  });
});

describe('CRO-7: the name of a session with no device', () => {
  it('says when it started only if the API gave the start, else when it was last used (CRO-9), else just "session"', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    installFetch([
      row('a', { isCurrent: true }),
      row('b'),
      row('c', { createdAt: null }),
      row('d', { createdAt: null, lastActivity: null }),
    ]);
    render(<SettingsPage />);
    const rows = await screen.findAllByTestId('session-row');
    const titles = rows.map(r => r.querySelector('p')!.textContent);
    expect(titles.filter(x => x!.includes('（開始'))).toHaveLength(2);
    expect(titles.filter(x => x!.includes('（最終利用'))).toHaveLength(1);
    expect(titles.filter(x => x === ja.sessions.untitled)).toHaveLength(1);
  });
});

describe('CRO-5: the disclosures show that they open', () => {
  const noFlex = (root: ParentNode) => {
    const summaries = [...root.querySelectorAll('summary')];
    expect(summaries.length).toBeGreaterThan(0);
    for (const s of summaries) {
      expect(s.className).toContain('list-item');
      expect(s.className).toContain('marker:text-fg-muted');
      expect(s.className.split(/\s+/)).not.toContain('flex');
    }
  };

  it('on the notification page', async () => {
    installFetch([]);
    const { container } = render(<NotificationsPage />);
    await screen.findByTestId('notify-email');
    noFlex(container);
    expect(container.querySelectorAll('summary').length).toBeGreaterThanOrEqual(
      2
    );
  });

  it('on the GitHub page', () => {
    const props: GithubViewProps = {
      state: 'ready',
      teams: [{ id: 't-1', name: 'Platform' }],
      teamId: 't-1',
      onTeamChange: vi.fn(),
      onRetry: vi.fn(),
      role: 'OWNER',
      connections: [connection()],
      result: null,
      connectedLogin: null,
      onDismissResult: vi.fn(),
      starting: false,
      notConfigured: false,
      startError: null,
      onConnect: vi.fn(),
      busyRepos: new Set(),
      toggleError: null,
      onToggle: vi.fn(),
      refreshing: false,
      onRefresh: vi.fn(),
      onWorkflowScan: vi.fn(),
      busyScans: new Set(),
      scanErrors: new Map(),
    };
    const { container } = render(<GithubView {...props} />);
    noFlex(container);
  });
});

describe('CRO-6: a destination that only the test reaches', () => {
  const pref = (
    channel: string,
    isEnabled: boolean,
    settings: Record<string, unknown> = {}
  ): model.PreferenceItem => ({
    channel,
    isEnabled,
    settings,
    severityFilter: [],
  });
  const slackSet = { webhookUrlSet: true, webhookUrlLast4: 'XXXX' };

  it('channelState: Slack and webhook that are on are "test only" while the server switch is off', () => {
    expect(model.channelState('SLACK', pref('SLACK', true, slackSet))).toBe(
      'testOnly'
    );
    expect(
      model.channelState('SLACK', pref('SLACK', true, slackSet), false)
    ).toBe('testOnly');
    expect(
      model.channelState('SLACK', pref('SLACK', true, slackSet), true)
    ).toBe('on');
    // off and not set are what they are, whatever the switch says
    expect(
      model.channelState('SLACK', pref('SLACK', false, slackSet), false)
    ).toBe('off');
    expect(model.channelState('SLACK', pref('SLACK', true), false)).toBe(
      'unset'
    );
    // e-mail is not behind the switch
    expect(model.channelState('EMAIL', pref('EMAIL', true), false)).toBe('on');
  });

  const badge = async (channel: string) =>
    (await screen.findByTestId(`notify-${channel}-state`)).textContent;
  const list = [
    pref('SLACK', true, slackSet),
    pref('WEBHOOK', true, { urlSet: true, urlLast4: '3456' }),
  ];

  it.each([
    ['ja', ja],
    ['en', en],
  ] as const)(
    'says so on the badge while the switch is off (%s)',
    async (locale, t) => {
      installFetch([], { list, externalNotify: false });
      render(<NotificationsPage />, locale);
      expect(await badge('slack')).toBe(t.notify.state.testOnly);
      expect(await badge('webhook')).toBe(t.notify.state.testOnly);
      expect(await badge('email')).toBe(t.notify.state.on);
    }
  );

  it('an older server that does not say counts as off', async () => {
    installFetch([], { list });
    render(<NotificationsPage />);
    expect(await badge('slack')).toBe(ja.notify.state.testOnly);
  });

  it('says "on" for Slack and webhook once the server switch is on', async () => {
    installFetch([], { list, externalNotify: true });
    render(<NotificationsPage />);
    expect(await badge('slack')).toBe(ja.notify.state.on);
    expect(await badge('webhook')).toBe(ja.notify.state.on);
  });
});
