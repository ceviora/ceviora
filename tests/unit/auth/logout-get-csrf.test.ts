/** A GET to /api/auth/logout signs out only for the browser's own navigation: a link or <img> on another site cannot. */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const clearAuthCookies = vi.fn(async () => {});
vi.mock('@/app/api/_lib/auth', () => ({ clearAuthCookies }));

const { GET } = await import('@/app/api/auth/logout/route');

beforeEach(() => clearAuthCookies.mockClear());

const get = (headers: Record<string, string>) =>
  GET(new NextRequest('http://localhost:33000/api/auth/logout', { headers }));

describe('GET /api/auth/logout', () => {
  it.each([['same-origin'], ['none']])(
    'clears the cookies for Sec-Fetch-Site: %s',
    async site => {
      const res = await get({ 'sec-fetch-site': site });
      expect(clearAuthCookies).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('/login');
    }
  );

  it.each([['cross-site'], ['same-site'], [null]])(
    'redirects to /login without clearing the cookies for Sec-Fetch-Site: %s',
    async site => {
      const res = await get(site ? { 'sec-fetch-site': site } : {});
      expect(clearAuthCookies).not.toHaveBeenCalled();
      expect(res.status).toBe(307);
      expect(res.headers.get('location')).toBe('/login');
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  );
});
