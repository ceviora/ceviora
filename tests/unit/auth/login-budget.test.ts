/**
 * The login route's budget of concurrent password checks and the answers that must not tell whether an account exists:
 * over the budget, an account that exists and one that does not get the same 503 + Retry-After and no bcrypt runs; the
 * room comes back after a success, a failure and an exception; a busy connection pool gives the same 503 to a wrong
 * password on a live account and to a missing or deleted one.
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import { passwordChecksInFlight } from '@/app/lib/auth/password-check-budget';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  compare: vi.fn(),
  spend: vi.fn(),
  recordFailedLogin: vi.fn(),
  createSession: vi.fn(),
  rateLimiter: vi.fn(async () => null),
}));
vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: mocks.findUnique } },
}));
vi.mock('bcryptjs', () => ({ default: { compare: mocks.compare } }));
vi.mock('@/app/api/_lib/auth/session-store', () => ({
  isLoginLocked: () => false,
  recordFailedLogin: mocks.recordFailedLogin,
  createSessionIfHashUnchanged: mocks.createSession,
}));
vi.mock('@/app/api/_lib/middleware/rateLimiter', () => ({
  rateLimiter: mocks.rateLimiter,
}));
vi.mock('@/app/api/_lib/auth', () => ({
  setAuthCookies: vi.fn(),
  signWebSocketToken: vi.fn(() => 'ws'),
}));
vi.mock('@/app/lib/auth/password', () => ({
  PasswordService: { spendPasswordCheck: mocks.spend },
}));

const live = {
  id: 'u1',
  email: 'a@example.test',
  name: 'A',
  role: 'USER',
  passwordHash: 'h',
  lockedUntil: null,
  deletedAt: null,
  teamMembers: [],
};
const poolTimeout = () => new Error('timeout exceeded when trying to connect');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const post = async (email = 'a@example.test') => {
  const { POST } = await import('@/app/api/auth/login/route');
  const res = await POST(
    new NextRequest('http://localhost:33000/api/auth/login', {
      method: 'POST',
      headers: {
        host: 'localhost:33000',
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ email, password: 'typed' }),
    })
  );
  return {
    status: res.status,
    retryAfter: res.headers.get('retry-after'),
    body: (await res.json()) as unknown,
  };
};

const hold = () => {
  let release!: (value?: unknown) => void;
  const held = new Promise(r => (release = r));
  return { release, held };
};

describe('login: budget of concurrent password checks', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('LOGIN_PASSWORD_CHECK_CONCURRENCY', '1');
    mocks.findUnique.mockResolvedValue(live);
    mocks.recordFailedLogin.mockResolvedValue({
      failedLoginAttempts: 1,
      lockedUntil: null,
      lockedNow: false,
    });
  });

  it('over the budget every login gets the same 503 before the rate limiter and the database, and no bcrypt starts', async () => {
    const h = hold();
    mocks.compare.mockReturnValueOnce(h.held);
    const first = post(); // takes the only place and waits in bcrypt
    await vi.waitFor(() => expect(passwordChecksInFlight()).toBe(1));

    mocks.compare.mockClear();
    mocks.rateLimiter.mockClear();
    mocks.findUnique.mockClear();
    const existing = await post();
    mocks.findUnique.mockResolvedValue(null);
    const missing = await post('nobody@example.test');
    mocks.findUnique.mockResolvedValue({ ...live, deletedAt: new Date() });
    const deleted = await post();

    expect(existing.status).toBe(503);
    expect(existing.retryAfter).toMatch(/^\d+$/);
    expect(existing.body).toStrictEqual({
      error: 'Service temporarily unavailable',
      code: 'LOGIN_BUSY',
    });
    expect(missing).toStrictEqual(existing);
    expect(deleted).toStrictEqual(existing);
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.spend).not.toHaveBeenCalled();
    expect(mocks.recordFailedLogin).not.toHaveBeenCalled();

    h.release(false);
    expect((await first).status).toBe(401);
    expect(passwordChecksInFlight()).toBe(0);
  });

  it('a login that passed the early check and then finds the budget full gets the same 503, whether the account exists or not, and no bcrypt starts', async () => {
    // two logins pass the early check (the budget is free) and wait in their user lookup
    const lookupA = hold();
    const lookupB = hold();
    mocks.findUnique
      .mockReturnValueOnce(lookupA.held)
      .mockReturnValueOnce(lookupB.held);
    const early = post();
    const earlyMissing = post('nobody@example.test');
    await vi.waitFor(() => expect(mocks.findUnique).toHaveBeenCalledTimes(2));

    // a third one fills the only place with a comparison that does not end
    const bcrypt = hold();
    mocks.compare.mockReturnValueOnce(bcrypt.held);
    const filler = post();
    await vi.waitFor(() => expect(passwordChecksInFlight()).toBe(1));

    mocks.compare.mockClear();
    mocks.recordFailedLogin.mockClear();
    lookupA.release(live);
    lookupB.release(null);
    const existing = await early;
    const missing = await earlyMissing;
    expect(existing.status).toBe(503);
    expect(existing.body).toStrictEqual({
      error: 'Service temporarily unavailable',
      code: 'LOGIN_BUSY',
    });
    expect(existing.retryAfter).toMatch(/^\d+$/);
    expect(missing).toStrictEqual(existing);
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(mocks.spend).not.toHaveBeenCalled();
    expect(mocks.recordFailedLogin).not.toHaveBeenCalled();

    bcrypt.release(false);
    expect((await filler).status).toBe(401);
    expect(passwordChecksInFlight()).toBe(0);
  });

  it('counts each refusal in ceviora_auth_login_busy_total', async () => {
    const read = async () =>
      (
        await metricsRegistry
          .getSingleMetric('ceviora_auth_login_busy_total')!
          .get()
      ).values[0]!.value;
    const h = hold();
    mocks.compare.mockReturnValueOnce(h.held);
    const first = post();
    await vi.waitFor(() => expect(passwordChecksInFlight()).toBe(1));
    const before = await read();
    await post();
    await post();
    expect(await read()).toBe(before + 2);
    h.release(false);
    await first;
  });

  it('the place is taken around the comparison only: a login waiting for its user lookup does not hold one', async () => {
    const lookup = hold();
    mocks.findUnique.mockReturnValueOnce(lookup.held);
    const slow = post(); // stays in findUnique
    await vi.waitFor(() => expect(mocks.findUnique).toHaveBeenCalledTimes(1));
    expect(passwordChecksInFlight()).toBe(0);
    mocks.compare.mockResolvedValueOnce(false);
    expect((await post()).status).toBe(401); // the only place is free for it
    expect(mocks.compare).toHaveBeenCalledTimes(1);
    mocks.compare.mockResolvedValueOnce(false);
    lookup.release(live);
    expect((await slow).status).toBe(401);
  });

  it('with a place free, an account that is locked answers 423 before any comparison', async () => {
    mocks.findUnique.mockResolvedValue({
      ...live,
      lockedUntil: new Date(Date.now() + 60_000),
    });
    const res = await post();
    expect(res.status).toBe(423);
    expect(mocks.compare).not.toHaveBeenCalled();
    expect(passwordChecksInFlight()).toBe(0);
  });

  it('the place is free again after a wrong password, a right one, and a bcrypt that throws', async () => {
    mocks.compare.mockResolvedValueOnce(false);
    expect((await post()).status).toBe(401);
    expect(passwordChecksInFlight()).toBe(0);

    mocks.compare.mockResolvedValueOnce(true);
    mocks.createSession.mockResolvedValueOnce({ id: 's1' });
    expect((await post()).status).toBe(200);
    expect(passwordChecksInFlight()).toBe(0);

    mocks.compare.mockRejectedValueOnce(new Error('bcrypt broke'));
    expect((await post()).status).toBe(401);
    expect(passwordChecksInFlight()).toBe(0);

    mocks.compare.mockResolvedValueOnce(false);
    expect((await post()).status).toBe(401);
    expect(mocks.compare).toHaveBeenCalledTimes(4);
  });

  it('the place is free again after the check of a missing account, also when it throws', async () => {
    mocks.findUnique.mockResolvedValue(null);
    expect((await post()).status).toBe(401);
    expect(passwordChecksInFlight()).toBe(0);
    mocks.spend.mockRejectedValueOnce(new Error('hash failed'));
    expect((await post()).status).toBe(500);
    expect(passwordChecksInFlight()).toBe(0);
    expect((await post()).status).toBe(401);
  });

  it('a user lookup that fails does not take a place', async () => {
    mocks.findUnique.mockRejectedValueOnce(poolTimeout());
    expect((await post()).status).toBe(503);
    expect(passwordChecksInFlight()).toBe(0);
  });
});

describe('login: a busy pool does not tell whether the account exists', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    mocks.findUnique.mockResolvedValue(live);
    mocks.compare.mockResolvedValue(false);
  });

  it('a wrong password on a live account, a missing account and a deleted one get the same 503 when the failure write cannot get a connection', async () => {
    mocks.recordFailedLogin.mockRejectedValue(poolTimeout());
    const wrong = await post();
    mocks.findUnique.mockResolvedValue(null);
    const missing = await post('nobody@example.test');
    mocks.findUnique.mockResolvedValue({ ...live, deletedAt: new Date() });
    const deleted = await post();
    expect(wrong.status).toBe(503);
    expect(wrong.body).toStrictEqual({
      error: 'Service temporarily unavailable',
      code: 'DB_TIMEOUT',
    });
    expect(missing).toStrictEqual(wrong);
    expect(deleted).toStrictEqual(wrong);
  });

  it('a missing or deleted account makes the failure write too, on an id that is no account, and a wrong password on a live one writes its own', async () => {
    mocks.recordFailedLogin.mockResolvedValue({
      failedLoginAttempts: 0,
      lockedUntil: null,
      lockedNow: false,
    });
    mocks.findUnique.mockResolvedValue(null);
    const missing = await post('nobody@example.test');
    mocks.findUnique.mockResolvedValue({ ...live, deletedAt: new Date() });
    const deleted = await post();
    expect(missing.status).toBe(401);
    expect(missing.body).toStrictEqual({ error: 'Invalid credentials' });
    expect(deleted).toStrictEqual(missing);
    const ids = mocks.recordFailedLogin.mock.calls.map(c => c[0] as string);
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      expect(id).toMatch(UUID);
      expect(id).not.toBe(live.id);
    }
    expect(ids[0]).not.toBe(ids[1]);
    mocks.findUnique.mockResolvedValue(live);
    expect((await post()).status).toBe(401);
    expect(mocks.recordFailedLogin.mock.calls[2]![0]).toBe(live.id);
  });

  it('a failure write of a missing account that fails for another reason is still a 401', async () => {
    mocks.findUnique.mockResolvedValue(null);
    mocks.recordFailedLogin.mockRejectedValue(new TypeError('not a timeout'));
    const res = await post('nobody@example.test');
    expect(res.status).toBe(401);
    expect(res.body).toStrictEqual({ error: 'Invalid credentials' });
  });
});
