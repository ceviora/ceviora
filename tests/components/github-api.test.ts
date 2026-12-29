/**
 * The GitHub connection screen's calls: where each one goes (method, encoded path, body), that only an install page
 * on github.com is ever accepted as a place to send the browser, and what a teams answer is read as.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubApi } from '@/app/dashboard/settings/github/api';
import { connection } from '../helpers/github-fixtures';

afterEach(() => vi.unstubAllGlobals());

const respond = (body: unknown, status = 200) =>
  vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

describe('githubApi.listTeams', () => {
  it('keeps only active teams and carries the role of the user in each', async () => {
    vi.stubGlobal(
      'fetch',
      respond({
        teams: [
          { id: 'a', name: 'Active', isActive: true, userRole: 'OWNER' },
          { id: 'b', name: 'Off', isActive: false, userRole: 'OWNER' },
          { id: 'c', name: 'Unknown' },
        ],
      })
    );
    expect(await githubApi.listTeams()).toMatchObject({
      ok: true,
      data: [{ id: 'a', name: 'Active', role: 'OWNER' }],
    });
  });

  it('an unexpected shape or an error status is a failure', async () => {
    vi.stubGlobal('fetch', respond({ nope: 1 }));
    expect((await githubApi.listTeams()).ok).toBe(false);
    vi.stubGlobal('fetch', respond({}, 500));
    expect((await githubApi.listTeams()).ok).toBe(false);
  });
});

describe('githubApi.listConnections', () => {
  it('asks for one team, encoded, and reads the answer', async () => {
    const fetchMock = respond({ installations: [connection()] });
    vi.stubGlobal('fetch', fetchMock);
    const result = await githubApi.listConnections('t/1 &x');
    expect(fetchMock.mock.calls[0]![0]).toBe(
      '/api/github/installations?teamId=t%2F1%20%26x'
    );
    expect(result).toMatchObject({
      ok: true,
      data: [{ accountLogin: 'acme' }],
    });
  });

  it('an answer of an unexpected shape is a failure, not a crash', async () => {
    vi.stubGlobal('fetch', respond({ installations: [{ id: 1 }] }));
    expect((await githubApi.listConnections('t-1')).ok).toBe(false);
  });

  it('an error status is a failure that carries the status', async () => {
    vi.stubGlobal('fetch', respond({}, 404));
    expect(await githubApi.listConnections('t-1')).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});

describe('githubApi.startInstall', () => {
  it('posts the team as JSON and returns the install URL of the App', async () => {
    const url = 'https://github.com/apps/ceviora-dev/installations/new?state=x';
    const fetchMock = respond({ url });
    vi.stubGlobal('fetch', fetchMock);
    const result = await githubApi.startInstall('t-1');
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/github/install/start');
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ teamId: 't-1', flow: 'install' }),
    });
    expect(result).toEqual({ ok: true, status: 200, data: { url } });
  });

  it('asks for the user authorization alone with flow authorize', async () => {
    const url =
      'https://github.com/login/oauth/authorize?client_id=Iv1.x&state=x';
    const fetchMock = respond({ url });
    vi.stubGlobal('fetch', fetchMock);
    const result = await githubApi.startInstall('t-1', 'authorize');
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      body: JSON.stringify({ teamId: 't-1', flow: 'authorize' }),
    });
    expect(result).toEqual({ ok: true, status: 200, data: { url } });
  });

  it.each([
    'https://evil.example/apps/x/installations/new',
    'https://github.com.evil.example/apps/x/installations/new',
    'http://github.com/apps/x/installations/new',
    'https://github.com/login/oauth/access_token',
    'javascript:alert(1)',
  ])('refuses to send the browser to %s', async url => {
    vi.stubGlobal('fetch', respond({ url }));
    expect((await githubApi.startInstall('t-1')).ok).toBe(false);
  });

  it('is a failure without a url', async () => {
    vi.stubGlobal('fetch', respond({}));
    expect((await githubApi.startInstall('t-1')).ok).toBe(false);
  });

  it('carries the code of a refusal (not set up)', async () => {
    vi.stubGlobal('fetch', respond({ code: 'NOT_CONFIGURED' }, 503));
    expect(await githubApi.startInstall('t-1')).toEqual({
      ok: false,
      status: 503,
      code: 'NOT_CONFIGURED',
    });
  });

  it('is a failure, not a throw, when the network is down', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await githubApi.startInstall('t-1')).toEqual({
      ok: false,
      status: 0,
    });
  });
});

describe('githubApi.setEnabled', () => {
  it('patches the repository with the new value, the id encoded', async () => {
    const fetchMock = respond({ repository: { id: 'r/1', enabled: false } });
    vi.stubGlobal('fetch', fetchMock);
    const result = await githubApi.setEnabled('r/1 x', false);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      '/api/github/repositories/r%2F1%20x'
    );
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ enabled: false }),
    });
    expect(result.ok).toBe(true);
  });

  it('carries the code of a refusal (the project was deleted)', async () => {
    vi.stubGlobal('fetch', respond({ code: 'PROJECT_DELETED' }, 409));
    expect(await githubApi.setEnabled('r-1', true)).toEqual({
      ok: false,
      status: 409,
      code: 'PROJECT_DELETED',
    });
  });

  it('is a failure when the answer has no repository', async () => {
    vi.stubGlobal('fetch', respond({}));
    expect((await githubApi.setEnabled('r-1', true)).ok).toBe(false);
  });
});
