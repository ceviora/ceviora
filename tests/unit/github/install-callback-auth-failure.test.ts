// @vitest-environment node
/**
 * GET /api/github/install/callback when the session guard refuses. The route answers with the guard's failure after
 * it has been processed (a 401 becomes a 303 to the login page; any other refusal is the guard's response with the
 * single-use state cookie cleared). These tests fix what the guard-flow check relies on: no path of that branch
 * answers with application data or a 2xx, and nothing after the guard runs.
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { stateCookieName } from '@/app/lib/github/state-cookie';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const { authenticateMock, recordAuditMock, handleCallbackMock } = vi.hoisted(
  () => ({
    authenticateMock: vi.fn(),
    recordAuditMock: vi.fn(),
    handleCallbackMock: vi.fn(),
  })
);

vi.mock('@/app/lib/monitoring/logger', () => {
  const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  return { logger: log, authLogger: log };
});
vi.mock('@/app/lib/supply-chain/management-http', async importOriginal => {
  const real =
    await importOriginal<
      typeof import('@/app/lib/supply-chain/management-http')
    >();
  return { ...real, authenticate: authenticateMock };
});
vi.mock('@/app/lib/supply-chain/management', () => ({
  recordAudit: recordAuditMock,
}));
vi.mock('@/app/lib/github/install', async importOriginal => {
  const real =
    await importOriginal<typeof import('@/app/lib/github/install')>();
  return { ...real, handleCallback: handleCallbackMock };
});
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));

const URL_WITH_SECRETS =
  'http://localhost/api/github/install/callback?state=s&code=c-secret&installation_id=1';

async function callback() {
  const { GET } = await import('@/app/api/github/install/callback/route');
  return GET(new NextRequest(URL_WITH_SECRETS));
}

describe('the install callback when the guard refuses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('turns a 401 into a 303 to the login page, with no body and no part of the query', async () => {
    authenticateMock.mockResolvedValue({
      response: NextResponse.json({ error: 'unauthorized' }, { status: 401 }),
    });
    const res = await callback();
    expect(res.status).toBe(303);
    const location = res.headers.get('location') ?? '';
    expect(location.startsWith('/login?next=')).toBe(true);
    expect(decodeURIComponent(location)).toContain(
      'github_install=session-expired'
    );
    expect(location).not.toContain('secret');
    expect(await res.text()).toBe('');
    expect(recordAuditMock).not.toHaveBeenCalled();
    expect(handleCallbackMock).not.toHaveBeenCalled();
  });

  it('keeps a 403 as it is: the guard body, and the state cookie cleared', async () => {
    authenticateMock.mockResolvedValue({
      response: NextResponse.json({ error: 'forbidden' }, { status: 403 }),
    });
    const res = await callback();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]?.startsWith(`${stateCookieName()}=;`)).toBe(true);
    expect(cookies[0]).toContain('Max-Age=0');
    expect(recordAuditMock).not.toHaveBeenCalled();
    expect(handleCallbackMock).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429])(
    'never answers a %i guard failure with a 2xx',
    async status => {
      authenticateMock.mockResolvedValue({
        response: NextResponse.json({ error: 'x' }, { status }),
      });
      const res = await callback();
      expect(authenticateMock).toHaveBeenCalledTimes(1);
      expect(res.status >= 200 && res.status < 300).toBe(false);
    }
  );
});

describe('the cleared state cookie carries the attributes that make the deletion effective', () => {
  const attributes = (setCookie: string | undefined) =>
    new Map(
      (setCookie ?? '').split(';').map(part => {
        const [name = '', ...value] = part.trim().split('=');
        return [name.toLowerCase(), value.join('=')] as const;
      })
    );

  /** Runs the callback under NODE_ENV=env with a guard refusal of the given status; returns the answer. */
  async function refusedUnder(env: string, status: number) {
    vi.stubEnv('NODE_ENV', env);
    try {
      authenticateMock.mockReset();
      authenticateMock.mockResolvedValue({
        response: NextResponse.json({ error: 'x' }, { status }),
      });
      return await callback();
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('outside production: the path and flags the start sets, with the value emptied', async () => {
    const { stateCookieOptions } =
      await import('@/app/lib/github/state-cookie');
    const options = stateCookieOptions(0, { NODE_ENV: 'test' });
    const res = await refusedUnder('test', 403);
    expect(res.status).toBe(403);
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const attrs = attributes(cookies[0]);
    expect(attrs.get('ceviora_gh_install_state')).toBe('');
    expect(attrs.get('path')).toBe(options.path);
    expect(attrs.has('httponly')).toBe(options.httpOnly);
    expect(attrs.has('secure')).toBe(options.secure);
    expect(attrs.get('samesite')?.toLowerCase()).toBe(options.sameSite);
    expect(attrs.get('max-age')).toBe('0');
  });

  it('in production: the __Host- name with Secure, Path=/ and HttpOnly, and no Domain', async () => {
    const res = await refusedUnder('production', 403);
    expect(res.status).toBe(403);
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const attrs = attributes(cookies[0]);
    expect(cookies[0]?.startsWith('__Host-ceviora_gh_install_state=;')).toBe(
      true
    );
    expect(attrs.get('path')).toBe('/');
    expect(attrs.has('secure')).toBe(true);
    expect(attrs.has('httponly')).toBe(true);
    expect(attrs.has('domain')).toBe(false);
    expect(attrs.get('max-age')).toBe('0');
  });

  it('clears the cookie with the same attributes on the 303 to the login page', async () => {
    const res = await refusedUnder('production', 401);
    expect(res.status).toBe(303);
    const attrs = attributes(res.headers.getSetCookie()[0]);
    expect(attrs.get('__host-ceviora_gh_install_state')).toBe('');
    expect(attrs.get('path')).toBe('/');
    expect(attrs.has('secure')).toBe(true);
    expect(attrs.has('httponly')).toBe(true);
    expect(attrs.get('max-age')).toBe('0');
  });
});
