/**
 * Who a request is counted as by the unified limiter (unified-rate-limiter.ts): the user of the request comes from
 * resolveRequestUser, the resolver the routes use, so
 * - the allowance is the one of the database role (not the role claimed by the token),
 * - a token the routes refuse (revoked by a password change, deleted or locked user, forged) keeps no role's allowance
 *   and is counted by the client address with the anonymous limits,
 * - a failed user lookup is counted by the client address as well, and is never a 503 from the limiter,
 * - an authenticated user is counted by the user, wherever the requests come from.
 * rateLimiter.ts (login and refresh) never looks the user up: it counts by the client address (the last describe).
 * Real tokens and the real resolver; only the database is mocked. The default limits of the unified limiter are
 * ADMIN 1000 / USER 100 / anonymous 30 per minute.
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from 'vitest';
import { NextRequest } from 'next/server';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

// The limiters read the feature flag and the Redis URL when their module is evaluated. vitest runs with
// isolate: true (vitest.config.ts), so what is changed here does not leak into other files; afterAll restores it anyway.
const hoisted = vi.hoisted(() => {
  const saved = {
    flag: process.env['UNIFIED_RATE_LIMITING'],
    redis: process.env['REDIS_URL'],
  };
  process.env['UNIFIED_RATE_LIMITING'] = 'true';
  delete process.env['REDIS_URL']; // the in-memory limiter
  return { saved, findUnique: vi.fn() };
});
vi.stubEnv('JWT_SECRET', 'rate-limit-key-resolution-test-key-0123456789abcd');
vi.stubEnv('JWT_REFRESH_SECRET', undefined);

vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: hoisted.findUnique } },
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));

const base = {
  name: null,
  deletedAt: null,
  lockedUntil: null,
  passwordChangedAt: null as Date | null,
};
const USERS: Record<string, Record<string, unknown>> = {
  user: { ...base, id: 'user', email: 'user@example.invalid', role: 'USER' },
  user2: { ...base, id: 'user2', email: 'user2@example.invalid', role: 'USER' },
  admin: {
    ...base,
    id: 'admin',
    email: 'admin@example.invalid',
    role: 'ADMIN',
  },
  revoked: {
    ...base,
    id: 'revoked',
    email: 'revoked@example.invalid',
    role: 'ADMIN',
    passwordChangedAt: new Date(Date.now() + 60_000),
  },
  deleted: {
    ...base,
    id: 'deleted',
    email: 'deleted@example.invalid',
    role: 'ADMIN',
    deletedAt: new Date(Date.now() - 1000),
  },
  superAdmin: {
    ...base,
    id: 'superAdmin',
    email: 'super@example.invalid',
    role: 'SUPER_ADMIN',
  },
  locked: {
    ...base,
    id: 'locked',
    email: 'locked@example.invalid',
    role: 'ADMIN',
    lockedUntil: new Date(Date.now() + 60_000),
  },
};

type Limiter = (req: NextRequest) => Promise<Response | null>;
let auth: typeof import('@/app/api/_lib/auth');
const limiters: Array<[string, () => Promise<Limiter>]> = [];

beforeAll(async () => {
  vi.resetModules(); // drop modules another file cached with its own mocks / flag
  auth = await import('@/app/api/_lib/auth');
  const unified =
    await import('@/app/api/_lib/middleware/unified-rate-limiter');
  // A route with no anonymous allowance (the real one of this kind was removed with the legacy feature)
  unified.UNIFIED_RATE_LIMIT_CONFIGS['/api/test/strict'] = {
    windowMs: 60 * 1000,
    maxRequests: { ADMIN: 100, USER: 10, anonymous: 0 }, // no anonymous access
    message: 'Strict endpoint rate limit exceeded',
    priority: 'high',
  };
  const plain = await import('@/app/api/_lib/middleware/rateLimiter');
  limiters.push([
    'unifiedRateLimiter',
    async () => (req: NextRequest) => unified.unifiedRateLimiter(req),
  ]);
  limiters.push([
    'rateLimiter',
    async () => (req: NextRequest) => plain.rateLimiter(req),
  ]);
});
afterAll(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const [key, value] of [
    ['UNIFIED_RATE_LIMITING', hoisted.saved.flag],
    ['REDIS_URL', hoisted.saved.redis],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
beforeEach(() => {
  hoisted.findUnique.mockReset();
  hoisted.findUnique.mockImplementation(
    async ({ where }: { where: { id: string } }) => USERS[where.id] ?? null
  );
});

let seq = 0;
/** A fresh path and fresh addresses per test: every test starts with empty counters. */
function scenario() {
  const path = `/api/rl-key/${++seq}`;
  const ip = (n: number) => `203.0.113.${(seq * 7 + n) % 250}`;
  return { path, ip };
}
const token = (sub: string, role = 'ADMIN') =>
  auth.signAccessToken({ sub, email: `${sub}@example.invalid`, role });
