/** The page's session renewer: renews (and asks the page again), or says it could not, and does nothing after it is gone. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }),
}));
const sessionFetch = vi.fn();
vi.mock('@/app/lib/http/session-fetch', () => ({
  sessionFetch: (...args: unknown[]) => sessionFetch(...args),
}));

const { SessionRenewer } =
  await import('@/app/teams/accept-invitation/SessionRenewer');
const t = getMessages('en').invitation;
const view = () => render(<SessionRenewer />, { wrapper: i18nWrapper('en') });

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SessionRenewer', () => {
  it('asks the page again once the session is valid', async () => {
    sessionFetch.mockResolvedValue({ ok: true, status: 200 });
    view();
    expect(screen.getByRole('status')).toHaveTextContent(t.renewing);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(sessionFetch).toHaveBeenCalledWith('/api/auth/me', {
      credentials: 'same-origin',
    });
  });

  it.each([
    ['a refusal', () => Promise.resolve({ ok: false, status: 503 })],
    ['a network failure', () => Promise.reject(new Error('offline'))],
  ])(
    'says it could not check, with reload and sign-in, after %s',
    async (_n, answer) => {
      sessionFetch.mockImplementation(answer);
      view();
      expect(await screen.findByRole('alert')).toHaveTextContent(t.renewFailed);
      expect(
        screen.getByRole('button', { name: t.reload })
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: t.signIn })).toHaveAttribute(
        'href',
        expect.stringMatching(/^\/login\?next=/)
      );
      expect(refresh).not.toHaveBeenCalled();
    }
  );

  it('does nothing when it is gone before the answer comes', async () => {
    let answer!: (value: { ok: boolean; status: number }) => void;
    sessionFetch.mockReturnValue(new Promise(resolve => (answer = resolve)));
    const { unmount } = view();
    unmount();
    answer({ ok: true, status: 200 });
    await Promise.resolve();
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows no failure when it is gone before a failure comes', async () => {
    let fail!: (error: Error) => void;
    sessionFetch.mockReturnValue(new Promise((_r, reject) => (fail = reject)));
    const { unmount } = view();
    unmount();
    fail(new Error('late'));
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says it could not finish when it is still here 5 seconds after the page was asked again', async () => {
    vi.useFakeTimers();
    try {
      sessionFetch.mockResolvedValue({ ok: true, status: 200 });
      view();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(4900));
      expect(screen.queryByRole('alert')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(screen.getByRole('alert')).toHaveTextContent(t.renewFailed);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not say it when the page replaced it in time (unmounted)', async () => {
    vi.useFakeTimers();
    try {
      sessionFetch.mockResolvedValue({ ok: true, status: 200 });
      const { unmount } = view();
      await act(() => vi.advanceTimersByTimeAsync(0));
      unmount();
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
