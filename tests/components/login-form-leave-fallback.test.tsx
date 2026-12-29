/**
 * #394 CRO-2 / CRO-3: after a successful sign-in the form waits for the next page, but it never stays stuck: a push that
 * throws gives the form back at once, and a page that never comes gives it back after LEAVE_TIMEOUT_MS with a message.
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

const ok = () =>
  new Response('{}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function setup() {
  const fetchMock = vi.fn().mockImplementation(async () => ok());
  vi.stubGlobal('fetch', fetchMock);
  render(<LoginForm />, { wrapper: i18nWrapper('en') });
  fireEvent.change(document.getElementById('email')!, {
    target: { value: 'a@example.com' },
  });
  fireEvent.change(document.getElementById('password')!, {
    target: { value: 'secret value' },
  });
  return { fetchMock, form: document.querySelector('form')! };
}

describe('login form when the next page does not come', () => {
  it('gives the form back at once when the push throws', async () => {
    push.mockImplementation(() => {
      throw new Error('navigation failed');
    });
    const { fetchMock, form } = setup();
    fireEvent.submit(form);
    await screen.findByRole('alert');
    await waitFor(() => expect(form.getAttribute('aria-busy')).toBe('false'));
    fireEvent.submit(form);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('gives the form back with a message after the wait', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
      shouldAdvanceTime: true,
    });
    const { fetchMock, form } = setup();
    fireEvent.submit(form);
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(form.getAttribute('aria-busy')).toBe('true'));

    await act(async () => {
      // shouldAdvanceTime also moves the clock by the real time the test took, so stop well short of the wait
      vi.advanceTimersByTime(LEAVE_TIMEOUT_MS - 1_000);
    });
    expect(form.getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(form.getAttribute('aria-busy')).toBe('false');
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.submit(form);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('clears the wait when the form goes away', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
      shouldAdvanceTime: true,
    });
    const { form } = setup();
    fireEvent.submit(form);
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });
});
