/**
 * Before the browser leaves for GitHub (install or user authorization), the session is rotated once, so the return
 * (a plain navigation) does not meet an access token that ran out on GitHub's pages (ADR-0027 section 4). Only after
 * the start succeeded; a session found over goes to the login page instead of GitHub; a rotation not known to fail
 * does not turn the start into a failure.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubApi } from '@/app/dashboard/settings/github/api';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const URL_OK = 'https://github.com/apps/ceviora-dev/installations/new?state=x';

const routed = (
  refreshStatus: number | 'offline',
  start: { status?: number; url?: string } = {}
) =>
  vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === '/api/auth/refresh') {
      if (refreshStatus === 'offline') throw new Error('offline');
      return new Response('{}', { status: refreshStatus });
    }
    if (path === '/api/github/install/start') {
      const status = start.status ?? 200;
      return new Response(
        JSON.stringify(status === 200 ? { url: start.url ?? URL_OK } : {}),
        { status }
      );
    }
    return new Response('{}', { status: 404 });
  });

const paths = (fetchMock: ReturnType<typeof routed>) =>
  fetchMock.mock.calls.map(c => String(c[0]));

describe('githubApi.startInstall refreshes the session before leaving', () => {
  it.each(['install', 'authorize'] as const)(
    'flow %s: the start, then one refresh (POST, no probe)',
    async flow => {
      const fetchMock = routed(200);
      vi.stubGlobal('fetch', fetchMock);
      const result = await githubApi.startInstall('t-1', flow);
      expect(result).toEqual({ ok: true, status: 200, data: { url: URL_OK } });
      expect(paths(fetchMock)).toEqual([
        '/api/github/install/start',
        '/api/auth/refresh',
      ]);
      expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'POST' });
    }
  );

  it('does not refresh when the start failed', async () => {
    const fetchMock = routed(200, { status: 503 });
    vi.stubGlobal('fetch', fetchMock);
    expect((await githubApi.startInstall('t-1')).ok).toBe(false);
    expect(paths(fetchMock)).toEqual(['/api/github/install/start']);
  });

  it('does not refresh when the start answered a place that is not GitHub', async () => {
    const fetchMock = routed(200, {
      url: 'https://evil.example/apps/x/installations/new',
    });
    vi.stubGlobal('fetch', fetchMock);
    expect((await githubApi.startInstall('t-1')).ok).toBe(false);
    expect(paths(fetchMock)).toEqual(['/api/github/install/start']);
  });

  it('a session found over (refresh 401) is a 401, not a trip to GitHub', async () => {
    const fetchMock = routed(401);
    vi.stubGlobal('fetch', fetchMock);
    expect(await githubApi.startInstall('t-1')).toEqual({
      ok: false,
      status: 401,
    });
  });

  it.each([503, 429, 'offline'] as const)(
    'a refresh that answers %s leaves the start as it was',
    async refreshStatus => {
      const fetchMock = routed(refreshStatus);
      vi.stubGlobal('fetch', fetchMock);
      expect(await githubApi.startInstall('t-1')).toEqual({
        ok: true,
        status: 200,
        data: { url: URL_OK },
      });
      expect(paths(fetchMock)).toContain('/api/auth/refresh');
    }
  );
});
