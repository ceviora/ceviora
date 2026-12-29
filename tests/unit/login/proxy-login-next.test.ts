/**
 * The dashboard gate in proxy.ts sends a visitor without a session to `/login?next=<path + query>`, so a deep link such
 * as `/dashboard/inbox?team=x&incident=y` survives the sign-in. `safeNextPath` (the login page) is the one that decides
 * whether the value may be followed.
 */
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { safeNextPath } from '@/app/login/next';

vi.mock('@/app/api/_lib/auth', () => ({
  verifyAccessToken: vi.fn(() => null),
}));

const { proxy } = await import('@/proxy');

const redirectTarget = (pathAndQuery: string) => {
  const res = proxy(
    new NextRequest(`http://localhost:33000${pathAndQuery}`, {
      headers: { host: 'localhost:33000' },
    })
  );
  expect(res.status).toBe(307);
  return new URL(res.headers.get('location')!);
};

describe('proxy dashboard gate: next keeps the query', () => {
  it('keeps the query of a deep link', () => {
    const url = redirectTarget('/dashboard/inbox?team=x&incident=y');
    expect(url.pathname).toBe('/login');
    expect(url.searchParams.get('next')).toBe(
      '/dashboard/inbox?team=x&incident=y'
    );
    expect(safeNextPath(url.searchParams.get('next'))).toBe(
      '/dashboard/inbox?team=x&incident=y'
    );
  });

  it('keeps a bare path as it was', () => {
    const url = redirectTarget('/dashboard/settings');
    expect(url.searchParams.get('next')).toBe('/dashboard/settings');
  });

  it('does not carry the dashboard URL query to /login itself (only inside next)', () => {
    const url = redirectTarget('/dashboard/inbox?team=x');
    expect([...url.searchParams.keys()]).toEqual(['next']);
  });

  it('a nested next stays a dashboard path (no open redirect)', () => {
    const url = redirectTarget('/dashboard?next=//evil.example');
    expect([...url.searchParams.keys()]).toEqual(['next']);
    const next = safeNextPath(url.searchParams.get('next'));
    expect(next).toBe('/dashboard?next=//evil.example');
    expect(new URL(next, 'http://localhost:33000').origin).toBe(
      'http://localhost:33000'
    );
  });

  it('a query that tries to break out of next is encoded, not interpreted', () => {
    const url = redirectTarget(
      '/dashboard?a=1%26next%3Dhttps%3A%2F%2Fevil.example'
    );
    expect([...url.searchParams.keys()]).toEqual(['next']);
    expect(url.searchParams.get('next')).toBe(
      '/dashboard?a=1%26next%3Dhttps%3A%2F%2Fevil.example'
    );
  });
});
