/** Session cookies: `__Host-` names in production, each environment reads only its own name, both cleared (TPA-5). */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const jar = new Map<
  string,
  { value: string; options: Record<string, unknown> }
>();
const store = {
  set: (name: string, value: string, options: Record<string, unknown>) => {
    jar.set(name, { value, options });
  },
  get: (name: string) => {
    const hit = jar.get(name);
    return hit ? { value: hit.value } : undefined;
  },
};
vi.mock('next/headers', () => ({ cookies: async () => store }));
// setAuthCookies creates the Session row at login (ADR-0027); this file is about the cookies, not the table
vi.mock('@/app/api/_lib/auth/session-store', async importOriginal => ({
  ...(await importOriginal<object>()),
  createSession: vi.fn(async () => ({
    id: 'sid-1',
    jti: 'jti-1',
    expiresAt: new Date(Date.now() + 30 * 86_400_000),
  })),
}));
vi.stubEnv('JWT_SECRET', 'session-cookie-test-key-0123456789abcdef0123456');

const {
  sessionCookieName,
  sessionCookieWrites,
  expiredSessionCookies,
  readSessionCookie,
  readSessionCookieFromHeader,
  hasAccessCookie,
} = await import('@/app/api/_lib/auth/session-cookie');
const { setAuthCookies, clearAuthCookies, signAccessToken } =
  await import('@/app/api/_lib/auth');
const { proxy } = await import('@/proxy');
const { isSignedIn } = await import('@/app/login/session');
const { extractAccessToken } = await import('@/app/api/_lib/auth/request-auth');
const { isCrossOriginCookieWrite } =
  await import('@/app/api/_lib/auth/same-origin');

afterEach(() => {
  jar.clear();
  vi.unstubAllEnvs();
  vi.stubEnv('JWT_SECRET', 'session-cookie-test-key-0123456789abcdef0123456');
});

const PAYLOAD = {
  id: 'u1',
  sub: 'u1',
  email: 'a@b.test',
  role: 'USER',
} as never;

describe('names and attributes', () => {
  it('uses __Host- names in production and plain names in development', () => {
    expect(sessionCookieName('access_token', { NODE_ENV: 'production' })).toBe(
      '__Host-access_token'
    );
    expect(sessionCookieName('refresh_token', { NODE_ENV: 'production' })).toBe(
      '__Host-refresh_token'
    );
    expect(sessionCookieName('access_token', { NODE_ENV: 'development' })).toBe(
      'access_token'
    );
  });

  it('production Set-Cookie: Secure, Path=/, no Domain, HttpOnly, and expires the legacy names', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    await setAuthCookies(PAYLOAD);
    for (const kind of ['access_token', 'refresh_token']) {
      const host = jar.get(`__Host-${kind}`)!;
      expect(host.value.length).toBeGreaterThan(10);
      expect(host.options).toMatchObject({
        secure: true,
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
      });
      expect(host.options).not.toHaveProperty('domain');
      expect(jar.get(kind)).toMatchObject({
        value: '',
        options: { maxAge: 0, secure: true, path: '/' },
      });
    }
  });

  it('development writes only the plain names (no Secure, no __Host-)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    await setAuthCookies(PAYLOAD);
    expect([...jar.keys()].sort()).toEqual(['access_token', 'refresh_token']);
    expect(jar.get('access_token')!.options).toMatchObject({
      secure: false,
      path: '/',
    });
  });

  it.each(['production', 'development'])(
    'logout expires all four names in %s',
    async env => {
      vi.stubEnv('NODE_ENV', env);
      await clearAuthCookies();
      expect([...jar.keys()].sort()).toEqual([
        '__Host-access_token',
        '__Host-refresh_token',
        'access_token',
        'refresh_token',
      ]);
      for (const [name, c] of jar) {
        expect(c.value).toBe('');
        expect(c.options).toMatchObject({ maxAge: 0, path: '/' });
        expect(c.options).not.toHaveProperty('domain');
        if (name.startsWith('__Host-')) expect(c.options['secure']).toBe(true);
      }
    }
  );

  it('expiredSessionCookies and sessionCookieWrites are pure', () => {
    expect(expiredSessionCookies({ NODE_ENV: 'development' })).toHaveLength(4);
    expect(
      sessionCookieWrites(
        { access_token: 'a', refresh_token: 'r' },
        { NODE_ENV: 'development' }
      )
    ).toHaveLength(2);
  });
});

