/**
 * The "fetch the repository list again" button of a GitHub connection: only OWNER / ADMIN of a connection not removed
 * see it, it is disabled while a list is pending, pressing it asks the API and reads the connections again, and a
 * refusal is told in words.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import ConnectionCard from '@/app/dashboard/settings/github/ConnectionCard';
import { githubApi, type GithubApi } from '@/app/dashboard/settings/github/api';
import type { ConnectionItem } from '@/app/dashboard/settings/github/model';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const t = github.ja;
const button = () => screen.queryByRole('button', { name: t.requestList });

const card = (c: ConnectionItem, onRequestList = vi.fn()) => {
  rtlRender(
    <ConnectionCard
      connection={c}
      busyRepos={new Set()}
      onToggle={vi.fn()}
      busyScan={false}
      scanError={null}
      onWorkflowScan={vi.fn()}
      listRequest={{
        onRequest: onRequestList,
        busy: false,
        message: null,
        requested: false,
      }}
    />,
    { wrapper: i18nWrapper() }
  );
  return onRequestList;
};

describe('the request button on a connection card', () => {
  it.each(['OWNER', 'ADMIN'] as const)('is offered to an %s', role => {
    const onRequest = card(connection({ role }));
    fireEvent.click(button()!);
    expect(onRequest).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-1' })
    );
  });

  it.each(['MEMBER', 'VIEWER'] as const)('is not offered to a %s', role => {
    card(connection({ role }));
    expect(button()).toBeNull();
  });

  it('is not offered for a removed connection', () => {
    card(connection({ state: 'removed' }));
    expect(button()).toBeNull();
  });

  it('is offered for a suspended connection', () => {
    card(connection({ state: 'suspended' }));
    expect(button()).not.toBeNull();
  });

  it('is disabled while a list is pending', () => {
    card(
      connection({
        repositoriesSyncPending: true,
        repositoriesSyncRequestedAt: new Date().toISOString(),
      })
    );
    expect(button()).toBeDisabled();
  });
});

function makeApi(over: Partial<GithubApi> = {}): GithubApi {
  return {
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't-1', name: 'Platform', role: 'OWNER' }])),
    listConnections: vi.fn().mockResolvedValue(ok([connection()])),
    startInstall: vi.fn(),
    setEnabled: vi.fn(),
    setWorkflowScan: vi.fn(),
    requestRepositoryList: vi.fn().mockResolvedValue(ok({ requested: true })),
    ...over,
  };
}

describe('GithubContent and the request', () => {
  it('asks the API and reads the connections again', async () => {
    const api = makeApi();
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    await waitFor(() => expect(button()).not.toBeNull());
    fireEvent.click(button()!);
    await waitFor(() =>
      expect(api.requestRepositoryList).toHaveBeenCalledWith('c-1')
    );
    await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2));
    for (const text of [
      t.requestListFailed,
      t.requestListForbidden,
      t.requestListRemoved,
    ])
      expect(screen.queryByText(text)).toBeNull();
  });

  it.each([
    [
      { ok: false, status: 409, code: 'INSTALLATION_REMOVED' },
      t.requestListRemoved,
    ],
    [{ ok: false, status: 403 }, t.requestListForbidden],
    [{ ok: false, status: 429 }, t.requestListFailed],
    [{ ok: false, status: 500 }, t.requestListFailed],
  ])('tells a refusal %j in words', async (result, text) => {
    const api = makeApi({
      requestRepositoryList: vi.fn().mockResolvedValue(result),
    });
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    await waitFor(() => expect(button()).not.toBeNull());
    fireEvent.click(button()!);
    expect(await screen.findByText(text)).toBeTruthy();
  });
});

describe('the wait after a request (CRO-1 / TPA-1, CRO-2)', () => {
  const suspendedPending = connection({
    state: 'suspended',
    repositoriesSyncPending: true,
    repositoriesSyncRequestedAt: new Date().toISOString(),
  });

  it('follows a suspended connection it asked for until the list lands', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const listConnections = vi
      .fn()
      .mockResolvedValueOnce(ok([connection({ state: 'suspended' })]))
      .mockResolvedValueOnce(ok([suspendedPending]))
      .mockResolvedValue(ok([connection()]));
    rtlRender(<GithubContent api={makeApi({ listConnections })} />, {
      wrapper: i18nWrapper(),
    });
    await waitFor(() => expect(button()).not.toBeNull());
    fireEvent.click(button()!);
    expect(await screen.findByTestId('repos-syncing')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    await waitFor(() => expect(listConnections).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(screen.queryByTestId('installation-state')).toBeNull()
    );
  });

  it('does not follow a suspended connection nobody asked for here', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const api = makeApi({
      listConnections: vi.fn().mockResolvedValue(ok([suspendedPending])),
    });
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    await screen.findByTestId('connection-card');
    expect(screen.queryByTestId('repos-syncing')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(api.listConnections).toHaveBeenCalledTimes(1);
  });

  it('starts polling again after it used up its rounds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const pendingRepo = connection({
      repositories: [],
      repositoriesSyncPending: false,
    });
    const other = connection({
      id: 'c-2',
      githubInstallationId: '4343',
      repositoriesSyncPending: true,
      repositoriesSyncRequestedAt: new Date().toISOString(),
    });
    const listConnections = vi.fn().mockResolvedValue(ok([pendingRepo, other]));
    rtlRender(<GithubContent api={makeApi({ listConnections })} />, {
      wrapper: i18nWrapper(),
    });
    await screen.findAllByTestId('connection-card');
    for (let i = 0; i < POLL_MAX + 2; i += 1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS);
      });
    const used = listConnections.mock.calls.length;
    expect(used).toBe(POLL_MAX + 1);
    fireEvent.click(screen.getAllByRole('button', { name: t.requestList })[0]!);
    await waitFor(() =>
      expect(listConnections.mock.calls.length).toBe(used + 1)
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS);
    });
    await waitFor(() =>
      expect(listConnections.mock.calls.length).toBe(used + 2)
    );
  });

  it('says a list is already on its way when the request was not taken again', async () => {
    const api = makeApi({
      requestRepositoryList: vi
        .fn()
        .mockResolvedValue(ok({ requested: false })),
    });
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    await waitFor(() => expect(button()).not.toBeNull());
    fireEvent.click(button()!);
    const note = await screen.findByText(t.requestListAlready);
    expect(note.getAttribute('role')).toBe('status');
  });

  it('sends one request for a double click', async () => {
    const requestRepositoryList = vi.fn(() => new Promise<never>(() => {}));
    const api = makeApi({ requestRepositoryList });
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    await waitFor(() => expect(button()).not.toBeNull());
    const b = button()!;
    fireEvent.click(b);
    fireEvent.click(b);
    expect(requestRepositoryList).toHaveBeenCalledTimes(1);
  });

  it('ties the hint to the button for a screen reader (CRO-4)', () => {
    card(connection());
    const hint = button()!.getAttribute('aria-describedby');
    expect(hint).toBeTruthy();
    expect(document.getElementById(hint!)?.textContent).toBe(t.requestListHint);
  });
});

describe('githubApi.requestRepositoryList', () => {
  it('POSTs to the sync route of the installation and reads the answer', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          installation: { id: 'c 1', repositoriesSyncPending: true },
          requested: true,
        }),
        { status: 202, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetch);
    const result = await githubApi.requestRepositoryList('c 1');
    expect(result).toMatchObject({ ok: true, data: { requested: true } });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('/api/github/installations/c%201/sync');
    expect(init.method).toBe('POST');
  });

  it.each([
    [{ requested: true }],
    [{ installation: { id: 'c-1' } }],
    [{ installation: { id: 'c-1' }, requested: 'yes' }],
  ])('does not take %j as an answer', async body => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 202,
          headers: { 'content-type': 'application/json' },
        })
      )
    );
    expect((await githubApi.requestRepositoryList('c-1')).ok).toBe(false);
  });
});
