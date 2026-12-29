/**
 * #394 CRO-4: when the next page is slow, the form says so instead of saying the sign-in failed, so the person reloads
 * rather than signing in again (which would mint a second session).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
import LoginForm, { LEAVE_TIMEOUT_MS } from '@/app/login/components/login-form';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  push.mockReset();
});

describe('login form when the next page is slow', () => {
  it.each(['ja', 'en'] as const)(
    'tells the person to reload (%s)',
    async locale => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
        shouldAdvanceTime: true,
      });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(
          async () =>
            new Response('{}', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
        )
      );
      render(<LoginForm />, { wrapper: i18nWrapper(locale) });
      fireEvent.change(document.getElementById('email')!, {
        target: { value: 'a@example.com' },
      });
      fireEvent.change(document.getElementById('password')!, {
        target: { value: 'secret value' },
      });
      fireEvent.submit(document.querySelector('form')!);
      await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
      await act(async () => {
        vi.advanceTimersByTime(LEAVE_TIMEOUT_MS);
      });
      const t = getMessages(locale).auth;
      expect(screen.getByRole('alert').textContent).toContain(t.slowNext);
      expect(screen.getByRole('alert').textContent).not.toContain(t.failed);
    }
  );
});
