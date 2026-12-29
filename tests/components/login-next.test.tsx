/** After a successful sign-in the form goes to `?next=` when it is a dashboard path, and to the dashboard otherwise. */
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
import { afterSignInPath, safeNextPath } from '@/app/login/next';

const push = vi.fn();
let query = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(query),
}));

afterEach(() => {
  cleanup();
  push.mockReset();
  vi.unstubAllGlobals();
});

async function signIn(search: string) {
  query = search;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
  rtlRender(<LoginForm />, { wrapper: i18nWrapper() });
  fireEvent.change(screen.getByLabelText(/メールアドレス/), {
    target: { value: 'a@example.com' },
  });
  fireEvent.change(document.getElementById('password')!, {
    target: { value: 'correct horse battery' },
  });
  fireEvent.submit(document.querySelector('form')!);
  await waitFor(() => expect(push).toHaveBeenCalled());
  return push.mock.calls[0]![0];
}

describe('LoginForm next', () => {
  it('goes to the page the user was headed to', async () => {
    expect(await signIn('next=%2Fdashboard%2Fsettings%2Fgithub')).toBe(
      '/dashboard/settings/github'
    );
  });
  it('goes to the dashboard without next', async () => {
    expect(await signIn('')).toBe('/dashboard');
  });
  it.each(['https://evil.example', '//evil.example', '/login'])(
    'does not follow %s',
    async next => {
      expect(await signIn(`next=${encodeURIComponent(next)}`)).toBe(
        '/dashboard'
      );
    }
  );
});

describe('safeNextPath', () => {
  it.each([
    ['/dashboard/settings/github', '/dashboard/settings/github'],
    ['/dashboard', '/dashboard'],
    ['/dashboard/inbox?team=t-1', '/dashboard/inbox?team=t-1'],
    [
      '/dashboard/inbox?team=x&incident=y',
      '/dashboard/inbox?team=x&incident=y',
    ],
    // a nested next stays inside the dashboard path it is the query of; it is not followed
    ['/dashboard?next=//evil.example', '/dashboard?next=//evil.example'],
    [
      '/dashboard/settings/github?github_install=session-expired',
      '/dashboard/settings/github?github_install=session-expired',
    ],
  ])('keeps %s (the query too)', (input, expected) => {
    expect(safeNextPath(input)).toBe(expected);
  });

  it.each([
    'https://evil.example/dashboard',
    '//evil.example/dashboard',
    '/\\evil.example',
    '/\\/evil.example',
    '///evil.example',
    'javascript:alert(1)',
    '/dashboard/../login',
    '/dashboard/%2e%2e//evil.example',
    '/dashboard/..//evil.example',
    '/dashboard/.%2e/login',
    '/dashboard/%2e%2e/login',
    '/dashboardx',
    '/login',
    '/api/auth/logout',
    '/dashboard\n/x',
    '/dashboard\t/x',
    '/dashboard /x',
    '/dashboard%2F..%2F..%2Fevil',
    'dashboard',
    '',
    'x'.repeat(600),
    undefined,
    null,
    ['/dashboard'],
  ])('falls back to the dashboard for %j', input => {
    expect(safeNextPath(input)).toBe('/dashboard');
  });
});

describe('afterSignInPath (a visitor who is already signed in)', () => {
  it('follows a dashboard path', () => {
    expect(afterSignInPath({ next: '/dashboard/settings/github' })).toBe(
      '/dashboard/settings/github'
    );
  });
  it.each([
    [{ next: '//evil.example' }],
    [{ next: 'https://evil.example' }],
    [{ next: ['/dashboard/a', '/dashboard/b'] }],
    [{}],
  ])('goes to the dashboard for %j', params => {
    expect(afterSignInPath(params)).toBe('/dashboard');
  });
});
