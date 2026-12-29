/**
 * The status region of the sign-in form does not keep a message it has said (CRO-8, PDA-W6-1 of PR #499): it is
 * emptied at the next move of the focus anywhere on the page, including outside the form, and after a while even when
 * the focus does not move, so that reading on in browse mode does not meet it a second time after the message box.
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
import { i18nWrapper } from '../helpers/i18n';
import LoginForm from '@/app/login/components/login-form';
import { getMessages } from '@/app/lib/i18n/messages';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const email = () => document.getElementById('email') as HTMLInputElement;
const password = () => document.getElementById('password') as HTMLInputElement;
const button = () =>
  document.querySelector('button[type="submit"]') as HTMLButtonElement;
const form = () => document.querySelector('form')!;
const status = () => screen.getByRole('status');

function setup([mail, pw]: readonly [string, string], fetchMock = vi.fn()) {
  vi.stubGlobal('fetch', fetchMock);
  rtlRender(<LoginForm />, { wrapper: i18nWrapper('en') });
  fireEvent.change(email(), { target: { value: mail } });
  fireEvent.change(password(), { target: { value: pw } });
}

describe('sign-in status region cleanup', () => {
  const t = getMessages('en').auth;

  it('a move of the focus outside the form empties the message said for a focus outside the form', async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    setup(
      ['a@example.com', 'wrong password'],
      vi.fn().mockReturnValue(new Promise(r => (finish = r)))
    );
    const first = document.createElement('a');
    first.href = '#one';
    const second = document.createElement('a');
    second.href = '#two';
    document.body.append(first, second);
    button().focus();
    fireEvent.submit(form());
    first.focus();
    finish({ ok: false, status: 401 });
    await waitFor(() => expect(status().textContent).toBe(t.invalid));
    second.focus();
    await waitFor(() => expect(status().textContent).toBe(''));
    first.remove();
    second.remove();
  });

  it('the message is emptied after a while even when the focus does not move', async () => {
    vi.useFakeTimers();
    setup(['a@example.com', '']);
    password().focus();
    fireEvent.submit(form());
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(status().textContent).toBe(t.passwordRequired);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    // still there a few seconds on: a slow speech rate is not cut off
    expect(status().textContent).toBe(t.passwordRequired);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(status().textContent).toBe('');
    expect(document.activeElement).toBe(password());
  });

  it('a focus that leaves for nowhere empties the message', async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    setup(
      ['a@example.com', 'wrong password'],
      vi.fn().mockReturnValue(new Promise(r => (finish = r)))
    );
    const outside = document.createElement('a');
    outside.href = '#outside';
    document.body.append(outside);
    button().focus();
    fireEvent.submit(form());
    outside.focus();
    finish({ ok: false, status: 401 });
    await waitFor(() => expect(status().textContent).toBe(t.invalid));
    fireEvent.focusOut(outside, { relatedTarget: null });
    await waitFor(() => expect(status().textContent).toBe(''));
    outside.remove();
  });

  it('the same message said again keeps its full time', async () => {
    vi.useFakeTimers();
    setup(['a@example.com', '']);
    password().focus();
    fireEvent.submit(form());
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(status().textContent).toBe(t.passwordRequired);
    await act(async () => {
      vi.advanceTimersByTime(9_000);
    });
    fireEvent.submit(form());
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(status().textContent).toBe(t.passwordRequired);
    await act(async () => {
      vi.advanceTimersByTime(9_800);
    });
    // the first message's timer would have emptied it by now
    expect(status().textContent).toBe(t.passwordRequired);
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(status().textContent).toBe('');
  });
});