const request = (
  path: string,
  ip: string,
  headers: Record<string, string> = {}
) =>
  new NextRequest(`http://localhost:33000${path}`, {
    headers: { 'x-ceviora-client-ip': ip, ...headers },
  });
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

/** n requests; the status of the last one (200 when the limiter let it through) and the worst status seen. */
async function drive(limiter: Limiter, make: () => NextRequest, n: number) {
  let last = 200;
  let worst = 200;
  for (let i = 0; i < n; i++) {
    const response = await limiter(make());
    last = response?.status ?? 200;
    worst = Math.max(worst, last);
  }
  return { last, worst };
}

describe('unifiedRateLimiter', () => {
  const limiter = async () =>
    (await limiters.find(([n]) => n === 'unifiedRateLimiter')![1]())!;

  it('counts an authenticated user with the allowance of the database role, not of the role in the token', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    // the token says ADMIN (1000 per minute), the database says USER (100)
    const make = () => request(path, ip(1), bearer(token('user', 'ADMIN')));
    expect((await drive(run, make, 100)).last).toBe(200);
    expect((await drive(run, make, 1)).last).toBe(429);
  });

  it('counts a database ADMIN with the ADMIN allowance', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    const make = () => request(path, ip(1), bearer(token('admin', 'USER')));
    expect((await drive(run, make, 101)).last).toBe(200); // past the USER allowance (100)
  });

  it('counts an authenticated user by the user, wherever the requests come from', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    await drive(run, () => request(path, ip(1), bearer(token('user'))), 100);
    // another address, same user: the same bucket, which is full
    expect(
      (await drive(run, () => request(path, ip(2), bearer(token('user'))), 1))
        .last
    ).toBe(429);
    // another user on the first address: a bucket of its own
    expect(
      (await drive(run, () => request(path, ip(1), bearer(token('user2'))), 1))
        .last
    ).toBe(200);
  });

  it('reads the dashboard cookie like the routes do', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    const make = () =>
      request(path, ip(1), { cookie: `access_token=${token('user')}` });
    expect((await drive(run, make, 100)).last).toBe(200);
    expect((await drive(run, make, 1)).last).toBe(429); // the USER allowance, not the anonymous 30 (which was passed)
  });

  it.each([
    ['revoked by a password change', 'revoked'],
    ['of a deleted user', 'deleted'],
    ['of a locked user', 'locked'],
  ])(
    'a token %s keeps no role allowance: it is counted by the client address with the anonymous limits',
    async (_label, who) => {
      const { path, ip } = scenario();
      const run = await limiter();
      const make = () => request(path, ip(1), bearer(token(who, 'ADMIN')));
      expect((await drive(run, make, 30)).last).toBe(200);
      expect((await drive(run, make, 1)).last).toBe(429); // 31st: anonymous (30), not ADMIN (1000)
      // the bucket is the address, not the user: another address starts empty
      expect(
        (
          await drive(
            run,
            () => request(path, ip(2), bearer(token(who, 'ADMIN'))),
            1
          )
        ).last
      ).toBe(200);
    }
  );

  it('counts a forged token and a request without a token by the client address (anonymous limits)', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    const forged = () => request(path, ip(1), bearer('not.a.token'));
    expect((await drive(run, forged, 30)).last).toBe(200);
    expect((await drive(run, forged, 1)).last).toBe(429);
    const none = () => request(path, ip(2));
    expect((await drive(run, none, 30)).last).toBe(200);
    expect((await drive(run, none, 1)).last).toBe(429);
  });

  it('counts by the client address when the user lookup fails, and never answers 503', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    hoisted.findUnique.mockRejectedValue(
      new Error('connection to server at "10.0.0.5" refused')
    );
    const make = () => request(path, ip(1), bearer(token('admin', 'ADMIN')));
    const first = await drive(run, make, 30);
    expect(first.worst).toBe(200); // no 503 (and no 500) from the limiter
    expect((await drive(run, make, 1)).last).toBe(429); // anonymous limits: not the ADMIN 1000 of the token
    // and the user is not locked into the address bucket once the database is back
    hoisted.findUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => USERS[where.id] ?? null
    );
    expect(
      (await drive(run, () => request(path, ip(2), bearer(token('admin'))), 31))
        .last
    ).toBe(200);
  });

  it('asks the database once per request when the route resolves the user as well (one lookup per Request)', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    const req = request(path, ip(1), bearer(token('user')));
    await run(req);
    const { resolveRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    await resolveRequestUser(req); // what the route does next with the same Request
    expect(hoisted.findUnique).toHaveBeenCalledTimes(1);
  });

  describe('login and refresh are always counted by the client address', () => {
    it('a valid token does not move /api/auth/login to the account: the 6th attempt from an address is 429', async () => {
      const { ip } = scenario();
      const run = await limiter();
      const make = (who: string, address: string) => () =>
        request('/api/auth/login', address, bearer(token(who, 'USER')));
      // 5 anonymous attempts per 15 minutes, with tokens of two different accounts from the same address
      expect((await drive(run, make('user', ip(1)), 3)).last).toBe(200);
      expect((await drive(run, make('user2', ip(1)), 2)).last).toBe(200);
      expect((await drive(run, make('user', ip(1)), 1)).last).toBe(429);
      expect((await drive(run, make('admin', ip(1)), 1)).last).toBe(429);
      // another address starts empty
      expect((await drive(run, make('user', ip(2)), 1)).last).toBe(200);
    });

    it('a valid token does not move /api/auth/refresh to the account: the 31st attempt from an address is 429', async () => {
      const { ip } = scenario();
      const run = await limiter();
      const make = (who: string, address: string) => () =>
        request('/api/auth/refresh', address, bearer(token(who, 'ADMIN')));
      expect((await drive(run, make('user', ip(1)), 15)).last).toBe(200);
      expect((await drive(run, make('admin', ip(1)), 15)).last).toBe(200);
      expect((await drive(run, make('admin', ip(1)), 1)).last).toBe(429);
      expect((await drive(run, make('user2', ip(1)), 1)).last).toBe(429);
      expect((await drive(run, make('user', ip(2)), 1)).last).toBe(200);
      expect(hoisted.findUnique).not.toHaveBeenCalled();
    });

    it('does not even look the user up', async () => {
      const { ip } = scenario();
      const run = await limiter();
      await run(request('/api/auth/login', ip(1), bearer(token('user'))));
      expect(hoisted.findUnique).not.toHaveBeenCalled();
    });
  });

  it('counts a SUPER_ADMIN with the ADMIN allowance', async () => {
    const { path, ip } = scenario();
    const run = await limiter();
    const make = () =>
      request(path, ip(1), bearer(token('superAdmin', 'USER')));
    // past the USER (100) and the anonymous (30) allowances: ADMIN is 1000
    expect((await drive(run, make, 101)).last).toBe(200);
  });
});

