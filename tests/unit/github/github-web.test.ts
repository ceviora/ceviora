// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  appSlug,
  oauthCredentials,
  webhookSecrets,
} from '@/app/lib/github/config';
import { verifySignature } from '@/app/lib/github/webhook';
import { knownPermissions, hashState } from '@/app/lib/github/install';
import {
  stateCookieName,
  stateCookieOptions,
} from '@/app/lib/github/state-cookie';
import {
  GithubWebError,
  exchangeCode,
  getOrgMembership,
  listUserInstallations,
} from '@/app/lib/github/web-client';

const S1 = 's'.repeat(40);
const S2 = 't'.repeat(40);
const sig = (body: string, secret: string) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

describe('verifySignature', () => {
  const body = Buffer.from('{"a":1}');
  it('accepts a valid sha256 signature under any listed secret', () => {
    expect(verifySignature(body, sig('{"a":1}', S1), [S1])).toBe(true);
    expect(verifySignature(body, sig('{"a":1}', S2), [S1, S2])).toBe(true);
  });
  it('refuses a wrong secret, a sha1 value, a missing / malformed header, no secrets, and a changed body', () => {
    expect(verifySignature(body, sig('{"a":1}', S2), [S1])).toBe(false);
    expect(verifySignature(body, `sha1=${'0'.repeat(40)}`, [S1])).toBe(false);
    expect(verifySignature(body, null, [S1])).toBe(false);
    expect(verifySignature(body, 'sha256=abc', [S1])).toBe(false);
    expect(verifySignature(body, sig('{"a":1}', S1).toUpperCase(), [S1])).toBe(
      false
    );
    expect(verifySignature(body, sig('{"a":1}', S1), [])).toBe(false);
    expect(
      verifySignature(Buffer.from('{"a":2}'), sig('{"a":1}', S1), [S1])
    ).toBe(false);
  });
});

describe('config', () => {
  it('reads a too-short secret as unset', () => {
    expect(webhookSecrets({ GITHUB_APP_WEBHOOK_SECRET: 'short' })).toEqual([]);
  });
  it('uses the previous secret only with a future expiry within 7 days', () => {
    const now = new Date('2026-11-15T00:00:00Z');
    const env = {
      GITHUB_APP_WEBHOOK_SECRET: S1,
      GITHUB_APP_WEBHOOK_SECRET_PREVIOUS: S2,
    };
    const withExpiry = (v: string) => ({
      ...env,
      GITHUB_APP_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT: v,
    });
    expect(webhookSecrets(env, now)).toEqual([S1]); // no expiry
    expect(webhookSecrets(withExpiry('2026-11-20T00:00:00Z'), now)).toEqual([
      S1,
      S2,
    ]);
    expect(webhookSecrets(withExpiry('2026-11-22T00:00:00Z'), now)).toEqual([
      S1,
      S2,
    ]); // exactly 7 days
    expect(webhookSecrets(withExpiry('2026-11-22T00:00:01Z'), now)).toEqual([
      S1,
    ]); // over
    expect(webhookSecrets(withExpiry('2026-11-14T00:00:00Z'), now)).toEqual([
      S1,
    ]); // past
    expect(webhookSecrets(withExpiry('garbage'), now)).toEqual([S1]);
  });
  it('accepts only a plain slug and complete OAuth credentials', () => {
    expect(appSlug({ GITHUB_APP_SLUG: 'ceviora-dev' })).toBe('ceviora-dev');
    expect(appSlug({ GITHUB_APP_SLUG: 'x/../y' })).toBeNull();
    expect(appSlug({ GITHUB_APP_SLUG: 'a?b=c' })).toBeNull();
    expect(appSlug({})).toBeNull();
    expect(
      oauthCredentials({
        GITHUB_APP_CLIENT_ID: 'Iv1.abc123',
        GITHUB_APP_CLIENT_SECRET: 'x'.repeat(20),
      })
    ).not.toBeNull();
    expect(oauthCredentials({ GITHUB_APP_CLIENT_ID: 'Iv1.abc123' })).toBeNull();
  });
});

