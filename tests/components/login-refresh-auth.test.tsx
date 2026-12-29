/** After a successful sign-in the form refreshes the auth state (sidebar user, role-based navigation) before it navigates. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { i18nWrapper } from '../helpers/i18n';
import LoginForm from '@/app/login/components/login-form';
import { AuthContext } from '@/contexts/AuthContext';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

const refreshAuth = vi.fn();

afterEach(() => {
  cleanup();
  push.mockReset();
  refreshAuth.mockReset();
  vi.unstubAllGlobals();
});

function submit(response: { ok: boolean; status: number }) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
  const I18n = i18nWrapper();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <I18n>
      <AuthContext.Provider
        value={
          {
            user: null,
            token: null,
            loading: false,
            login: vi.fn(),
            logout: vi.fn(),
            refreshAuth,
            refreshWsToken: vi.fn(),
          } as never
        }
      >
        {children}
      </AuthContext.Provider>
    </I18n>
  );
  rtlRender(<LoginForm />, { wrapper });
  fireEvent.change(screen.getByLabelText(/メールアドレス/), {
    target: { value: 'a@example.com' },
  });
  fireEvent.change(document.getElementById('password')!, {
    target: { value: 'correct horse battery' },
  });
  fireEvent.submit(document.querySelector('form')!);
}

describe('LoginForm auth refresh', () => {
  it('waits for the refresh to finish before navigating on success', async () => {
    let finishRefresh!: () => void;
    refreshAuth.mockReturnValue(
      new Promise<void>(resolve => {
        finishRefresh = resolve;
      })
    );
    submit({ ok: true, status: 200 });
    await waitFor(() => expect(refreshAuth).toHaveBeenCalledTimes(1));
    // the refresh is still pending: the form must not have moved on
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(push).not.toHaveBeenCalled();

    finishRefresh();
    await waitFor(() => expect(push).toHaveBeenCalledWith('/dashboard'));
    expect(refreshAuth).toHaveBeenCalledTimes(1);
  });

  it('does not refresh or navigate when the sign-in fails', async () => {
    submit({ ok: false, status: 401 });
    await waitFor(() =>
      expect(screen.getByText(/パスワードが違います/)).toBeTruthy()
    );
    expect(refreshAuth).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });
});
