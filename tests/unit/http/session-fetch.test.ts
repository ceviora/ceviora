import { describe, it, expect, vi } from 'vitest';
import {
  createSessionFetch,
  type SessionFetchDeps,
} from '@/app/lib/http/session-fetch';

const res = (status: number) => new Response('{}', { status });

type Handler = (
  url: string,
  init?: RequestInit
) => Response | Promise<Response>;

function setup(
  handler: Handler,
  where = { pathname: '/dashboard/alerts', search: '?page=2' },
  withLock = false
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const navigate = vi.fn();
  const wait = vi.fn(async () => {});
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : String((input as URL).href ?? (input as Request).url);
      calls.push({ url, init });
      return handler(url, init);
    }
  );
  const deps: SessionFetchDeps = {
    fetch: fetchMock as unknown as typeof fetch,
    navigate,
    location: () => ({ origin: 'https://app.test', ...where }),
    wait,
    lock: withLock ? async (_n, run) => run() : undefined,
  };
  const api = createSessionFetch(deps);
  const count = (p: string, method?: string) =>
    calls.filter(c => c.url === p && (!method || c.init?.method === method))
      .length;
  return { ...api, calls, navigate, wait, count };
}

/** A server whose /api/data answers 401 until a refresh has succeeded. */
function expiring(refreshStatus: number | 'throw' = 200, probe = 401) {
  let fresh = false;
  const handler: Handler = url => {
    if (url === '/api/auth/refresh') {
      if (refreshStatus === 'throw') throw new TypeError('offline');
      if (refreshStatus === 200) fresh = true;
      return res(refreshStatus);
    }
    if (url === '/api/auth/me') return res(fresh ? 200 : probe);
    return res(fresh ? 200 : 401);
  };
  return handler;
}

