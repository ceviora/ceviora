/**
 * GitHub connection screen (presentation): connecting is offered only to OWNER / ADMIN, the result of the install is
 * shown per code, a sync state that is not "matched" is never shown as fine (ADR-0026 §7), a repository whose project
 * was deleted cannot be switched on, and the wording of ADR-0026 §10 is used.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  within,
} from '@testing-library/react';
import { connection, ok, repo } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import GithubView, {
  type GithubViewProps,
} from '@/app/dashboard/settings/github/GithubView';
import {
  RESULT_CODES,
  SYNC_STATUSES,
  type ConnectionItem,
  type RepositoryItem,
} from '@/app/dashboard/settings/github/model';
import { NAMESPACES } from '@/app/lib/i18n/messages';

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

describe('GithubView states', () => {
  it('has exactly one h1', () => {
    view();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('shows a loading state and no connect button while loading', () => {
    view({ state: 'loading' });
    expect(screen.getByTestId('github-loading')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'GitHub を接続' })).toBeNull();
  });

  it('shows a failed load with a retry', () => {
    const props = view({ state: 'error' });
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(props.onRetry).toHaveBeenCalled();
  });

  it('says so when the user is in no team', () => {
    view({ teams: [], teamId: null });
    expect(screen.getByTestId('no-teams')).toBeInTheDocument();
  });

  it('shows an empty list with the next step for a manager, and a different one for a viewer', () => {
    view({ connections: [] });
    expect(screen.getByTestId('connections-empty')).toHaveTextContent(
      '「GitHub を接続」から'
    );
    cleanup();
    view({ connections: [], role: 'VIEWER' });
    expect(screen.getByTestId('connections-empty')).toHaveTextContent(
      'オーナーまたは管理者'
    );
  });
});

describe('connecting', () => {
  it.each(['OWNER', 'ADMIN'] as const)(
    'is offered to %s, with the team name',
    role => {
      const props = view({ role });
      expect(screen.getByTestId('connect-team')).toHaveTextContent(
        '接続先のチーム: Platform'
      );
      fireEvent.click(screen.getByRole('button', { name: 'GitHub を接続' }));
      expect(props.onConnect).toHaveBeenCalledWith('install');
      fireEvent.click(screen.getByTestId('connect-authorize'));
      expect(props.onConnect).toHaveBeenLastCalledWith('authorize');
    }
  );

  it.each(['MEMBER', 'VIEWER', null] as const)('is not offered to %s', role => {
    view({ role });
    expect(screen.queryByRole('button', { name: 'GitHub を接続' })).toBeNull();
    expect(screen.queryByTestId('connect-authorize')).toBeNull();
    expect(screen.getByTestId('connect-viewer')).toBeInTheDocument();
    // the connections can still be read, but nothing can be switched
    expect(screen.getByTestId('connection-card')).toBeInTheDocument();
  });

  it('disables the button and says so when the App is not set up', () => {
    view({ notConfigured: true });
    expect(
      screen.getByRole('button', { name: 'GitHub を接続' })
    ).toBeDisabled();
    expect(screen.getByTestId('connect-authorize')).toBeDisabled();
    expect(screen.getByTestId('not-configured')).toHaveTextContent(
      'この環境では GitHub の接続が設定されていません'
    );
  });

  it('disables the button while starting', () => {
    view({ starting: true });
    expect(
      screen.getByRole('button', { name: 'GitHub へ移動しています…' })
    ).toBeDisabled();
  });

  it('announces a start error', () => {
    view({ startError: '接続を始められませんでした' });
    expect(screen.getByText(/接続を始められません/)).toHaveAttribute(
      'role',
      'alert'
    );
  });

  it('states what is read and kept, and never claims code is not read or nothing is stored', () => {
    view();
    const text = screen.getByTestId('access-notice').textContent ?? '';
    expect(text).toContain('読み取りだけ');
    expect(text).toContain('書き込みの権限は求めません');
    expect(text).toContain('Contents: read');
    expect(text).toContain(
      '既定の branch の名前と最新の commit の sha、root の tree、lockfile'
    );
    expect(text).toContain('lockfile の原文は保存しません');
    expect(text).toContain('社内の package の名前を含む');
    expect(text).not.toContain('コードは読まない');
    expect(text).not.toContain('何も保存しない');
    // the way for people who hand over nothing
    expect(
      within(screen.getByTestId('access-notice')).getByRole('link', {
        name: 'プロジェクトの画面',
      })
    ).toHaveAttribute('href', '/dashboard/projects');
  });

  it('has the same notice in English, with the same claims', () => {
    rtlRender(<GithubView {...baseProps()} />, {
      wrapper: i18nWrapper('en'),
    });
    const text = screen.getByTestId('access-notice').textContent ?? '';
    expect(text).toContain('Read-only');
    expect(text).toContain('Contents: read');
    expect(text).not.toMatch(/does not read|stores nothing/i);
  });
});

function baseProps(): GithubViewProps {
  return {
    state: 'ready',
    teams: [{ id: 't-1', name: 'Platform' }],
    teamId: 't-1',
    onTeamChange: vi.fn(),
    onRetry: vi.fn(),
    role: 'OWNER',
    connections: [],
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
}

describe('the result of the install', () => {
  it('shows the account that was connected', () => {
    view({ result: 'connected', connectedLogin: 'acme' });
    const banner = screen.getByTestId('install-result');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('acme を接続しました');
  });

  it('shows a connected result without a login too', () => {
    view({ result: 'connected' });
    expect(screen.getByTestId('install-result')).toHaveTextContent(
      'GitHub を接続しました'
    );
  });

  it('explains already-connected without moving the connection', () => {
    view({ result: 'already-connected' });
    expect(screen.getByTestId('install-result')).toHaveTextContent(
      'すでに Ceviora のチームに接続されています'
    );
  });

  it('is a notice, not a failure, when the user cancelled on GitHub', () => {
    view({ result: 'cancelled' });
    const banner = screen.getByTestId('install-result');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner).toHaveTextContent('取りやめました');
  });

  it('sends a user whose install is done on GitHub to the second button', () => {
    for (const code of ['session-expired', 'state-invalid'] as const) {
      view({ result: code });
      expect(screen.getByTestId('install-result')).toHaveTextContent(
        'GitHub に導入済みの account を接続'
      );
      cleanup();
    }
  });

  it('tells the organization admin route for approval-requested', () => {
    view({ result: 'approval-requested' });
    expect(screen.getByTestId('install-result')).toHaveTextContent(
      '組織の管理者'
    );
    expect(screen.getByTestId('install-result')).toHaveAttribute(
      'role',
      'status'
    );
  });

  it.each(
    RESULT_CODES.filter(
      c =>
        c !== 'connected' &&
        c !== 'already-connected' &&
        c !== 'approval-requested' &&
        c !== 'cancelled'
    )
  )(
    'announces the failure %s, with the word "失敗", and says nothing was connected or what to do',
    code => {
      view({ result: code });
      const banner = screen.getByTestId('install-result');
      expect(banner).toHaveAttribute('role', 'alert');
      expect(banner).toHaveTextContent('失敗');
      expect(banner.textContent?.length ?? 0).toBeGreaterThan(30);
    }
  );

  it('can be dismissed', () => {
    const props = view({ result: 'state-invalid' });
    fireEvent.click(screen.getByRole('button', { name: 'メッセージを閉じる' }));
    expect(props.onDismissResult).toHaveBeenCalled();
  });

  it('has a message for every code in both languages', () => {
    for (const locale of ['ja', 'en'] as const)
      for (const code of RESULT_CODES)
        expect(NAMESPACES.github[locale].result[code]).toBeTruthy();
  });
});

describe('sync states', () => {
  const only = (status: string, over: Partial<RepositoryItem> = {}) =>
    view({
      connections: [
        connection({ repositories: [repo({ syncStatus: status, ...over })] }),
      ],
    });

  it.each(SYNC_STATUSES.filter(s => s !== 'ok'))(
    'does not show %s as matched',
    status => {
      only(status);
      const badge = screen.getByTestId('sync-status');
      expect(badge).toHaveAttribute('data-status', status);
      expect(badge).not.toHaveTextContent('照合済み');
      expect(badge).not.toHaveTextContent('問題なし');
      expect(screen.getByTestId('repo-row')).not.toHaveTextContent('問題なし');
    }
  );

  it('shows pending as not checked', () => {
    only('pending');
    expect(screen.getByTestId('sync-status')).toHaveTextContent('未検査');
  });

  it('shows ok as matched and says that is not "no incidents"', () => {
    only('ok');
    expect(screen.getByTestId('sync-status')).toHaveTextContent('照合済み');
    expect(screen.getByTestId('repo-row')).toHaveTextContent(
      '事案が無いことを示すものではありません'
    );
  });

  it('shows an unknown state as not confirmed, never as fine', () => {
    only('something-new');
    const badge = screen.getByTestId('sync-status');
    expect(badge).toHaveAttribute('data-status', 'unknown');
    expect(badge).toHaveTextContent('状態を確認できません');
  });

  it('shows a queued sync next to the previous state', () => {
    only('ok', { syncPending: true });
    expect(screen.getByTestId('sync-queued')).toHaveTextContent('同期中');
    expect(screen.getByTestId('sync-status')).toHaveTextContent('照合済み');
  });

  it('shows no queued mark for a repository that is off', () => {
    only('pending', { syncPending: true, enabled: false });
    expect(screen.queryByTestId('sync-queued')).toBeNull();
    expect(screen.getByTestId('sync-disabled')).toHaveTextContent('無効');
  });

  it('shows the last attempt as a time, and "none yet" without one', () => {
    only('ok');
    const time = screen.getByTestId('repo-row').querySelector('time');
    expect(time).toHaveAttribute('datetime', '2026-11-15T03:04:00.000Z');
    expect(time?.textContent).toContain('UTC');
    cleanup();
    only('pending', { lastSyncedAt: null });
    expect(screen.getByTestId('repo-row')).toHaveTextContent('まだありません');
  });

  it('says the list of repositories is being fetched right after binding', () => {
    view({
      connections: [
        connection({ repositoriesSyncPending: true, repositories: [] }),
      ],
    });
    expect(screen.getByTestId('repos-syncing')).toHaveTextContent(
      'repo の一覧を取得しています'
    );
    // not "no repositories" while it is still being fetched
    expect(screen.queryByText('repo はまだありません。')).toBeNull();
  });

  it('says no repositories once the list is fetched and empty', () => {
    view({ connections: [connection({ repositories: [] })] });
    expect(screen.getByText('repo はまだありません。')).toBeInTheDocument();
  });
});

describe('switching a repository', () => {
  it('offers a switch to OWNER / ADMIN, named with the repository, and reports the change', () => {
    const r = repo();
    const props = view({ connections: [connection({ repositories: [r] })] });
    const sw = screen.getByRole('switch', { name: '同期 acme/web' });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(sw);
    expect(props.onToggle).toHaveBeenCalledWith(r, false);
  });

  it('turns an off repository on', () => {
    const r = repo({ enabled: false });
    const props = view({ connections: [connection({ repositories: [r] })] });
    fireEvent.click(screen.getByRole('switch', { name: '同期 acme/web' }));
    expect(props.onToggle).toHaveBeenCalledWith(r, true);
  });

  it('cannot switch on a repository whose project was deleted, and says why', () => {
    view({
      connections: [
        connection({
          repositories: [repo({ enabled: false, projectDeleted: true })],
        }),
      ],
    });
    const sw = screen.getByRole('switch', { name: '同期 acme/web' });
    expect(sw).toBeDisabled();
    expect(sw).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('repo-row')).toHaveTextContent(
      'project が削除されたため、有効にできません'
    );
    expect(sw.getAttribute('aria-describedby')).toBeTruthy();
  });

  it('marks the switch aria-disabled (not disabled) while its change is in flight, and a press does not toggle', () => {
    const props = view({ busyRepos: new Set(['r-1']) });
    const sw = screen.getByRole('switch', { name: '同期 acme/web' });
    expect(sw).toHaveAttribute('aria-disabled', 'true');
    expect(sw).not.toBeDisabled();
    fireEvent.click(sw);
    expect(props.onToggle).not.toHaveBeenCalled();
  });

  it.each(['MEMBER', 'VIEWER'] as const)('shows no switch to %s', role => {
    view({ connections: [connection({ role })] });
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('shows no switch on a removed installation, and says it is removed', () => {
    view({
      connections: [
        connection({
          state: 'removed',
          repositories: [repo({ enabled: false })],
        }),
      ],
    });
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.getByTestId('installation-state')).toHaveTextContent(
      '削除済み'
    );
    expect(screen.getByTestId('connection-card')).toHaveTextContent('30 日後');
  });

  it('shows a suspended installation as suspended', () => {
    view({ connections: [connection({ state: 'suspended' })] });
    expect(screen.getByTestId('installation-state')).toHaveTextContent(
      '停止中'
    );
  });

  it('announces a failed switch', () => {
    view({ toggleError: '切り替えられませんでした。' });
    expect(screen.getByRole('alert')).toHaveTextContent(
      '切り替えられませんでした'
    );
  });
});

describe('many repositories', () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      repo({ id: `r-${i}`, fullName: `acme/repo-${i}` })
    );

  it('says the limit is reached at 50 enabled repositories', () => {
    view({ connections: [connection({ repositories: many(50) })] });
    expect(screen.getByTestId('too-many-repos')).toHaveTextContent(
      '上限の 50 件に達しています'
    );
    expect(screen.getByTestId('too-many-repos')).toHaveTextContent(
      '残りは project にならず照合していません'
    );
  });

  it('does not warn at 49 enabled repositories', () => {
    view({ connections: [connection({ repositories: many(49) })] });
    expect(screen.queryByTestId('too-many-repos')).toBeNull();
  });

  it('counts only enabled repositories: 60 rows with 10 enabled is not at the limit', () => {
    const rows = many(60).map((r, i) => ({ ...r, enabled: i < 10 }));
    view({ connections: [connection({ repositories: rows })] });
    expect(screen.queryByTestId('too-many-repos')).toBeNull();
  });

  it('says "500 or more" when the list was cut at 500', () => {
    view({ connections: [connection({ repositories: many(500) })] });
    expect(screen.getByTestId('connection-card')).toHaveTextContent(
      '500 件以上の repo'
    );
  });

  it('shows the count as is below 500', () => {
    view({ connections: [connection({ repositories: many(120) })] });
    expect(screen.getByTestId('connection-card')).toHaveTextContent(
      '120 件の repo'
    );
  });

  it('shows the first page and the rest on request', () => {
    view({ connections: [connection({ repositories: many(120) })] });
    expect(screen.getAllByTestId('repo-row')).toHaveLength(50);
    fireEvent.click(
      screen.getByRole('button', { name: /さらに表示（残り 70 件）/ })
    );
    expect(screen.getAllByTestId('repo-row')).toHaveLength(100);
  });
});

describe('links', () => {
  it('links to the inbox of the team and to the project of a repository', () => {
    view();
    expect(screen.getByRole('link', { name: '受信箱を開く' })).toHaveAttribute(
      'href',
      '/dashboard/inbox?team=t-1'
    );
    expect(
      screen.getByRole('link', { name: /project を開く/ })
    ).toHaveAttribute('href', '/dashboard/projects/p-1');
  });

  it('links to the installation on github.com, in a new tab with a hint, for a manager only', () => {
    view();
    const link = screen.getByRole('link', {
      name: /GitHub で repo の選び方を変える/,
    });
    expect(link).toHaveAttribute(
      'href',
      'https://github.com/organizations/acme/settings/installations/4242'
    );
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    cleanup();
    view({ connections: [connection({ role: 'VIEWER' })] });
    expect(screen.queryByRole('link', { name: /GitHub で repo/ })).toBeNull();
  });

  it('does not build a link from a login that does not look like one', () => {
    view({ connections: [connection({ accountLogin: 'a/../b' })] });
    expect(screen.queryByRole('link', { name: /GitHub で repo/ })).toBeNull();
  });
});

describe('waiting for the list of repositories', () => {
  const asked = '2026-11-15T03:00:00.000Z';
  const waiting = (now: string) =>
    view({
      now: new Date(now),
      connections: [
        connection({
          repositoriesSyncPending: true,
          repositoriesSyncRequestedAt: asked,
          repositories: [],
        }),
      ],
    });

  it('says it takes a few minutes within ten minutes', () => {
    waiting('2026-11-15T03:09:59.000Z');
    expect(screen.getByTestId('repos-syncing')).toHaveTextContent(
      '数分かかることがあります'
    );
  });

  it('says it takes long, and who to ask, after ten minutes', () => {
    waiting('2026-11-15T03:10:01.000Z');
    expect(screen.getByTestId('repos-syncing')).toHaveTextContent(
      '時間がかかっています。運用者に連絡してください'
    );
  });
});

describe('the wording of the connection', () => {
  it('says notifications carry repository names and what else is stored', () => {
    view();
    const text = screen.getByTestId('access-notice').textContent ?? '';
    expect(text).toContain('通知（メール・Slack）には repo の名前が載ります');
    expect(text).toContain('account の名前と id');
    expect(text).toContain('利用者の id');
    expect(text).toContain('repo の中身で取得するのは');
    expect(text).toContain('公開 registry の部品の名前と版の一覧だけ');
  });

  it('says what an approval request does and does not do', () => {
    view({ result: 'approval-requested' });
    expect(screen.getByTestId('install-result')).toHaveTextContent(
      '依頼の承認だけでは結び付きません'
    );
  });

  it('says the connection was not made and the GitHub side is done when the session expired', () => {
    view({ result: 'session-expired' });
    const banner = screen.getByTestId('install-result');
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner).toHaveTextContent('GitHub 側の導入は済んでいます');
  });

  it('says what happens to the data of a repository that is not found', () => {
    view({
      connections: [
        connection({ repositories: [repo({ syncStatus: 'not-found' })] }),
      ],
    });
    expect(screen.getByTestId('repo-row')).toHaveTextContent(
      '30 日後に project と依存の一覧を消します'
    );
  });
});