describe('state cookie', () => {
  it('is a __Host- cookie in production, with one set of attributes for set and clear', () => {
    const prod = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
    expect(stateCookieName(prod)).toBe('__Host-ceviora_gh_install_state');
    const set = stateCookieOptions(600, prod);
    expect(set).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 600,
    });
    expect({ ...stateCookieOptions(0, prod), maxAge: 600 }).toEqual(set);
  });
  it('keeps the plain name and a narrow path outside production', () => {
    const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv;
    expect(stateCookieName(dev)).toBe('ceviora_gh_install_state');
    expect(stateCookieOptions(600, dev)).toMatchObject({
      secure: false,
      path: '/api/github/install',
    });
  });
});

describe('install helpers', () => {
  it('keeps known permission keys with read / write values only', () => {
    expect(
      knownPermissions({
        contents: 'read',
        metadata: 'write',
        actions: 'write',
        secrets: 'read',
      })
    ).toEqual({ contents: 'read', metadata: 'write' });
    expect(knownPermissions({ contents: 'admin' })).toEqual({});
  });
  it('hashes a state with sha256', () => {
    expect(hashState('x')).toBe(
      '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881'
    );
  });

  it('keeps the plain hash for the install and mixes the flow in for the user authorization alone', () => {
    expect(hashState('x', 'install')).toBe(hashState('x'));
    expect(hashState('x', 'authorize')).not.toBe(hashState('x'));
    expect(hashState('x', 'authorize')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('web client', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    process.env['GITHUB_APP_CLIENT_ID'] = 'Iv1.testclientid';
    process.env['GITHUB_APP_CLIENT_SECRET'] = 'client-secret-0123456789';
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('exchanges a code at the fixed URL without following redirects', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: 'ghu_x' }), { status: 200 })
    );
    expect(await exchangeCode('abc')).toBe('ghu_x');
    const [target, init] = fetchMock.mock.calls[0]!;
    expect(target).toBe('https://github.com/login/oauth/access_token');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('treats a 200 {error} answer, a redirect and a network failure as failures', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'bad_verification_code' }), {
        status: 200,
      })
    );
    await expect(exchangeCode('abc')).rejects.toBeInstanceOf(GithubWebError);
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 301,
        headers: { location: 'https://evil.example/' },
      })
    );
    await expect(exchangeCode('abc')).rejects.toMatchObject({
      kind: 'http',
      status: 301,
    });
    fetchMock.mockRejectedValueOnce(new Error('boom with secret ghu_leak'));
    const error = await exchangeCode('abc').catch((e: Error) => e);
    expect(error).toMatchObject({ kind: 'network' });
    expect((error as Error).message).not.toContain('ghu_leak');
  });

  it('refuses an oversized response', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('x'.repeat(1024 * 1024 + 1), {
        status: 200,
        headers: { 'content-length': String(1024 * 1024 + 1) },
      })
    );
    await expect(exchangeCode('abc')).rejects.toMatchObject({
      kind: 'invalid',
    });
  });

  it('refuses a malformed installation list and an org login that is not a login', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ installations: [{ id: 'nope' }] }), {
        status: 200,
      })
    );
    await expect(listUserInstallations('t')).rejects.toMatchObject({
      kind: 'invalid',
    });
    expect(await getOrgMembership('t', '../orgs')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads 403 and 404 of the membership as no membership', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await getOrgMembership('t', 'octo-org')).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await getOrgMembership('t', 'octo-org')).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(getOrgMembership('t', 'octo-org')).rejects.toBeInstanceOf(
      GithubWebError
    );
  });

  it('reads suspended_at as an ISO date or null, nothing else', async () => {
    const item = (suspended_at: unknown) =>
      new Response(
        JSON.stringify({
          installations: [
            {
              id: 1,
              account: { id: 2, login: 'octo', type: 'User' },
              repository_selection: 'all',
              permissions: {},
              suspended_at,
            },
          ],
        }),
        { status: 200 }
      );
    fetchMock.mockResolvedValueOnce(item('2026-11-15T00:00:00Z'));
    expect((await listUserInstallations('t'))[0]!.suspended_at).toBe(
      '2026-11-15T00:00:00Z'
    );
    fetchMock.mockResolvedValueOnce(item(null));
    expect((await listUserInstallations('t'))[0]!.suspended_at).toBeNull();
    fetchMock.mockResolvedValueOnce(item('yesterday'));
    await expect(listUserInstallations('t')).rejects.toMatchObject({
      kind: 'invalid',
    });
  });
});
