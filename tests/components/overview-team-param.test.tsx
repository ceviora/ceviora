/** A link to the overview carries the team (`?team=`): a member of two teams must not land on the other one. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import DashboardPage from '@/app/dashboard/page';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const asked: string[] = [];
beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      return url.startsWith('/api/teams?') || url === '/api/teams'
        ? Response.json({
            teams: ['t1', 't2'].map(id => ({
              id,
              name: id,
              userRole: 'OWNER',
              isActive: true,
            })),
          })
        : Response.json({}, { status: 500 });
    })
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ['t2', 't2'],
  ['t1', 't1'],
  // not a team of the user, or not one value: the first team
  ['other', 't1'],
  [['t2', 't2'], 't1'],
  [undefined, 't1'],
])('?team=%s reads the findings of %s', async (team, read) => {
  render(await DashboardPage({ searchParams: Promise.resolve({ team }) }), {
    wrapper: i18nWrapper('ja'),
  });

  await waitFor(() =>
    expect(asked.some(u => u.includes(`/teams/${read}/`))).toBe(true)
  );
  const others = ['t1', 't2'].filter(t => t !== read);
  expect(asked.some(u => others.some(t => u.includes(`/teams/${t}/`)))).toBe(
    false
  );
});
