/**
 * The sign-in form keeps the keyboard focus while it waits and puts it back after a failure (WCAG 2.4.3). A disabled
 * control drops the focus to the page, and the person has to tab in from the top again: the controls stay focusable
 * (readOnly fields, an aria-disabled button) and a second submit while one is out is ignored.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import LoginForm from '@/app/login/components/login-form';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const email = () => document.getElementById('email') as HTMLInputElement;
const password = () => document.getElementById('password') as HTMLInputElement;
const button = () =>
  document.querySelector('button[type="submit"]') as HTMLButtonElement;

function setup(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetchMock);
  rtlRender(<LoginForm />, { wrapper: i18nWrapper('en') });
  fireEvent.change(email(), { target: { value: 'a@example.com' } });
  fireEvent.change(password(), { target: { value: 'secret value' } });
}
const answer = (status: number) =>
  new Response('{}', {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('login form focus', () => {
  it.each([401, 400])(
    'puts the focus on the email field after a %i (the credentials were refused)',
    async status => {
      setup(vi.fn().mockResolvedValue(answer(status)));
      password().focus();
      fireEvent.submit(document.querySelector('form')!);
      await waitFor(() => expect(document.activeElement).toBe(email()));
    }
  );

  it.each([423, 429, 500])(
    'puts the focus on the submit button after a %i',
    async status => {
      setup(vi.fn().mockResolvedValue(answer(status)));
      password().focus();
      fireEvent.submit(document.querySelector('form')!);
      await screen.findByRole('alert');
      await waitFor(() => expect(document.activeElement).toBe(button()));
    }
  );

  it('puts the focus on the submit button after a network failure', async () => {
    setup(vi.fn().mockRejectedValue(new TypeError('network')));
    fireEvent.submit(document.querySelector('form')!);
    await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(button()));
  });

  it('while it waits: aria-disabled, not disabled, and the focused field keeps the focus', async () => {
    let finish!: (r: Response) => void;
    setup(vi.fn().mockReturnValue(new Promise<Response>(r => (finish = r))));
    password().focus();
    fireEvent.submit(document.querySelector('form')!);
    await waitFor(() =>
      expect(button()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(button()).not.toBeDisabled();
    expect(email()).not.toBeDisabled();
    expect(password()).not.toBeDisabled();
    expect(password()).toHaveAttribute('readonly');
    expect(document.activeElement).toBe(password());
    finish(answer(401));
    await waitFor(() =>
      expect(email()).toHaveAttribute('aria-invalid', 'true')
    );
    await waitFor(() => expect(button()).not.toHaveAttribute('aria-disabled'));
    expect(password()).not.toHaveAttribute('readonly');
  });

  it('ignores a second submit while one is out', async () => {
    let finish!: (r: Response) => void;
    const fetchMock = vi
      .fn()
      .mockReturnValue(new Promise<Response>(r => (finish = r)));
    setup(fetchMock);
    const form = document.querySelector('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.click(button());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(answer(401));
    await waitFor(() =>
      expect(email()).toHaveAttribute('aria-invalid', 'true')
    );
  });
});
