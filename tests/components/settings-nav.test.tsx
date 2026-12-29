/**
 * One navigation for every settings page: the items, the page that is open, the layout of the column; the notification
 * section on its own page (reached also from the old `#notifications` link); the GitHub page with its guide at the
 * bottom and a link to "if it does not work" from a failed result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactElement } from 'react';
import { connection } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
import SettingsLayout from '@/app/dashboard/settings/layout';
import { isCurrentSettingsPath } from '@/app/dashboard/settings/model';
import SettingsPage from '@/app/dashboard/settings/page';
import NotificationsPage from '@/app/dashboard/settings/notifications/page';
import GithubView, {
  type GithubViewProps,
} from '@/app/dashboard/settings/github/GithubView';

const nav = vi.hoisted(() => ({ pathname: '/dashboard/settings' }));
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace, refresh: vi.fn() }),
  usePathname: () => nav.pathname,
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: 'a', email: 'a@example.com', role: 'USER' },
  }),
}));

const render = (ui: ReactElement, locale: 'ja' | 'en' = 'ja') =>
  rtlRender(ui, { wrapper: i18nWrapper(locale) });

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
let calls: string[] = [];
beforeEach(() => {
  calls = [];
  replace.mockClear();
  // jsdom has no scrollIntoView
  Element.prototype.scrollIntoView = vi.fn();
  window.location.hash = '';
  nav.pathname = '/dashboard/settings';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === '/api/user/sessions') return json(200, { sessions: [] });
      if (url === '/api/notifications/preferences')
        return json(200, { preferences: [] });
      return json(503, {});
    })
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const t = getMessages('ja').settings;

describe('the settings navigation', () => {
  it('lists the four pages in a fixed order, as a column from lg', () => {
    render(
      <SettingsLayout>
        <p>body</p>
      </SettingsLayout>
    );
    const navEl = screen.getByRole('navigation', { name: t.navLabel });
    const links = within(navEl).getAllByRole('link');
    expect(links.map(a => a.getAttribute('href'))).toEqual([
      '/dashboard/settings',
      '/dashboard/settings/notifications',
      '/dashboard/settings/team',
      '/dashboard/settings/github',
    ]);
    expect(links.map(a => a.textContent)).toEqual([
      'アカウント',
      '通知',
      'チーム',
      'GitHub 連携',
    ]);
    expect(navEl.className).toContain('lg:sticky');
    expect(within(navEl).getByRole('list').className).toContain('lg:flex-col');
    expect(screen.getByText('body')).toBeTruthy();
  });

  it('is the same in English, with the integration item named as the page is', () => {
    render(
      <SettingsLayout>
        <p>body</p>
      </SettingsLayout>,
      'en'
    );
    const en = getMessages('en').settings;
    const links = within(
      screen.getByRole('navigation', { name: en.navLabel })
    ).getAllByRole('link');
    expect(links.map(a => a.textContent)).toEqual([
      'Account',
      'Notifications',
      'Team',
      'GitHub integration',
    ]);
  });

  it.each([
    ['/dashboard/settings', '/dashboard/settings'],
    ['/dashboard/settings/', '/dashboard/settings'],
    ['/dashboard/settings/notifications', '/dashboard/settings/notifications'],
    ['/dashboard/settings/team', '/dashboard/settings/team'],
    ['/dashboard/settings/github', '/dashboard/settings/github'],
  ])('marks only the page %s as current', (pathname, current) => {
    nav.pathname = pathname;
    render(
      <SettingsLayout>
        <p>body</p>
      </SettingsLayout>
    );
    const marked = screen
      .getByRole('navigation', { name: t.navLabel })
      .querySelectorAll('[aria-current]');
    expect(marked).toHaveLength(1);
    expect(marked[0].getAttribute('aria-current')).toBe('page');
    expect(marked[0].getAttribute('href')).toBe(current);
  });

  it('keeps the item of a page open while a page below it is open; the account item is only its own page', () => {
    expect(
      isCurrentSettingsPath(
        '/dashboard/settings/team/anything',
        '/dashboard/settings/team'
      )
    ).toBe(true);
    expect(
      isCurrentSettingsPath('/dashboard/settings/team', '/dashboard/settings')
    ).toBe(false);
    expect(
      isCurrentSettingsPath(
        '/dashboard/settings/teamwork',
        '/dashboard/settings/team'
      )
    ).toBe(false);
  });
});

describe('the account page', () => {
  it('no longer carries a table of contents or the links to team and GitHub; it ends with language and licenses', () => {
    render(<SettingsPage />);
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('region', { name: t.notify.title })).toBeNull();
    expect(
      screen.getByRole('link', { name: t.licenses }).getAttribute('href')
    ).toBe('/dashboard/licenses');
    expect(calls).not.toContain('/api/notifications/preferences');
  });

  it('sends an old #notifications link to the notification page', () => {
    window.location.hash = '#notifications';
    render(<SettingsPage />);
    expect(replace).toHaveBeenCalledWith('/dashboard/settings/notifications');
  });

  it('does not move on another hash or on none', () => {
    window.location.hash = '#sessions';
    render(<SettingsPage />);
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(['profile', 'password', 'sessions'])(
    'scrolls to #%s once the page is drawn (the browser did it before the page existed)',
    id => {
      const scroll = vi.fn();
      Element.prototype.scrollIntoView = scroll;
      window.location.hash = `#${id}`;
      render(<SettingsPage />);
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(scroll.mock.contexts[0]).toBe(document.getElementById(id));
      expect(replace).not.toHaveBeenCalled();
    }
  );

  it('does not scroll without a hash, or to a hash that is not a section of the page', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<SettingsPage />);
    window.location.hash = '#elsewhere';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    expect(scroll).not.toHaveBeenCalled();
  });

  it('follows a hash that changes while the page is open', async () => {
    render(<SettingsPage />);
    window.location.hash = '#notifications';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith('/dashboard/settings/notifications')
    );
  });
});

describe('the notification page', () => {
  it('shows the notification card under its own heading, and says nothing of MFA', async () => {
    render(<NotificationsPage />);
    expect(
      screen.getByRole('heading', { level: 1, name: t.navNotifications })
    ).toBeTruthy();
    expect(screen.getByRole('region', { name: t.notify.title })).toBeTruthy();
    await screen.findByTestId('notify-email');
    expect(screen.queryByText(/2 要素認証|Two-factor/)).toBeNull();
    expect(calls.some(u => u.includes('/api/user/mfa'))).toBe(false);
    // the sessions belong to the account page
    expect(calls).not.toContain('/api/user/sessions');
  });
});

function githubProps(over: Partial<GithubViewProps> = {}): GithubViewProps {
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
    ...over,
  };
  return props;
}

describe('the GitHub page: the connect section', () => {
  it('says the short version and shows the connect button, with the details closed', () => {
    const props = githubProps();
    render(<GithubView {...props} />);
    const section = screen.getByRole('region', { name: 'GitHub を接続' });
    expect(
      within(section).getByText(/読み取りだけです。書き込みの権限は求めず/)
    ).toBeTruthy();
    const details = within(section).getByTestId('access-notice');
    expect(details.tagName).toBe('DETAILS');
    expect((details as HTMLDetailsElement).open).toBe(false);
    expect(
      within(details).getByText('この接続で Ceviora ができること・できないこと')
        .tagName
    ).toBe('SUMMARY');
    const button = within(section).getByRole('button', {
      name: getMessages('ja').github.connect,
    });
    // the button is not pushed below the long list: nothing but the closed disclosure sits between
    expect(
      details.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
});

describe('the GitHub page', () => {
  function view(over: Partial<GithubViewProps> = {}) {
    render(<GithubView {...githubProps(over)} />);
  }
  it('puts the usage guide after the connections and the findings, and keeps it open (not a disclosure)', () => {
    view();
    const guide = screen.getByTestId('github-guide');
    expect(guide.tagName).toBe('SECTION');
    const connect = screen.getByRole('heading', { name: 'GitHub を接続' });
    const findings = document.getElementById('github-findings')!;
    const after = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(after(connect, guide)).toBe(true);
    expect(after(findings, guide)).toBe(true);
  });

  it.each([
    'not-authorized',
    'approval-requested',
    'state-invalid',
    'session-expired',
  ] as const)(
    'links a failed result (%s) to "if it does not work", which is open',
    code => {
      view({ result: code });
      const banner = screen.getByTestId('install-result');
      const link = within(banner).getByRole('link', {
        name: 'うまくいかないときの手順を見る',
      });
      const target = document.getElementById(
        link.getAttribute('href')!.slice(1)
      )!;
      expect(target).toBe(screen.getByTestId('guide-trouble'));
      expect((target as HTMLDetailsElement).open).toBe(true);
    }
  );

  it.each(['connected', 'cancelled'] as const)(
    'adds no link to a result that needs no help (%s)',
    code => {
      view({ result: code });
      expect(
        within(screen.getByTestId('install-result')).queryByRole('link')
      ).toBeNull();
    }
  );
});
