/**
 * GitHub connection screen (data): the roles come with the teams, a start answered 503 NOT_CONFIGURED disables the
 * button, the browser is sent only where the API said (and only to github.com's install page), switching reloads and
 * explains a refusal, the install result is shown once and the query is removed from the address bar.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { connection, ok } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import GithubContent, {
  POLL_MAX,
  POLL_MS,
} from '@/app/dashboard/settings/github/GithubContent';
import type { GithubApi } from '@/app/dashboard/settings/github/api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

function makeApi(over: Partial<GithubApi> = {}): GithubApi {
  return {
    listTeams: vi.fn().mockResolvedValue(
      ok([
        { id: 't-1', name: 'Platform', role: 'OWNER' },
        { id: 't-2', name: 'Data', role: 'VIEWER' },
      ])
    ),
    listConnections: vi.fn().mockResolvedValue(ok([connection()])),
    startInstall: vi.fn().mockResolvedValue(
      ok({
        url: 'https://github.com/apps/ceviora-dev/installations/new?state=x',
      })
    ),
    setEnabled: vi.fn().mockResolvedValue(ok(null)),
    ...over,
  };
}

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper() });

beforeEach(() => {
  window.history.replaceState(null, '', '/dashboard/settings/github');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('GithubContent', () => {
  it('loads the teams, then the connections of the selected one, with its role', async () => {
    const api = makeApi();
    render(<GithubContent api={api} />);
    expect(screen.getByTestId('github-loading')).toBeInTheDocument();
    expect(await screen.findByTestId('connection-card')).toBeInTheDocument();
    expect(api.listConnections).toHaveBeenCalledWith('t-1', expect.anything());
    expect(screen.getByRole('button', { name: 'GitHub を接続' })).toBeEnabled();
  });

  it('hides the connect button in a team where the user is a viewer', async () => {
    const api = makeApi({
      listConnections: vi
        .fn()
        .mockResolvedValue(ok([connection({ role: 'VIEWER' })])),
    });
    render(<GithubContent api={api} preferredTeamId="t-2" />);
    await screen.findByTestId('connection-card');
    expect(screen.queryByRole('button', { name: 'GitHub を接続' })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('shows a failed load with a retry that loads again', async () => {
    const listConnections = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValue(ok([connection()]));
    render(<GithubContent api={makeApi({ listConnections })} />);
    fireEvent.click(await screen.findByRole('button', { name: '再試行' }));
    expect(await screen.findByTestId('connection-card')).toBeInTheDocument();
  });

  it('shows no connections as an empty list', async () => {
    render(
      <GithubContent
        api={makeApi({ listConnections: vi.fn().mockResolvedValue(ok([])) })}
      />
    );
    expect(await screen.findByTestId('connections-empty')).toBeInTheDocument();
  });
});

describe('connecting', () => {
  it('sends the browser to the URL the API returned', async () => {
    const api = makeApi();
    const navigate = vi.fn();
    render(<GithubContent api={api} navigate={navigate} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'GitHub を接続' })
    );
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(
        'https://github.com/apps/ceviora-dev/installations/new?state=x'
      )
    );
    expect(api.startInstall).toHaveBeenCalledWith('t-1', 'install');
    // the page is leaving: no second start
    expect(
      screen.getByRole('button', { name: 'GitHub へ移動しています…' })
    ).toBeDisabled();
  });

  it('asks for the user authorization alone from the second button', async () => {
    const api = makeApi();
    const navigate = vi.fn();
    render(<GithubContent api={api} navigate={navigate} />);
    fireEvent.click(await screen.findByTestId('connect-authorize'));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(api.startInstall).toHaveBeenCalledWith('t-1', 'authorize');
  });

  it('says the App is not set up on 503 NOT_CONFIGURED and disables the button', async () => {
    const navigate = vi.fn();
    const api = makeApi({
      startInstall: vi
        .fn()
        .mockResolvedValue({ ok: false, status: 503, code: 'NOT_CONFIGURED' }),
    });
    render(<GithubContent api={api} navigate={navigate} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'GitHub を接続' })
    );
    expect(await screen.findByTestId('not-configured')).toHaveTextContent(
      'この環境では GitHub の接続が設定されていません'
    );
    expect(
      screen.getByRole('button', { name: 'GitHub を接続' })
    ).toBeDisabled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'オーナーまたは管理者だけ'],
    [500, '接続を始められませんでした'],
    [0, '接続を始められませんでした'],
  ])('explains a start that answered %s', async (status, text) => {
    const api = makeApi({
      startInstall: vi.fn().mockResolvedValue({ ok: false, status }),
    });
    render(<GithubContent api={api} navigate={vi.fn()} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'GitHub を接続' })
    );
    expect(await screen.findByText(new RegExp(text))).toHaveAttribute(
      'role',
      'alert'
    );
    expect(screen.getByRole('button', { name: 'GitHub を接続' })).toBeEnabled();
  });
});

describe('the install result', () => {
  it('shows it, removes it from the address bar and keeps the other parameters', async () => {
    window.history.replaceState(
      null,
      '',
      '/dashboard/settings/github?team=t-1&github_install=approval-requested'
    );
    render(<GithubContent api={makeApi()} result="approval-requested" />);
    expect(await screen.findByTestId('install-result')).toHaveAttribute(
      'data-code',
      'approval-requested'
    );
    expect(window.location.search).toBe('?team=t-1');
    // still shown after the query is gone
    expect(screen.getByTestId('install-result')).toBeInTheDocument();
  });

  it('can be dismissed', async () => {
    render(<GithubContent api={makeApi()} result="state-invalid" />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'メッセージを閉じる' })
    );
    expect(screen.queryByTestId('install-result')).toBeNull();
  });

  it('names the account of the installation the callback made, in the team it came with', async () => {
    const api = makeApi({
      listConnections: vi.fn().mockResolvedValue(
        ok([
          // not the newest row on purpose: the id of the callback decides, not the order
          connection({ id: 'c-new', teamId: 't-2', accountLogin: 'newly' }),
          connection({ id: 'c-old', teamId: 't-2', accountLogin: 'older' }),
        ])
      ),
    });
    render(
      <GithubContent
        api={api}
        result="connected"
        preferredTeamId="t-2"
        installationRowId="c-old"
      />
    );
    expect(await screen.findByTestId('install-result')).toHaveTextContent(
      'older を接続しました'
    );
    expect(api.listConnections).toHaveBeenCalledWith('t-2', expect.anything());
  });

  it('shows "connected" without a login when the installation is not in the list of the team', async () => {
    render(
      <GithubContent
        api={makeApi()}
        result="connected"
        installationRowId="somebody-elses"
      />
    );
    const banner = await screen.findByTestId('install-result');
    expect(banner).toHaveTextContent('GitHub を接続しました');
    expect(banner).not.toHaveTextContent('acme');
  });

  it('shows "connected" without a login when the URL was made by hand (no installation id)', async () => {
    render(<GithubContent api={makeApi()} result="connected" />);
    const banner = await screen.findByTestId('install-result');
    expect(banner).toHaveTextContent('GitHub を接続しました');
    expect(banner).not.toHaveTextContent('acme');
  });

  it('never names a login for a result that is not "connected"', async () => {
    render(
      <GithubContent
        api={makeApi()}
        result="already-connected"
        installationRowId="c-1"
      />
    );
    expect(await screen.findByTestId('install-result')).not.toHaveTextContent(
      'acme'
    );
  });

  it('leaves the address bar alone when there was no result', async () => {
    window.history.replaceState(
      null,
      '',
      '/dashboard/settings/github?team=t-1'
    );
    render(<GithubContent api={makeApi()} />);
    await screen.findByTestId('connection-card');
    expect(window.location.search).toBe('?team=t-1');
    expect(screen.queryByTestId('install-result')).toBeNull();
  });
});

describe('switching a repository', () => {
  it('turns it off, then loads again', async () => {
    const api = makeApi();
    render(<GithubContent api={api} />);
    fireEvent.click(
      await screen.findByRole('switch', { name: '同期 acme/web' })
    );
    await waitFor(() =>
      expect(api.setEnabled).toHaveBeenCalledWith('r-1', false)
    );
    await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['PROJECT_DELETED', '削除されている'],
    ['INSTALLATION_REMOVED', '削除されている'],
    [undefined, '切り替えられませんでした'],
  ])('explains a refusal (%s) and loads again', async (code, text) => {
    const api = makeApi({
      setEnabled: vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        ...(code ? { code } : {}),
      }),
    });
    render(<GithubContent api={api} />);
    fireEvent.click(
      await screen.findByRole('switch', { name: '同期 acme/web' })
    );
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.map(a => a.textContent).join(' ')).toContain(text);
    await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2));
  });
});

describe('waiting for the worker', () => {
  it('asks again while something is pending, and stops at the limit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const listConnections = vi
      .fn()
      .mockResolvedValue(
        ok([connection({ repositoriesSyncPending: true, repositories: [] })])
      );
    render(<GithubContent api={makeApi({ listConnections })} />);
    await screen.findByTestId('repos-syncing');
    expect(listConnections).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    await waitFor(() => expect(listConnections).toHaveBeenCalledTimes(2));
    for (let i = 0; i < POLL_MAX + 5; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS);
      });
    }
    // the first load, then exactly POLL_MAX more: no further look after the limit
    expect(listConnections).toHaveBeenCalledTimes(POLL_MAX + 1);
  });

  it('does not poll when nothing is pending', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = makeApi();
    render(<GithubContent api={api} />);
    await screen.findByTestId('connection-card');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(api.listConnections).toHaveBeenCalledTimes(1);
  });

  it('refreshes on request', async () => {
    const api = makeApi();
    render(<GithubContent api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: '更新' }));
    await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2));
  });
});

describe('not set up', () => {
  it('shows the notice from the start and disables the button, without any start call', async () => {
    const api = makeApi();
    render(<GithubContent api={api} configured={false} />);
    expect(await screen.findByTestId('not-configured')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'GitHub を接続' })
    ).toBeDisabled();
    // the rest of the screen is still there
    expect(screen.getByTestId('connection-card')).toBeInTheDocument();
    expect(api.startInstall).not.toHaveBeenCalled();
  });

  it('does not show the notice when it is set up', async () => {
    render(<GithubContent api={makeApi()} configured />);
    await screen.findByTestId('connection-card');
    expect(screen.queryByTestId('not-configured')).toBeNull();
  });
});

describe('leaving the screen', () => {
  it('does not look again after it is unmounted', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const listConnections = vi.fn().mockResolvedValue(
      ok([
        connection({
          repositoriesSyncPending: true,
          repositoriesSyncRequestedAt: '2026-11-15T03:04:00.000Z',
          repositories: [],
        }),
      ])
    );
    const { unmount } = render(
      <GithubContent api={makeApi({ listConnections })} />
    );
    await screen.findByTestId('repos-syncing');
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(listConnections).toHaveBeenCalledTimes(1);
  });

  it('does not show the refusal of one team on another', async () => {
    const api = makeApi({
      setEnabled: vi.fn().mockResolvedValue({ ok: false, status: 500 }),
    });
    render(<GithubContent api={api} />);
    fireEvent.click(
      await screen.findByRole('switch', { name: '同期 acme/web' })
    );
    await screen.findByText(/切り替えられませんでした/);
    fireEvent.change(screen.getByLabelText('チーム'), {
      target: { value: 't-2' },
    });
    await waitFor(() =>
      expect(api.listConnections).toHaveBeenCalledWith('t-2', expect.anything())
    );
    await screen.findByTestId('connection-card');
    expect(screen.queryByText(/切り替えられませんでした/)).toBeNull();
  });
});
