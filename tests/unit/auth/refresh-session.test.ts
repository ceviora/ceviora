// @vitest-environment node
/**
 * Session refresh (ADR-0027), the parts that need no database: the token's claims and lifetime, the CSRF rules of the
 * refresh path (proxy and route), and what proxy.ts / the login page let through on a refresh cookie. The route's
 * behaviour against a real Session table is tests/integration/auth/refresh.db.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { signLegacyRefreshToken } from '../../helpers/legacy-refresh-jwt';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';

// the HS256 key tests/setup.ts configures
const SECRET = process.env['JWT_SECRET']!;

const prismaTouched = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/prisma', () => ({
  prisma: new Proxy(
    {},
    {
      get: () => {
        prismaTouched();
        throw new Error('the database must not be reached');
      },
    }
  ),
}));
const limiter = vi.hoisted(() => vi.fn(async () => null));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: limiter,
}));
const incoming = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      incoming.has(name) ? { value: incoming.get(name)! } : undefined,
    set: vi.fn(),
  }),
}));

const auth = await import('@/app/api/_lib/auth');
const { proxy } = await import('@/proxy');
const { refreshTtlMs } = await import('@/app/api/_lib/auth/session-store');
const { hasSessionCookie } = await import('@/app/api/_lib/auth/session-cookie');
const { hasRefreshableSession } = await import('@/app/login/session');
const {
  SESSION_MINTING_PATHS,
  isCrossOriginCookieWrite,
  isCrossOriginSessionMint,
} = await import('@/app/api/_lib/auth/same-origin');
const route = await import('@/app/api/auth/refresh/route');

const handle = (expiresAt: Date) => ({ id: 'sid-1', jti: 'jti-1', expiresAt });
const PAYLOAD = { sub: 'u1', email: 'a@b.test', role: 'USER' };

describe('refreshTtlMs', () => {
  it.each([
    [undefined, 30 * 86_400_000],
    ['30d', 30 * 86_400_000],
    ['12h', 12 * 3_600_000],
    ['90m', 90 * 60_000],
    ['900s', 900_000],
    ['2w', 14 * 86_400_000],
    ['3600', 3_600_000], // a bare number is seconds, as in jsonwebtoken
  ])('%s', (value, ms) => {
    expect(
      refreshTtlMs(
        value === undefined ? {} : { REFRESH_TOKEN_EXPIRES_IN: value }
      )
    ).toBe(ms);
  });
  it.each(['', 'abc', '-1d', '1.5d', '0s', '1y', '30 days'])(
    'refuses %j',
    value => {
      // '' is "unset" (the default), the rest are not durations
      if (value === '')
        return expect(refreshTtlMs({ REFRESH_TOKEN_EXPIRES_IN: value })).toBe(
          30 * 86_400_000
        );
      expect(() => refreshTtlMs({ REFRESH_TOKEN_EXPIRES_IN: value })).toThrow(
        /REFRESH_TOKEN_EXPIRES_IN must be a whole duration/
      );
    }
  );
});

describe('the refresh token of a session', () => {
  it('carries only sub, sid, jti, type, aud, iss, iat, exp', () => {
    const token = auth.signRefreshToken(
      PAYLOAD,
      handle(new Date(Date.now() + 86_400_000))
    );
    expect(Object.keys(jwt.decode(token) as object).sort()).toEqual([
      'aud',
      'exp',
      'iat',
      'iss',
      'jti',
      'sid',
      'sub',
      'type',
    ]);
    expect(auth.verifyRefreshSession(token)).toMatchObject({
      sub: 'u1',
      sid: 'sid-1',
      jti: 'jti-1',
    });
  });

  it.each([0, 1, 499, 500, 999, 1000, 1500, 86_399_999])(
    'exp never passes the session expiry (clock at +%i ms into the second)',
    offset => {
      const now = new Date(1_800_000_000_000 + offset);
      for (const remainingMs of [
        1000,
        1001,
        1999,
        2000,
        60_000,
        30 * 86_400_000 + 123,
      ]) {
        const expiresAt = new Date(now.getTime() + remainingMs);
        const payload = jwt.decode(
          auth.signRefreshToken(PAYLOAD, handle(expiresAt), now)
        ) as { exp: number; iat: number };
        expect(
          payload.exp * 1000,
          `${offset}/${remainingMs}`
        ).toBeLessThanOrEqual(expiresAt.getTime());
        expect(payload.iat).toBe(Math.floor(now.getTime() / 1000));
      }
    }
  );

  it('refuses to sign for a session that has less than a second left', () => {
    const now = new Date(1_800_000_000_000);
    expect(() =>
      auth.signRefreshToken(PAYLOAD, handle(new Date(now.getTime() + 999)), now)
    ).toThrow();
    expect(() =>
      auth.signRefreshToken(
        PAYLOAD,
        handle(new Date(now.getTime() + 1000)),
        now
      )
    ).not.toThrow();
    expect(() =>
      auth.signRefreshToken(PAYLOAD, handle(new Date(now.getTime() - 1)), now)
    ).toThrow();
  });

  it('the older shape (no sid / jti) is not a session refresh token', () => {
    const legacy = signLegacyRefreshToken(PAYLOAD);
    expect(auth.verifyRefreshSession(legacy)).toBeNull();
  });

  it('issueAuthTokens fixes iat of both tokens at the given time (the access token too)', () => {
    const now = new Date(Date.now() - 120_000);
    const tokens = auth.issueAuthTokens(
      PAYLOAD,
      handle(new Date(Date.now() + 86_400_000)),
      now
    );
    const iat = Math.floor(now.getTime() / 1000);
    expect((jwt.decode(tokens.access) as { iat: number }).iat).toBe(iat);
    expect((jwt.decode(tokens.refresh) as { iat: number }).iat).toBe(iat);
    expect((jwt.decode(tokens.access) as { exp: number }).exp).toBeGreaterThan(
      iat
    );
  });

  it('an access token is not a session refresh token', () => {
    expect(auth.verifyRefreshSession(auth.signAccessToken(PAYLOAD))).toBeNull();
  });
});

const req = (
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: string
) =>
  new NextRequest(`http://localhost:33000${path}`, {
    method,
    headers: { host: 'localhost:33000', ...headers },
    body,
  });

describe('CSRF rules of the refresh path', () => {
  const REFRESH_ONLY = { cookie: 'refresh_token=x' };
  const HOST_REFRESH_ONLY = { cookie: '__Host-refresh_token=x' };

  it('hasSessionCookie sees either cookie under either name', () => {
    for (const cookie of [
      'access_token=x',
      '__Host-access_token=x',
      'refresh_token=x',
      '__Host-refresh_token=x',
    ]) {
      expect(
        hasSessionCookie(req('/api/x', 'POST', { cookie }).cookies),
        cookie
      ).toBe(true);
    }
    expect(
      hasSessionCookie(req('/api/x', 'POST', { cookie: 'other=x' }).cookies)
    ).toBe(false);
    expect(
      hasSessionCookie(
        req('/api/x', 'POST', { cookie: 'refresh_token=; other=1' }).cookies
      )
    ).toBe(false);
  });

  it('a cross-origin write that carries only the refresh cookie is refused (logout, anything)', () => {
    expect(
      isCrossOriginCookieWrite(
        req('/api/auth/logout', 'POST', {
          ...REFRESH_ONLY,
          'sec-fetch-site': 'cross-site',
        })
      )
    ).toBe(true);
    expect(
      isCrossOriginCookieWrite(
        req('/api/auth/logout', 'POST', {
          ...HOST_REFRESH_ONLY,
          'sec-fetch-site': 'same-site',
        })
      )
    ).toBe(true);
    expect(
      isCrossOriginCookieWrite(
        req('/api/auth/logout', 'POST', {
          ...REFRESH_ONLY,
          'sec-fetch-site': 'same-origin',
        })
      )
    ).toBe(false);
    expect(
      isCrossOriginCookieWrite(
        req('/api/auth/logout', 'GET', {
          ...REFRESH_ONLY,
          'sec-fetch-site': 'cross-site',
        })
      )
    ).toBe(false);
  });

  it('the refresh path is a session-minting path', () => {
    expect(SESSION_MINTING_PATHS).toContain('/api/auth/refresh');
  });

  it.each([
    ['/api/auth/refresh'],
    ['/api/auth/refresh/'],
    ['/api/auth/%72efresh'],
    ['/api/auth/%72efresh/'],
  ])(
    '%s: a POST that is not same-origin is refused by the proxy (403), whatever the cookies',
    async path => {
      for (const extra of [
        { 'sec-fetch-site': 'same-site' },
        { 'sec-fetch-site': 'cross-site' },
        { origin: 'http://localhost:9999' },
        {},
      ]) {
        expect(isCrossOriginSessionMint(req(path, 'POST', extra))).toBe(true);
        const res = proxy(req(path, 'POST', extra));
        expect(res.status, JSON.stringify(extra)).toBe(403);
      }
      // same-origin goes on to the route
      const ok = proxy(req(path, 'POST', { 'sec-fetch-site': 'same-origin' }));
      expect(ok.headers.get('x-middleware-next')).toBe('1');
    }
  );
});

describe('POST /api/auth/refresh before the database', () => {
  const post = (headers: Record<string, string>) =>
    route.POST(
      req(
        '/api/auth/refresh',
        'POST',
        { cookie: 'refresh_token=x', ...headers },
        '{}'
      )
    );

  it.each([
    [{ 'sec-fetch-site': 'same-site', 'content-type': 'application/json' }],
    [{ 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }],
    [{ origin: 'https://evil.example', 'content-type': 'application/json' }],
    [{ 'content-type': 'application/json' }],
  ])('is 403 for %j and sets no cookie', async headers => {
    const res = await post(headers);
    expect(res.status).toBe(403);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(prismaTouched).not.toHaveBeenCalled();
  });

  it.each([
    'text/plain',
    'application/x-www-form-urlencoded',
    'multipart/form-data; boundary=x',
    '',
  ])('is 415 for content-type %j', async type => {
    const res = await post({
      'sec-fetch-site': 'same-origin',
      ...(type ? { 'content-type': type } : {}),
    });
    expect(res.status).toBe(415);
    expect(prismaTouched).not.toHaveBeenCalled();
  });

  const sameOriginJson = {
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };

  it('without a refresh cookie: 401 before the rate limiter, nothing cleared, not counted against the address', async () => {
    incoming.clear();
    limiter.mockClear();
    const res = await post(sameOriginJson);
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(limiter).not.toHaveBeenCalled();
    expect(prismaTouched).not.toHaveBeenCalled();
  });

  it('with a cookie it goes through the rate limiter, and a limited request is the limiter response (429)', async () => {
    incoming.set('refresh_token', 'garbage');
    limiter.mockClear();
    limiter.mockResolvedValueOnce(new Response('{}', { status: 429 }) as never);
    const res = await post(sameOriginJson);
    expect(res.status).toBe(429);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(limiter).toHaveBeenCalledTimes(1);
    // not limited: the garbage token is refused and both cookies are cleared, without reaching the database
    const refused = await post(sameOriginJson);
    expect(refused.status).toBe(401);
    expect(
      refused.headers.getSetCookie().filter(c => /Max-Age=0/i.test(c))
    ).toHaveLength(4);
    expect(prismaTouched).not.toHaveBeenCalled();
    incoming.clear();
  });

  it('has no GET handler', () => {
    expect(
      Object.keys(route).filter(k => /^(GET|PUT|PATCH|DELETE|HEAD)$/.test(k))
    ).toEqual([]);
  });
});

describe('what a refresh cookie lets through', () => {
  const sign = (
    claims: Record<string, unknown>,
    opts: jwt.SignOptions = {},
    secret: string = SECRET
  ) =>
    jwt.sign(claims, secret, {
      algorithm: 'HS256',
      issuer: 'ceviora',
      audience: 'ceviora-refresh',
      expiresIn: 600,
      ...opts,
    });
  const VALID = () =>
    auth.signRefreshToken(PAYLOAD, handle(new Date(Date.now() + 86_400_000)));
  const EXPIRED_ACCESS = () =>
    jwt.sign({ sub: 'u1', email: 'a@b.test' }, SECRET, {
      algorithm: 'HS256',
      issuer: 'ceviora',
      audience: 'ceviora-users',
      expiresIn: -60,
    });
  const dashboard = (cookie: string) =>
    proxy(req('/dashboard/inbox', 'GET', { cookie }));
  const redirectsToLogin = (res: Response) => {
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location')!);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('next')).toBe('/dashboard/inbox');
  };

  it('proxy: an expired access token with a valid refresh token goes through', () => {
    const res = dashboard(
      `access_token=${EXPIRED_ACCESS()}; refresh_token=${VALID()}`
    );
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('proxy: a refresh token alone goes through (the access cookie is gone)', () => {
    expect(
      dashboard(`refresh_token=${VALID()}`).headers.get('x-middleware-next')
    ).toBe('1');
  });

  it('proxy: no cookie, a valid access token only, and the access check are unchanged', () => {
    redirectsToLogin(dashboard('other=x'));
    const access = auth.signAccessToken(PAYLOAD);
    expect(
      dashboard(`access_token=${access}`).headers.get('x-middleware-next')
    ).toBe('1');
    redirectsToLogin(dashboard(`access_token=${EXPIRED_ACCESS()}`));
  });

  it.each([
    ['an access token', () => auth.signAccessToken(PAYLOAD)],
    ['a websocket token', () => auth.signWebSocketToken(PAYLOAD)],
    [
      'an expired refresh token',
      () =>
        sign(
          { sub: 'u1', sid: 's', jti: 'j', type: 'refresh' },
          { expiresIn: -60 }
        ),
    ],
    [
      'a refresh token of another key',
      () =>
        sign(
          { sub: 'u1', sid: 's', jti: 'j', type: 'refresh' },
          {},
          `${SECRET}-other`
        ),
    ],
    ['the older shape (no sid / jti)', () => signLegacyRefreshToken(PAYLOAD)],
    [
      'a refresh token without type',
      () => sign({ sub: 'u1', sid: 's', jti: 'j' }),
    ],
    ['garbage', () => 'garbage'],
  ])('proxy: %s in the refresh cookie redirects to /login', (_label, make) => {
    redirectsToLogin(dashboard(`refresh_token=${make()}`));
  });

  it('proxy: a refresh token under the access cookie name is not accepted either', () => {
    redirectsToLogin(dashboard(`access_token=${VALID()}`));
  });

  it('proxy: in production only the __Host- refresh cookie counts', () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      redirectsToLogin(dashboard(`refresh_token=${VALID()}`));
      expect(
        dashboard(`__Host-refresh_token=${VALID()}`).headers.get(
          'x-middleware-next'
        )
      ).toBe('1');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('login page: the same condition (hasRefreshableSession)', () => {
    expect(hasRefreshableSession(VALID())).toBe(true);
    expect(hasRefreshableSession(undefined)).toBe(false);
    expect(hasRefreshableSession('garbage')).toBe(false);
    expect(hasRefreshableSession(auth.signAccessToken(PAYLOAD))).toBe(false);
    expect(hasRefreshableSession(signLegacyRefreshToken(PAYLOAD))).toBe(false);
  });
});