describe('sessionFetch', () => {
  it('passes a non-401 through without refreshing', async () => {
    const s = setup(() => res(200));
    expect((await s.sessionFetch('/api/data')).status).toBe(200);
    expect(s.calls).toHaveLength(1);
  });

  it('refreshes once and repeats once on 401 (POST /api/auth/refresh with the required shape)', async () => {
    const s = setup(expiring());
    const r = await s.sessionFetch('/api/data', { method: 'POST', body: 'x' });
    expect(r.status).toBe(200);
    expect(s.count('/api/data')).toBe(2);
    const refresh = s.calls.find(c => c.url === '/api/auth/refresh')!;
    expect(refresh.init).toMatchObject({
      method: 'POST',
      keepalive: true,
      credentials: 'same-origin',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    });
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it('shares one refresh POST between N concurrent 401s, each repeated once', async () => {
    const s = setup(expiring(), undefined, true);
    const all = await Promise.all(
      Array.from({ length: 8 }, (_, i) => s.sessionFetch(`/api/data/${i}`))
    );
    expect(all.every(r => r.status === 200)).toBe(true);
    expect(s.count('/api/auth/refresh', 'POST')).toBe(1);
    for (let i = 0; i < 8; i++) expect(s.count(`/api/data/${i}`)).toBe(2);
  });

  it('allows a new refresh after the previous one has finished', async () => {
    const s = setup(expiring());
    await s.sessionFetch('/api/data');
    expect(s.count('/api/auth/refresh')).toBe(1);
    await s.refreshSession();
    expect(s.count('/api/auth/refresh')).toBe(1); // probe /me is 200 now: no second POST
  });

  it('does not spend the refresh token when another tab already refreshed (probe ok)', async () => {
    let n = 0;
    const s = setup(
      url => {
        if (url === '/api/auth/me') return res(200);
        return res(n++ === 0 ? 401 : 200);
      },
      undefined,
      true
    );
    expect((await s.sessionFetch('/api/data')).status).toBe(200);
    expect(s.count('/api/auth/refresh')).toBe(0);
  });

  it('repeats only once: a second 401 is returned, with no further refresh and no redirect', async () => {
    const s = setup(url =>
      url === '/api/auth/refresh'
        ? res(200)
        : res(url === '/api/auth/me' ? 401 : 401)
    );
    const r = await s.sessionFetch('/api/data');
    expect(r.status).toBe(401);
    expect(s.count('/api/data')).toBe(2);
    expect(s.count('/api/auth/refresh')).toBe(1);
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it.each([
    '/api/auth/login',
    '/api/auth/refresh',
    '/api/auth/logout',
    '/api/auth/logout/',
    '/api/auth/%6Cogin',
    '/api/auth/login?x=1',
  ])('does not refresh on a 401 from %s', async path => {
    const s = setup(() => res(401));
    expect((await s.sessionFetch(path)).status).toBe(401);
    expect(s.calls).toHaveLength(1);
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it('does not refresh for another origin', async () => {
    const s = setup(() => res(401));
    await s.sessionFetch('https://other.test/api/data');
    expect(s.calls).toHaveLength(1);
  });

  it('waits 250 ms on 409 and repeats', async () => {
    let fresh = false;
    const s = setup(url => {
      if (url === '/api/auth/refresh') {
        fresh = true;
        return res(409);
      }
      if (url === '/api/auth/me') return res(401);
      return res(fresh ? 200 : 401);
    });
    expect((await s.sessionFetch('/api/data')).status).toBe(200);
    expect(s.wait).toHaveBeenCalledWith(250);
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it('goes to /login?next=<path+query> when the refresh answers 401', async () => {
    const s = setup(expiring(401));
    const r = await s.sessionFetch('/api/data');
    expect(r.status).toBe(401);
    expect(s.navigate).toHaveBeenCalledTimes(1);
    expect(s.navigate).toHaveBeenCalledWith(
      `/login?next=${encodeURIComponent('/dashboard/alerts?page=2')}`
    );
  });

  it('navigates once even with many concurrent 401s', async () => {
    const s = setup(expiring(401), undefined, true);
    await Promise.all([1, 2, 3, 4].map(i => s.sessionFetch(`/api/d${i}`)));
    expect(s.navigate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['//evil.example/x', '/dashboard'],
    ['/\\evil.example', '/dashboard'],
    ['/settings', '/dashboard'],
    ['/dashboard/../admin', '/dashboard'],
  ])('never puts %s in next', async (pathname, expected) => {
    const s = setup(expiring(401), { pathname, search: '' });
    await s.sessionFetch('/api/data');
    expect(s.navigate).toHaveBeenCalledWith(
      `/login?next=${encodeURIComponent(expected)}`
    );
  });

  it('does not navigate when the tab is already on /login', async () => {
    const s = setup(expiring(401), {
      pathname: '/login',
      search: '?next=%2Fdashboard',
    });
    await s.sessionFetch('/api/data');
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it("does not navigate with expired: 'none' (returns the 401)", async () => {
    const s = setup(expiring(401));
    const r = await s.sessionFetch('/api/auth/me', undefined, {
      expired: 'none',
    });
    expect(r.status).toBe(401);
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it.each([429, 503, 500, 'throw'] as const)(
    'does not send to login on refresh %s and returns the original 401',
    async status => {
      const s = setup(expiring(status));
      const r = await s.sessionFetch('/api/data');
      expect(r.status).toBe(401);
      expect(s.navigate).not.toHaveBeenCalled();
      expect(s.count('/api/data')).toBe(1);
    }
  );

  it('does not send to login when the probe cannot reach the server', async () => {
    let first = true;
    const s = setup(url => {
      if (url === '/api/auth/me') throw new TypeError('offline');
      if (first) {
        first = false;
        return res(401);
      }
      return res(200);
    });
    expect((await s.sessionFetch('/api/data')).status).toBe(401);
    expect(s.navigate).not.toHaveBeenCalled();
  });

  it('repeats a Request input with its body intact', async () => {
    let fresh = false;
    const s = setup(async (url, init) => {
      void init;
      if (url === '/api/auth/refresh') {
        fresh = true;
        return res(200);
      }
      if (url === '/api/auth/me') return res(401);
      return res(fresh ? 200 : 401);
    });
    const req = new Request('https://app.test/api/data', {
      method: 'POST',
      body: 'payload',
    });
    const seen = vi.spyOn(Request.prototype, 'clone');
    expect((await s.sessionFetch(req)).status).toBe(200);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(s.count('https://app.test/api/data')).toBe(2);
    seen.mockRestore();
  });
});

describe('sessionFetch: refresh answers other than 200 / 401 / 409 are "unavailable"', () => {
  it.each([423, 429, 500, 503, 403])(
    'a refresh that answers %i leaves the original 401 and does not leave the page',
    async status => {
      const s = setup(expiring(status));
      const r = await s.sessionFetch('/api/data');
      expect(r.status).toBe(401);
      expect(s.count('/api/data')).toBe(1); // not repeated
      expect(s.navigate).not.toHaveBeenCalled();
    }
  );
});

describe('sessionFetch: the session turned out to be valid already (probe 200)', () => {
  // another tab refreshed meanwhile; the first answer was a 401 all the same
  const valid = () => {
    let n = 0;
    return (url: string) => {
      if (url === '/api/auth/me') return res(200);
      return res(n++ === 0 ? 401 : 200);
    };
  };

  it.each(['GET', 'HEAD'])('repeats a %s once', async method => {
    const s = setup(valid(), undefined, true);
    expect((await s.sessionFetch('/api/data', { method })).status).toBe(200);
    expect(s.count('/api/data')).toBe(2);
    expect(s.count('/api/auth/refresh')).toBe(0);
  });

  it('repeats a request without a method (GET) once', async () => {
    const s = setup(valid(), undefined, true);
    expect((await s.sessionFetch('/api/data')).status).toBe(200);
    expect(s.count('/api/data')).toBe(2);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])(
    'does not repeat a %s: its 401 is returned as it came',
    async method => {
      const s = setup(valid(), undefined, true);
      expect((await s.sessionFetch('/api/data', { method })).status).toBe(401);
      expect(s.count('/api/data')).toBe(1);
      expect(s.count('/api/auth/refresh')).toBe(0);
      expect(s.navigate).not.toHaveBeenCalled();
    }
  );

  it('does not repeat a POST given as a Request either', async () => {
    const s = setup(valid(), undefined, true);
    const req = new Request('https://app.test/api/data', {
      method: 'POST',
      body: 'x',
    });
    expect((await s.sessionFetch(req)).status).toBe(401);
  });

  it('after a refresh that really happened, a POST is repeated as before', async () => {
    const s = setup(expiring());
    expect(
      (await s.sessionFetch('/api/data', { method: 'POST', body: 'x' })).status
    ).toBe(200);
    expect(s.count('/api/data')).toBe(2);
  });
});

describe('sessionFetch: a 401 of /api/auth/me itself', () => {
  it('refreshes without asking /api/auth/me again', async () => {
    let fresh = false;
    const s = setup(url => {
      if (url === '/api/auth/refresh') {
        fresh = true;
        return res(200);
      }
      return res(fresh ? 200 : 401);
    });
    expect((await s.sessionFetch('/api/auth/me')).status).toBe(200);
    expect(s.count('/api/auth/me')).toBe(2); // the request and its repeat, no probe in between
    expect(s.count('/api/auth/refresh', 'POST')).toBe(1);
  });

  it('a 401 of another request still probes /api/auth/me first', async () => {
    const s = setup(expiring());
    await s.sessionFetch('/api/data');
    expect(s.count('/api/auth/me')).toBe(1);
  });
});

describe('sessionFetch: two tabs (two instances) sharing one lock and one server', () => {
  it('POST /api/auth/refresh happens once; the second tab finds the session valid and repeats its GET', async () => {
    // a lock that runs holders one after the other, as navigator.locks does across tabs
    let chain: Promise<unknown> = Promise.resolve();
    const lock: NonNullable<SessionFetchDeps['lock']> = (_name, run) => {
      const next = chain.then(run, run);
      chain = next.catch(() => undefined);
      return next;
    };
    let jti = 1;
    let accessFresh = false;
    const posts: number[] = [];
    const server: Handler = async (url, init) => {
      if (url === '/api/auth/refresh') {
        posts.push(jti);
        await new Promise(r => setTimeout(r, 5));
        jti += 1;
        accessFresh = true;
        return res(200);
      }
      return res(accessFresh ? 200 : 401); // /me and the data
    };
    const make = () => {
      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) =>
          server(String(input), init)
      );
      return createSessionFetch({
        fetch: fetchMock as unknown as typeof fetch,
        navigate: vi.fn(),
        location: () => ({
          origin: 'https://app.test',
          pathname: '/dashboard',
          search: '',
        }),
        wait: async () => {},
        lock,
      });
    };
    const a = make();
    const b = make();
    const [ra, rb] = await Promise.all([
      a.sessionFetch('/api/data'),
      b.sessionFetch('/api/other'),
    ]);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(posts).toEqual([1]);
  });
});