describe('unifiedRateLimiter on an endpoint without anonymous access (/api/test/strict)', () => {
  const run = async () =>
    (await limiters.find(([n]) => n === 'unifiedRateLimiter')![1]())!;

  it('admits a SUPER_ADMIN with the ADMIN allowance (100), not the anonymous 0', async () => {
    const { ip } = scenario();
    const limiter = await run();
    const make = () =>
      request('/api/test/strict', ip(1), bearer(token('superAdmin', 'USER')));
    expect((await drive(limiter, make, 100)).last).toBe(200);
    expect((await drive(limiter, make, 1)).last).toBe(429);
  });
});

// T-A (TPA, decision 01a24544): with the 401 and the pass for a failed lookup removed (#367 SEC-2), a limit of 0 is a
// limit like any other: the first anonymous request is a 429, and a failed user lookup is not let through either.
describe('unifiedRateLimiter with an anonymous limit of 0 (/api/test/strict)', () => {
  const unified = async () =>
    (await limiters.find(([n]) => n === 'unifiedRateLimiter')![1]())!;

  it('answers 429 to the first request without a valid identity, not 200 or 401', async () => {
    const { ip } = scenario();
    const limiter = await unified();
    expect(
      (await drive(limiter, () => request('/api/test/strict', ip(2)), 1)).last
    ).toBe(429);
    expect(
      (
        await drive(
          limiter,
          () => request('/api/test/strict', ip(3), bearer(token('revoked'))),
          1
        )
      ).last
    ).toBe(429);
  });

  it('answers 429 when the user lookup failed, even with an admin token (no pass to the route)', async () => {
    const { ip } = scenario();
    const limiter = await unified();
    hoisted.findUnique.mockRejectedValue(new Error('db down'));
    const response = await limiter(
      request('/api/test/strict', ip(4), bearer(token('admin')))
    );
    expect(response?.status).toBe(429);
  });
});

