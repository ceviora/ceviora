/**
 * SEC-1b (re-audit of the dashboard fix): routes that authenticate through getServerSession, verifyAuth,
 * requireAuth or verifyAuthWithBearer did not check the origin of cookie-authenticated state changes. The check now
 * runs once in proxy.ts for every /api request, so it covers all of them (and future routes).
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/app/api/_lib/auth', () => ({
  verifyAccessToken: vi.fn(() => null),
}));

const { proxy } = await import('@/proxy');

const COOKIE = { cookie: 'access_token=session-cookie-value' };
const call = (path: string, method: string, headers: Record<string, string>) =>
  proxy(
    new NextRequest(`http://localhost:33000${path}`, {
      method,
      headers: { host: 'localhost:33000', ...headers },
    })
  );

// One route per auth helper that does not go through request-auth.ts
const ROUTES = [
  ['getServerSession', '/api/commands/preview'],
  ['verifyAuth', '/api/reports/runs'],
  ['verifyAuthWithBearer', '/api/targets'],
  ['requireAuth', '/api/reports'],
] as const;

describe('proxy CSRF check for /api', () => {
  describe.each(ROUTES)('%s route (%s)', (_helper, path) => {
    it.each([
      ['Sec-Fetch-Site: same-site', { 'sec-fetch-site': 'same-site' }],
      ['Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
      ['Origin of another port', { origin: 'http://localhost:9999' }],
      ['no Sec-Fetch-Site and no Origin', {}],
    ])('rejects a cookie POST with %s (403)', async (_label, extra) => {
      const res = await call(path, 'POST', {
        ...COOKIE,
        'content-type': 'text/plain',
        ...extra,
      });
      expect(res.status).toBe(403);
    });

    it('lets a same-origin cookie POST through to the route', async () => {
      const res = await call(path, 'POST', {
        ...COOKIE,
        'sec-fetch-site': 'same-origin',
      });
      expect(res.status).not.toBe(403);
      expect(res.headers.get('x-middleware-next')).toBe('1');
    });

    it('lets a Bearer POST without the session cookie through regardless of origin', async () => {
      const res = await call(path, 'POST', {
        authorization: 'Bearer token',
        'sec-fetch-site': 'cross-site',
      });
      expect(res.headers.get('x-middleware-next')).toBe('1');
    });

    it('rejects a cross-site POST carrying the session cookie even with a (fake) Bearer header (SEC-1d)', async () => {
      const res = await call(path, 'POST', {
        ...COOKIE,
        authorization: 'Bearer x',
        'sec-fetch-site': 'same-site',
      });
      expect(res.status).toBe(403);
    });
  });

  it('rejects a cross-site POST carrying only the __Host- session cookie (403)', async () => {
    const res = await call('/api/alerts', 'POST', {
      cookie: '__Host-access_token=session-cookie-value',
      'sec-fetch-site': 'cross-site',
    });
    expect(res.status).toBe(403);
  });

  it('opens /dashboard with the __Host- cookie, redirects without any cookie', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const { verifyAccessToken } = await import('@/app/api/_lib/auth');
      vi.mocked(verifyAccessToken).mockReturnValueOnce({} as never);
      const ok = await call('/dashboard', 'GET', {
        cookie: '__Host-access_token=t',
      });
      expect(ok.headers.get('location')).toBeNull();
      const out = await call('/dashboard', 'GET', {});
      expect(out.headers.get('location')).toContain('/login');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['DELETE', 'PUT', 'PATCH'])(
    'rejects a cross-site cookie %s',
    async method => {
      const res = await call('/api/alerts', method, {
        ...COOKIE,
        'sec-fetch-site': 'cross-site',
      });
      expect(res.status).toBe(403);
    }
  );

  it('lets a cross-site cookie GET through (reads do not change state)', async () => {
    const res = await call('/api/alerts', 'GET', {
      ...COOKIE,
      'sec-fetch-site': 'cross-site',
    });
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('lets a POST without the session cookie through (e.g. a Bearer client)', async () => {
    const res = await call('/api/ci/check', 'POST', {
      'sec-fetch-site': 'cross-site',
    });
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });
});

// Login CSRF: no session cookie exists yet, so the cookie check above does not apply; the login route needs its own
// origin check, or another site can sign the victim's browser in to the attacker's account.
describe('proxy login CSRF check', () => {
  const login = (headers: Record<string, string>, method = 'POST') =>
    call('/api/auth/login', method, headers);

  it.each([
    [
      'cross-origin Origin',
      { origin: 'https://evil.example', 'content-type': 'application/json' },
    ],
    [
      'Origin of another port',
      { origin: 'http://localhost:9999', 'content-type': 'application/json' },
    ],
    [
      'Sec-Fetch-Site: cross-site, no Origin',
      { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    ],
    [
      'Sec-Fetch-Site: same-site (sibling subdomain)',
      { 'sec-fetch-site': 'same-site' },
    ],
    [
      'a text/plain form post',
      { 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' },
    ],
    [
      'a urlencoded form post',
      {
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
    ],
    [
      'neither Origin nor Sec-Fetch-Site',
      { 'content-type': 'application/json' },
    ],
    ['Origin: null (a sandboxed frame)', { origin: 'null' }],
    ['Sec-Fetch-Site: none', { 'sec-fetch-site': 'none' }],
  ])('rejects %s (403 CROSS_ORIGIN_REQUEST)', async (_label, headers) => {
    const res = await login(headers);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'CROSS_ORIGIN_REQUEST' });
  });

  it.each([
    [
      'Sec-Fetch-Site: same-origin',
      { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    ],
    [
      'an Origin equal to this server',
      { origin: 'http://localhost:33000', 'content-type': 'application/json' },
    ],
  ])('lets %s through to the route', async (_label, headers) => {
    const res = await login(headers);
    expect(res.status).not.toBe(403);
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('only guards POST (a GET to the login route is not a login)', async () => {
    const res = await login({ 'sec-fetch-site': 'cross-site' }, 'GET');
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });
});

describe('proxy login CSRF check: evasions and the canonical origin', () => {
  it.each([
    '/api/auth/%6cogin',
    '/api/auth/%6Cogin',
    '/api/auth/login/',
    '/api/%61uth/login',
  ])(
    'a percent-encoded or slashed path (%s) is still the login route',
    async path => {
      const res = await call(path, 'POST', { 'sec-fetch-site': 'cross-site' });
      expect(res.status).toBe(403);
    }
  );

  it('does not throw on a malformed escape', async () => {
    const res = await call('/api/auth/login%zz', 'POST', {
      'sec-fetch-site': 'cross-site',
    });
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  describe('with the canonical URL configured (https)', () => {
    const saved = process.env['APP_URL'];
    const savedPublic = process.env['NEXT_PUBLIC_APP_URL'];
    beforeEach(() => {
      delete process.env['NEXT_PUBLIC_APP_URL'];
      process.env['APP_URL'] = 'https://localhost:33000';
    });
    afterEach(() => {
      if (saved === undefined) delete process.env['APP_URL'];
      else process.env['APP_URL'] = saved;
      if (savedPublic !== undefined)
        process.env['NEXT_PUBLIC_APP_URL'] = savedPublic;
    });

    it('rejects the http:// Origin of the same host without Sec-Fetch-Site (scheme downgrade)', async () => {
      const res = await call('/api/auth/login', 'POST', {
        origin: 'http://localhost:33000',
      });
      expect(res.status).toBe(403);
    });

    it('also applies to the cookie CSRF check', async () => {
      const res = await call('/api/alerts', 'POST', {
        ...COOKIE,
        origin: 'http://localhost:33000',
      });
      expect(res.status).toBe(403);
    });

    it('accepts the https:// Origin of the canonical URL', async () => {
      const res = await call('/api/auth/login', 'POST', {
        origin: 'https://localhost:33000',
      });
      expect(res.headers.get('x-middleware-next')).toBe('1');
    });
  });

  it('logs a refusal with the host of Origin and no cookie or body', async () => {
    const { authLogger } = await import('@/app/lib/monitoring/logger');
    const warn = vi.spyOn(authLogger, 'warn').mockImplementation(() => {});
    await call('/api/auth/login', 'POST', {
      origin: 'https://evil.example/path?x=1',
      cookie: 'access_token=secret-value',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const [, ctx] = warn.mock.calls[0]!;
    expect(ctx).toMatchObject({
      path: '/api/auth/login',
      method: 'POST',
      originHost: 'evil.example',
      host: 'localhost:33000',
    });
    expect(JSON.stringify(ctx)).not.toContain('secret-value');
    warn.mockRestore();
  });
});
