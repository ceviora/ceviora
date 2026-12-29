/**
 * The accept and decline routes change state with the session cookie, so proxy.ts refuses them unless they come from
 * this origin (same-origin.ts): a cross-site or origin-less cookie POST is a 403 before the handler runs.
 */
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/app/api/_lib/auth', () => ({
  verifyAccessToken: vi.fn(() => null),
}));

const { proxy } = await import('@/proxy');

const COOKIE = { cookie: 'access_token=session-cookie-value' };
const post = (path: string, headers: Record<string, string>) =>
  proxy(
    new NextRequest(`http://localhost:33000${path}`, {
      method: 'POST',
      headers: { host: 'localhost:33000', ...headers },
    })
  );

describe.each([
  '/api/teams/invitations/accept',
  '/api/teams/invitations/decline',
])('proxy CSRF check for %s', path => {
  it.each([
    ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['Sec-Fetch-Site: same-site', { 'sec-fetch-site': 'same-site' }],
    ['Origin of another site', { origin: 'https://evil.example' }],
    ['neither Origin nor Sec-Fetch-Site', {}],
  ])('refuses a cookie POST with %s (403)', async (_label, extra) => {
    const res = post(path, { ...COOKIE, ...extra });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CROSS_ORIGIN_REQUEST' });
  });

  it('lets a same-origin cookie POST through to the route', () => {
    const res = post(path, { ...COOKIE, 'sec-fetch-site': 'same-origin' });
    expect(res.status).not.toBe(403);
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });
});
