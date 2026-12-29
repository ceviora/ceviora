/** Switching account: sign out, then a full load of the login page with the way back (with or without a token). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
import { SwitchAccountButton } from '@/app/teams/accept-invitation/SwitchAccountButton';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const t = getMessages('en').invitation;
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(fetchImpl: () => Promise<unknown>) {
  vi.stubGlobal('fetch', vi.fn(fetchImpl));
  const assign = vi.fn();
  vi.stubGlobal('location', {
    ...window.location,
    assign,
    origin: 'http://app.test',
  });
  return assign;
}
const click = () =>
  fireEvent.click(screen.getByRole('button', { name: t.switchAccount }));
const view = (token: string) =>
  render(<SwitchAccountButton token={token} />, { wrapper: i18nWrapper('en') });

describe('SwitchAccountButton', () => {
  it('goes to the login with the invitation link as the way back', async () => {
    const assign = setup(async () => ({ ok: true }));
    view('abc');
    click();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign.mock.calls[0]![0]).toBe(
      `http://app.test/login?next=${encodeURIComponent('/teams/accept-invitation?token=abc')}`
    );
  });

  it('without a token the way back is the page itself, and a failed logout request does not stop it', async () => {
    const assign = setup(() => Promise.reject(new Error('offline')));
    view('');
    click();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign.mock.calls[0]![0]).toBe(
      'http://app.test/login?next=%2Fteams%2Faccept-invitation'
    );
  });
});

describe('SwitchAccountButton: logout before the login page', () => {
  it('sends the logout POST and waits for it before going to the login', async () => {
    let settle: (value: { ok: boolean }) => void = () => {};
    const assign = setup(
      () =>
        new Promise<{ ok: boolean }>(resolve => {
          settle = resolve;
        })
    );
    view('abc');
    click();

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/logout',
      expect.objectContaining({ method: 'POST' })
    );
    await Promise.resolve();
    expect(assign).not.toHaveBeenCalled();

    settle({ ok: true });
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
  });
});