describe('reading: each environment reads only the name it writes', () => {
  const url = 'http://localhost:33000/api/x';
  const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
  const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv;
  const reqWith = (cookie: string) => new Request(url, { headers: { cookie } });

  describe('production', () => {
    it('refuses a request that carries only the plain name, even a genuine JWT (sibling-subdomain injection)', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      const token = signAccessToken(PAYLOAD);
      const cookie = `access_token=${token}`;
      // (a) the API
      expect(extractAccessToken(reqWith(cookie))).toMatchObject({
        ok: false,
        reason: 'missing',
      });
      expect(
        extractAccessToken(new NextRequest(url, { headers: { cookie } }))
      ).toMatchObject({
        ok: false,
        reason: 'missing',
      });
      // (b) proxy: /dashboard goes to /login
      const res = await proxy(
        new NextRequest('http://localhost:33000/dashboard', {
          headers: { cookie },
        })
      );
      expect(res.headers.get('location')).toContain('/login');
      // (c) /login does not treat it as signed in
      const resolve = vi.fn();
      const seen = readSessionCookieFromHeader(cookie, 'access_token');
      expect(seen).toBeUndefined();
      expect(await isSignedIn(seen, resolve)).toBe(false);
      expect(resolve).not.toHaveBeenCalled();
    });

    it('uses the __Host- value when the attacker also planted a plain one (either order)', () => {
      vi.stubEnv('NODE_ENV', 'production');
      for (const cookie of [
        'access_token=attacker; __Host-access_token=victim',
        '__Host-access_token=victim; access_token=attacker',
      ]) {
        expect(extractAccessToken(reqWith(cookie))).toMatchObject({
          ok: true,
          token: 'victim',
        });
        expect(
          extractAccessToken(new NextRequest(url, { headers: { cookie } }))
        ).toMatchObject({
          token: 'victim',
        });
      }
    });

    it('reads the refresh name the same way', () => {
      expect(
        readSessionCookieFromHeader(
          'refresh_token=a; __Host-refresh_token=b',
          'refresh_token',
          prod
        )
      ).toBe('b');
      expect(
        readSessionCookieFromHeader('refresh_token=a', 'refresh_token', prod)
      ).toBeUndefined();
    });

    it('does not fold a Unicode space before the name into the __Host- name', () => {
      for (const space of ['\u00A0', '\u3000', '\uFEFF']) {
        expect(
          readSessionCookieFromHeader(
            `${space}__Host-access_token=evil`,
            'access_token',
            prod
          )
        ).toBeUndefined();
      }
      // SP and HTAB around the name are still allowed
      expect(
        readSessionCookieFromHeader(
          'a=1;  \t__Host-access_token=good',
          'access_token',
          prod
        )
      ).toBe('good');
    });
  });

  describe('outside production', () => {
    it('authenticates with the plain name', () => {
      vi.stubEnv('NODE_ENV', 'development');
      expect(extractAccessToken(reqWith('access_token=legacy'))).toMatchObject({
        ok: true,
        token: 'legacy',
        source: 'cookie',
      });
    });

    it('ignores a __Host- cookie left over from a production build on localhost', () => {
      vi.stubEnv('NODE_ENV', 'development');
      expect(
        extractAccessToken(reqWith('__Host-access_token=stale'))
      ).toMatchObject({
        ok: false,
        reason: 'missing',
      });
      expect(
        extractAccessToken(
          reqWith('__Host-access_token=stale; access_token=mine')
        )
      ).toMatchObject({
        token: 'mine',
      });
    });

    it('treats an empty value, no header and no jar as absent', () => {
      expect(
        readSessionCookieFromHeader('access_token=', 'access_token', dev)
      ).toBeUndefined();
      expect(
        readSessionCookieFromHeader('', 'access_token', dev)
      ).toBeUndefined();
      expect(readSessionCookie(undefined, 'access_token', dev)).toBeUndefined();
    });
  });

  it('still refuses a cross-origin state change carrying only the __Host- cookie (CSRF looks at both names)', () => {
    const r = extractAccessToken(
      new NextRequest(url, {
        method: 'POST',
        headers: {
          cookie: '__Host-access_token=x',
          host: 'localhost:33000',
          'sec-fetch-site': 'cross-site',
        },
      })
    );
    // development: the __Host- name is not read, so there is no session cookie to refuse
    expect(r).toMatchObject({ ok: false });
    vi.stubEnv('NODE_ENV', 'production');
    expect(
      extractAccessToken(
        new NextRequest(url, {
          method: 'POST',
          headers: {
            cookie: '__Host-access_token=x',
            host: 'localhost:33000',
            'sec-fetch-site': 'cross-site',
          },
        })
      )
    ).toMatchObject({ ok: false, reason: 'cross-origin-cookie' });
  });

  it('isCrossOriginCookieWrite and hasAccessCookie see either name', () => {
    for (const name of ['__Host-access_token', 'access_token']) {
      const req = new NextRequest(url, {
        method: 'POST',
        headers: {
          cookie: `${name}=x`,
          host: 'localhost:33000',
          'sec-fetch-site': 'cross-site',
        },
      });
      expect(isCrossOriginCookieWrite(req)).toBe(true);
      expect(hasAccessCookie(req.cookies)).toBe(true);
    }
    const none = new NextRequest(url, {
      method: 'POST',
      headers: { host: 'localhost:33000', 'sec-fetch-site': 'cross-site' },
    });
    expect(isCrossOriginCookieWrite(none)).toBe(false);
  });
});
