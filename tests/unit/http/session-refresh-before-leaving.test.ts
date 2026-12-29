/**
 * `refreshBeforeLeaving` (ADR-0027 section 4): the rotation made before the tab leaves for GitHub. It skips the probe,
 * rotates once more when it joined a run that found the session valid without rotating, goes to the login page when
 * the session is over, waits at most `LEAVE_WAIT_MS`, and is serialized with the other tabs by the lock (so the
 * server never sees a refresh token of an older generation from it).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  LEAVE_WAIT_MS,
  createSessionFetch,
  type SessionFetchDeps,
} from '@/app/lib/http/session-fetch';

const res = (status: number) => new Response('{}', { status });

function setup(
  handler: (url: string) => Response | Promise<Response>,
  opts: {
    wait?: SessionFetchDeps['wait'];
    lock?: SessionFetchDeps['lock'];
  } = {}
) {
  const urls: string[] = [];
  const navigate = vi.fn();
  const deps: SessionFetchDeps = {
    fetch: (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      return handler(url);
    }) as typeof fetch,
    navigate,
    location: () => ({
      origin: 'https://app.test',
      pathname: '/dashboard/settings/github',
      search: '',
    }),
    // never resolves unless a test says so: the time limit does not win by accident
    wait: opts.wait ?? (() => new Promise<void>(() => {})),
    lock: opts.lock,
  };
  return { api: createSessionFetch(deps), urls, navigate };
}

describe('refreshBeforeLeaving', () => {
  it('rotates without the probe: ready', async () => {
    const { api, urls, navigate } = setup(() => res(200));
    expect(await api.refreshBeforeLeaving()).toBe('ready');
    expect(urls).toEqual(['/api/auth/refresh']);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('a session that is over sends the tab to the login page', async () => {
    const { api, navigate } = setup(() => res(401));
    expect(await api.refreshBeforeLeaving()).toBe('expired');
    expect(navigate).toHaveBeenCalledWith(
      '/login?next=' + encodeURIComponent('/dashboard/settings/github')
    );
  });

  it.each([503, 429])('%s is unknown, without the login page', async s => {
    const { api, navigate } = setup(() => res(s));
    expect(await api.refreshBeforeLeaving()).toBe('unknown');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('joined a run whose probe found the session valid: rotates once more', async () => {
    let releaseProbe!: () => void;
    const probe = new Promise<Response>(
      r => (releaseProbe = () => r(res(200)))
    );
    const { api, urls } = setup(url =>
      url === '/api/auth/me' ? probe : res(200)
    );
    const running = api.refreshSession(false);
    const leaving = api.refreshBeforeLeaving();
    releaseProbe();
    expect(await running).toBe('already-valid');
    expect(await leaving).toBe('ready');
    expect(urls).toEqual(['/api/auth/me', '/api/auth/refresh']);
  });

  it(`gives up after ${LEAVE_WAIT_MS} ms: unknown`, async () => {
    let fire!: () => void;
    const wait = vi.fn(
      (ms: number) =>
        new Promise<void>(r => {
          if (ms === LEAVE_WAIT_MS) fire = r;
        })
    );
    const { api } = setup(() => new Promise<Response>(() => {}), { wait });
    const leaving = api.refreshBeforeLeaving();
    fire();
    expect(await leaving).toBe('unknown');
  });

  it('two tabs under one lock: each POST carries the generation the server holds now', async () => {
    // A server of one session: the cookie jar (shared by the tabs) holds the current generation
    let current = 0;
    let jar = 0;
    const reused: number[] = [];
    const handler = async (url: string) => {
      if (url === '/api/auth/me') return res(jar === current ? 200 : 401);
      if (jar !== current) reused.push(jar);
      current += 1;
      jar = current;
      return res(200);
    };
    let chain = Promise.resolve() as Promise<unknown>;
    const lock: SessionFetchDeps['lock'] = (_name, run) => {
      const next = chain.then(run);
      chain = next.catch(() => {});
      return next;
    };
    const a = setup(handler, { lock });
    const b = setup(handler, { lock });
    const [ra, rb] = await Promise.all([
      a.api.refreshBeforeLeaving(),
      b.api.refreshSession(false),
    ]);
    expect(ra).toBe('ready');
    expect(rb).toBe('already-valid');
    expect(reused).toEqual([]);
    expect(b.urls).toEqual(['/api/auth/me']);
  });
});