// T-B (TPA, decision 01a24544): the unified limiter counts an anonymous IPv6 client by its /64 (ADR-0027); before,
// only the removed unifiedRateLimitService.check pinned this.
describe('unifiedRateLimiter counts an anonymous IPv6 client by its /64', () => {
  it('30 addresses of one /64 share the anonymous allowance, the 31st is refused, another /64 is not', async () => {
    const { path } = scenario();
    const limiter = (await limiters.find(
      ([n]) => n === 'unifiedRateLimiter'
    )![1]())!;
    const net = `2001:db8:${seq.toString(16)}`;
    for (let i = 1; i <= 30; i++) {
      expect(
        (await limiter(request(path, `${net}:1::${i.toString(16)}`)))?.status ??
          200
      ).toBe(200);
    }
    expect((await limiter(request(path, `${net}:1::ff`)))?.status).toBe(429);
    expect((await limiter(request(path, `${net}:2::1`)))?.status ?? 200).toBe(
      200
    );
  });
});

// rateLimiter.ts serves login and refresh only. It counts every request by the client address with the `anonymous`
// limit, whatever token comes with it, and never looks the user up (#405 TDA-2).
describe('rateLimiter counts by the client address only', () => {
  const run = async () =>
    (await limiters.find(([n]) => n === 'rateLimiter')![1]())!;

  it.each([
    ['USER', 'user'],
    ['ADMIN', 'admin'],
  ])(
    'a valid %s token on another path gets the anonymous limit: the 31st request is 429 (limit 30, policy anonymous)',
    async (_role, who) => {
      const { path, ip } = scenario();
      const limiter = await run();
      const make = () => request(path, ip(1), bearer(token(who, 'ADMIN')));
      expect((await drive(limiter, make, 30)).worst).toBe(200);
      const refused = await limiter(make());
      expect(refused?.status).toBe(429);
      expect(refused?.headers.get('X-RateLimit-Limit')).toBe('30');
      expect((await refused?.json()).policy).toBe('anonymous');
      expect(hoisted.findUnique).not.toHaveBeenCalled();
    }
  );

  it('the same user on another address starts empty; another user on the same address is refused', async () => {
    const { path, ip } = scenario();
    const limiter = await run();
    await drive(limiter, () => request(path, ip(1), bearer(token('user'))), 30);
    expect(
      (
        await drive(
          limiter,
          () => request(path, ip(2), bearer(token('user'))),
          1
        )
      ).last
    ).toBe(200);
    expect(
      (
        await drive(
          limiter,
          () => request(path, ip(1), bearer(token('user2'))),
          1
        )
      ).last
    ).toBe(429);
  });

  it.each([
    ['/api/auth/login', 5],
    ['/api/auth/refresh', 30],
  ])(
    'a valid token does not move %s to the account: %i attempts from an address pass with two accounts, the next is 429 for either',
    async (path, max) => {
      const { ip } = scenario();
      const limiter = await run();
      const make = (who: string, address: string) => () =>
        request(path, address, bearer(token(who, 'USER')));
      const first = Math.ceil(max / 2);
      expect((await drive(limiter, make('user', ip(1)), first)).worst).toBe(
        200
      );
      expect(
        (await drive(limiter, make('user2', ip(1)), max - first)).worst
      ).toBe(200);
      expect((await drive(limiter, make('user', ip(1)), 1)).last).toBe(429);
      expect((await drive(limiter, make('admin', ip(1)), 1)).last).toBe(429);
      expect((await drive(limiter, make('user', ip(2)), 1)).last).toBe(200);
      expect(hoisted.findUnique).not.toHaveBeenCalled();
    }
  );

  it('does not even look the user up, and a failing database changes nothing (never a 503)', async () => {
    const { path, ip } = scenario();
    const limiter = await run();
    hoisted.findUnique.mockRejectedValue(new Error('db down'));
    const make = () => request(path, ip(1), bearer(token('admin')));
    expect((await drive(limiter, make, 30)).worst).toBe(200);
    expect((await drive(limiter, make, 1)).last).toBe(429);
    await limiter(request('/api/auth/login', ip(2), bearer(token('user'))));
    expect(hoisted.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/auth/login', 5],
    ['/api/auth/refresh', 30],
  ])(
    'an ADMIN token on %s gets the anonymous limit of %i: the next is 429 with that limit and the anonymous policy',
    async (path, max) => {
      const { ip } = scenario();
      const limiter = await run();
      const make = () => request(path, ip(1), bearer(token('admin', 'ADMIN')));
      expect((await drive(limiter, make, max)).worst).toBe(200);
      const refused = await limiter(make());
      expect(refused?.status).toBe(429);
      expect(refused?.headers.get('X-RateLimit-Limit')).toBe(String(max));
      expect(refused?.headers.get('X-RateLimit-Policy')).toBe('anonymous');
    }
  );
});
