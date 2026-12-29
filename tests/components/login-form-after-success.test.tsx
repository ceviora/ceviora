/**
 * #394 CRO-1: after a successful sign-in the form stays busy until the next page replaces it, so a second submit
 * while the navigation runs does not post the credentials again (it would mint a second session).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import LoginForm from '@/app/login/components/login-form';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockReset();
});

describe('login form after a success', () => {
  it('ignores a second submit while the next page loads', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<LoginForm />, { wrapper: i18nWrapper('en') });
    const email = document.getElementById('email') as HTMLInputElement;
    const password = document.getElementById('password') as HTMLInputElement;
    fireEvent.change(email, { target: { value: 'a@example.com' } });
    fireEvent.change(password, { target: { value: 'secret value' } });
    const form = document.querySelector('form')!;

    fireEvent.submit(form);
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    fireEvent.submit(form);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(form.getAttribute('aria-busy')).toBe('true');
    const button = document.querySelector('button[type="submit"]')!;
    expect(button.getAttribute('aria-disabled')).toBe('true');
  });
});
