/**
 * GitHub integration screen: the usage guide, the fallback button inside "if it does not work", the entry to add
 * repositories in each row, and the name of the settings nav item.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  within,
} from '@testing-library/react';
import { connection } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import GithubView, {
  type GithubViewProps,
} from '@/app/dashboard/settings/github/GithubView';
import messages from '@/app/lib/i18n/messages/settings';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

function view(over: Partial<GithubViewProps> = {}) {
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
  rtlRender(<GithubView {...props} />, { wrapper: i18nWrapper() });
  return props;
}

afterEach(cleanup);

describe('GitHub integration guide', () => {
  it('shows the usage section with the four tasks and numbered steps', () => {
    view();
    const guide = screen.getByTestId('github-guide');
    expect(
      within(guide).getByRole('heading', { level: 2, name: '使い方' })
    ).toBeInTheDocument();
    for (const name of [
      'はじめて連携する',
      '連携済みの account に repo を足す・外す',
      '別の組織や account を足す',
    ]) {
      expect(
        within(guide).getByRole('heading', { level: 3, name })
      ).toBeInTheDocument();
    }
    expect(guide.querySelectorAll('ol')).toHaveLength(3);
    expect(guide).toHaveTextContent('「GitHub を接続」を押します');
  });

  it('titles the screen "GitHub 連携"', () => {
    view();
    expect(
      screen.getByRole('heading', { level: 1, name: 'GitHub 連携' })
    ).toBeInTheDocument();
  });

  it('names the settings nav item "GitHub 連携" (ja) and "GitHub integration" (en)', () => {
    expect(messages.ja.integrations).toBe('GitHub 連携');
    expect(messages.en.integrations).toBe('GitHub integration');
    expect(github.ja.title).toBe('GitHub 連携');
  });

  it('puts the fallback button inside "うまくいかないとき" and calls authorize', () => {
    const props = view();
    const trouble = screen.getByTestId('guide-trouble');
    expect(trouble.tagName).toBe('DETAILS');
    expect(trouble).not.toHaveAttribute('open');
    expect(within(trouble).getByText('うまくいかないとき')).toBeInTheDocument();
    const button = within(trouble).getByTestId('connect-authorize');
    fireEvent.click(button);
    expect(props.onConnect).toHaveBeenCalledWith('authorize');
    expect(
      within(screen.getByTestId('github-guide')).getAllByTestId(
        'connect-authorize'
      )
    ).toHaveLength(1);
  });

  it.each([
    'approval-requested',
    'state-invalid',
    'installation-not-found',
    'multiple-installations',
    'session-expired',
  ] as const)('opens the trouble part for %s', code => {
    view({ result: code });
    expect(screen.getByTestId('guide-trouble')).toHaveAttribute('open');
  });

  it.each(['connected', 'github-unavailable'] as const)(
    'keeps the trouble part closed for %s',
    code => {
      view({ result: code });
      expect(screen.getByTestId('guide-trouble')).not.toHaveAttribute('open');
    }
  );

  it('shows startError and notConfigured next to the fallback button', () => {
    view({ startError: 'start failed x', notConfigured: true });
    const trouble = screen.getByTestId('guide-trouble');
    const err = within(trouble).getByText(/GitHub を接続できませんでした/);
    expect(err).not.toHaveAttribute('role', 'alert');
    expect(within(trouble).getByTestId('connect-authorize')).toHaveAttribute(
      'aria-describedby',
      err.id
    );
    expect(trouble).toHaveTextContent('GitHub 連携を使えません');
  });

  it('does not claim the CLI can match every lockfile problem', () => {
    view();
    const box = screen.getByTestId('guide-lockfile');
    expect(box).not.toHaveTextContent('どちらも');
    expect(box).toHaveTextContent('別の project');
    expect(box).toHaveTextContent('bun.lock は CLI でも読めません');
  });

  it('tells the real way out when more than one account has the App', () => {
    view();
    expect(screen.getByTestId('guide-trouble')).toHaveTextContent(
      'App を一度外してから'
    );
  });

  it('offers no fallback button to a viewer', () => {
    view({ role: 'VIEWER' });
    expect(screen.queryByTestId('connect-authorize')).toBeNull();
  });

  it('explains no-lockfile and unsupported-lockfile and points to the projects screen', () => {
    view();
    const box = screen.getByTestId('guide-lockfile');
    expect(box).toHaveTextContent('lockfile がありません');
    expect(box).toHaveTextContent('workflow の点検が有効なら、点検は動きます');
    expect(box).toHaveTextContent('yarn.lock');
    expect(box).toHaveTextContent('ceviora check');
    expect(
      within(box).getByRole('link', { name: 'プロジェクトの画面を開く' })
    ).toHaveAttribute('href', '/dashboard/projects');
  });

  it('gives each manageable row an entry to add repositories', () => {
    view({
      connections: [
        connection(),
        connection({
          id: 'i-2',
          accountLogin: 'other',
          githubInstallationId: '77',
        }),
      ],
    });
    const cards = screen.getAllByTestId('connection-card');
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card).toHaveTextContent('repo を追加・変更するには');
      expect(
        within(card).getByRole('link', {
          name: /GitHub で repo の選び方を変える/,
        })
      ).toBeInTheDocument();
    }
  });

  it('shows no entry to a viewer', () => {
    view({ connections: [connection({ role: 'VIEWER' })] });
    expect(screen.queryByText(/repo を追加・変更するには/)).toBeNull();
  });
});
