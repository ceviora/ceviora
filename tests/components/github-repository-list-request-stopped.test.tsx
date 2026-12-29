/**
 * The "fetch the repository list again" button when the server says the sync is stopped (409 SYNC_STOPPED): the
 * screen says so in words and does not show the wait for a list, nor the hint that one arrives in about a minute.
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
  POLL_MS,
} from '@/app/dashboard/settings/github/GithubContent';
import type { GithubApi } from '@/app/dashboard/settings/github/api';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** An API whose request button answers 409 SYNC_STOPPED; each call makes fresh mocks. */
function stoppedApi(
  listConnections: GithubApi['listConnections'] = vi
    .fn()
    .mockResolvedValue(ok([connection()]))
): GithubApi {
  return {
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't-1', name: 'Platform', role: 'OWNER' }])),
    listConnections,
    startInstall: vi.fn(),
    setEnabled: vi.fn(),
    setWorkflowScan: vi.fn(),
    requestRepositoryList: vi
      .fn()
      .mockResolvedValue({ ok: false, status: 409, code: 'SYNC_STOPPED' }),
  };
}

describe('a stopped sync on the request button', () => {
  it.each(['ja', 'en'] as const)(
    'says it is stopped (%s) and shows no wait',
    async lang => {
      const t = github[lang];
      const api = stoppedApi();
      rtlRender(<GithubContent api={api} />, {
        wrapper: i18nWrapper(lang),
      });
      const button = await screen.findByRole('button', {
        name: t.requestList,
      });
      fireEvent.click(button);
      expect(await screen.findByText(t.requestListStopped)).toBeTruthy();
      await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2));
      expect(screen.queryByTestId('repos-syncing')).toBeNull();
      expect(screen.queryByText(t.requestListFailed)).toBeNull();
      // the hint that a list arrives in about a minute contradicts "stopped": it is not shown with it
      expect(screen.queryByText(t.requestListHint)).toBeNull();
      expect(button.getAttribute('aria-describedby')).toBeNull();
    }
  );

  it('does not poll for a list after it was told the sync is stopped, even if the server shows a pending mark', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // suspended: only a request made here (not the server's own state) would make the screen follow it
    const pendingConnection = connection({
      state: 'suspended',
      repositoriesSyncPending: true,
      repositoriesSyncRequestedAt: new Date().toISOString(),
    });
    const listConnections = vi
      .fn()
      .mockResolvedValueOnce(ok([connection({ state: 'suspended' })]))
      .mockResolvedValue(ok([pendingConnection]));
    const api = stoppedApi(listConnections);
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    fireEvent.click(
      await screen.findByRole('button', { name: github.ja.requestList })
    );
    expect(await screen.findByText(github.ja.requestListStopped)).toBeTruthy();
    await waitFor(() => expect(listConnections).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('repos-syncing')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    });
    expect(listConnections).toHaveBeenCalledTimes(2);
  });
});
