// @vitest-environment node
/**
 * A password change that commits while a login is checking the password with bcrypt: the login fails (401) and no
 * session survives the change, against a real PostgreSQL: the real login route, real rows. Only `next/headers` and
 * the moment after bcrypt are replaced.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/login-password-race.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';

markClientIpHeadersTrusted();

const jar = vi.hoisted(() => ({
  incoming: new Map<string, string>(),
  written: [] as { name: string; value: string }[],
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      jar.incoming.has(name) ? { value: jar.incoming.get(name)! } : undefined,
    set: (name: string, value: string) => {
      jar.written.push({ name, value });
    },
  }),
}));
vi.mock('@/lib/config/redis.config', async importOriginal => ({
  ...(await importOriginal<object>()),
  createRedisClient: () => {
    throw new Error('no redis in this test');
  },
}));
const after = vi.hoisted(() => ({
  hook: null as null | (() => Promise<void>),
  // called when bcrypt has answered, before the transaction of the login starts
  onCompared: null as null | (() => void),
  // wait for the next second after the session was created
  crossSecond: false,
}));
// Runs inside the password change's transaction, after the user update and before the sessions are revoked
const between = vi.hoisted(() => ({
  hook: null as null | (() => Promise<void>),
}));
vi.mock('@/app/api/_lib/auth/session-store', async importOriginal => {
  const real =
    await importOriginal<typeof import('@/app/api/_lib/auth/session-store')>();
  return {
    ...real,
    revokeAllSessions: async (
      ...args: Parameters<typeof real.revokeAllSessions>
    ) => {
      const hook = between.hook;
      between.hook = null;
      if (hook) await hook();
      return real.revokeAllSessions(...args);
    },
    createSessionIfHashUnchanged: async (
      ...args: Parameters<typeof real.createSessionIfHashUnchanged>
    ) => {
      const session = await real.createSessionIfHashUnchanged(...args);
      if (after.crossSecond)
        await new Promise(r => setTimeout(r, 1010 - (Date.now() % 1000)));
      return session;
    },
  };
});
vi.mock('bcryptjs', async importOriginal => {
  const real = await importOriginal<typeof import('bcryptjs')>();
  const compare = async (...args: Parameters<typeof real.compare>) => {
    const ok = await real.compare(...args);
    after.onCompared?.();
    const hook = after.hook;
    after.hook = null;
    if (hook) await hook();
    return ok;
  };
  return { ...real, compare, default: { ...real, compare } };
});

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const LOGIN_INPUT = 'Old-Pw-123!x-race';

describe.skipIf(!url)('login against a password change (PostgreSQL)', () => {
  let db: PrismaClient;
  let loginRoute: { POST: (r: NextRequest) => Promise<Response> };
  let storePassword: (id: string, hash: string) => Promise<void>;

  const stamp = `${Date.now()}`;
  let userId: string;
  let hash: string;
  let email: string;
  let seq = 0;
  const login = async (password: string) => {
    jar.written.length = 0;
    const res = await loginRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/login', {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          'x-ceviora-client-ip': `198.51.100.${(++seq % 250) + 1}`,
        },
        body: JSON.stringify({ email, password }),
      })
    );
    const body = (await res.json()) as { wsToken?: string };
    return {
      status: res.status,
      wsToken: body.wsToken,
      access: jar.written.find(w => w.name.endsWith('access_token') && w.value)
        ?.value,
    };
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    loginRoute = await import('@/app/api/auth/login/route');
    const { PasswordService } = await import('@/app/lib/auth/password');
    storePassword = (
      PasswordService as unknown as {
        storePassword: (id: string, hash: string) => Promise<void>;
      }
    ).storePassword.bind(PasswordService);
    email = `loginrace-${stamp}@example.test`;
    hash = await PasswordService.hashPassword(LOGIN_INPUT);
    userId = (
      await db.user.create({
        data: {
          email,
          passwordHash: hash,
          name: 'loginrace',
          role: 'ADMIN',
        },
      })
    ).id;
  });

  afterAll(async () => {
    if (db) {
      await db.session.deleteMany({ where: { userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.$disconnect();
    }
  });

  beforeEach(async () => {
    after.hook = null;
    after.onCompared = null;
    after.crossSecond = false;
    between.hook = null;
    await db.session.deleteMany({ where: { userId } });
    await db.user.update({
      where: { id: userId },
      data: { passwordHash: hash, failedLoginAttempts: 0, lockedUntil: null },
    });
  });

  it('a password change that commits between the check and the session is a 401 and leaves no live session', async () => {
    after.hook = () => storePassword(userId, 'a-different-hash');
    const res = await login(LOGIN_INPUT);
    expect(res.status).toBe(401);
    expect(res.access ?? '').toBe('');
    expect(await db.session.count({ where: { userId, revokedAt: null } })).toBe(
      0
    );
  });

  it('without a change in between, the login works and creates one live session', async () => {
    const res = await login(LOGIN_INPUT);
    expect(res.status).toBe(200);
    expect(res.access).toBeTruthy();
    expect(await db.session.count({ where: { userId, revokedAt: null } })).toBe(
      1
    );
  });

  it('a login that starts while a password change is in progress waits for it and fails, even though the old hash is still readable', async () => {
    let loggingIn: ReturnType<typeof login> | null = null;
    let compared!: () => void;
    const comparedP = new Promise<void>(r => (compared = r));
    after.onCompared = compared;
    between.hook = async () => {
      // the change has updated the user row and not committed: the login passes bcrypt against the old hash, then
      // must wait for the change instead of reading the old hash and creating a session
      loggingIn = login(LOGIN_INPUT);
      await comparedP;
      await new Promise(r => setTimeout(r, 200));
    };
    await storePassword(userId, 'a-different-hash');
    const res = await loggingIn!;
    expect(res.status).toBe(401);
    expect(res.access ?? '').toBe('');
    expect(await db.session.count({ where: { userId, revokedAt: null } })).toBe(
      0
    );
  });

  it('the websocket token carries the iat of the access token, also when the login crosses a second', async () => {
    after.crossSecond = true;
    const res = await login(LOGIN_INPUT);
    expect(res.status).toBe(200);
    const iat = (t: string) => (jwt.decode(t) as { iat: number }).iat;
    expect(iat(res.wsToken!)).toBe(iat(res.access!));
  });

  // Every login that reaches bcrypt's answer waits there until `count` of them have, then they all go on together
  const barrier = (count: number) => {
    let arrived = 0;
    let release!: () => void;
    const everyone = new Promise<void>(r => (release = r));
    const arrive = async () => {
      after.hook = arrive;
      if (++arrived === count) release();
      await everyone;
    };
    after.hook = arrive;
    return { arrived: () => arrived };
  };
  const attempt = async (password: string) => {
    const res = await loginRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/login', {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          'x-ceviora-client-ip': `198.51.100.${(++seq % 250) + 1}`,
        },
        body: JSON.stringify({ email, password }),
      })
    );
    return {
      status: res.status,
      body: (await res.json()) as {
        attemptsRemaining?: number;
        error?: string;
        lockedUntil?: string;
        retryAfterMinutes?: number;
      },
    };
  };
  const WRONG_INPUT = 'Wrong-Pw-123!x-race';

  it.each([2, 5])(
    '%i logins of the same user with the right password all succeed and each leaves one live session',
    async count => {
      // every login waits until all of them have finished bcrypt, then they enter the transaction together
      const gate = barrier(count);
      const results = await Promise.all(
        Array.from({ length: count }, () => login(LOGIN_INPUT))
      );
      expect(gate.arrived()).toBe(count);
      expect(results.map(r => r.status)).toEqual(Array(count).fill(200));
      expect(
        await db.session.count({ where: { userId, revokedAt: null } })
      ).toBe(count);
    }
  );

  it('a successful login clears the failed attempts and the lock, and records the time', async () => {
    const before = new Date();
    await db.user.update({
      where: { id: userId },
      data: {
        failedLoginAttempts: 3,
        lockedUntil: new Date(Date.now() - 60_000),
        lastLoginAt: null,
      },
    });
    const res = await login(LOGIN_INPUT);
    expect(res.status).toBe(200);
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.failedLoginAttempts).toBe(0);
    expect(row.lockedUntil).toBeNull();
    expect(row.lastLoginAt).not.toBeNull();
    expect(row.lastLoginAt!.getTime()).toBeGreaterThanOrEqual(
      before.getTime() - 1000
    );
  });

  it('a login that starts while a password change is in progress waits on the row lock (seen in pg_stat_activity), then fails', async () => {
    let loggingIn: ReturnType<typeof login> | null = null;
    let compared!: () => void;
    const comparedP = new Promise<void>(r => (compared = r));
    after.onCompared = compared;
    let sawLockWait = false;
    between.hook = async () => {
      loggingIn = login(LOGIN_INPUT);
      await comparedP;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const rows = await db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*)::bigint AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`;
        if (Number(rows[0]?.n ?? 0) > 0) {
          sawLockWait = true;
          break;
        }
        await new Promise(r => setTimeout(r, 20));
      }
    };
    await storePassword(userId, 'a-different-hash');
    const res = await loggingIn!;
    expect(sawLockWait).toBe(true);
    expect(res.status).toBe(401);
    expect(res.access ?? '').toBe('');
    expect(await db.session.count({ where: { userId, revokedAt: null } })).toBe(
      0
    );
  });

  it('wrong passwords sent in parallel to one account are all counted', async () => {
    const count = 4;
    const gate = barrier(count);
    const results = await Promise.all(
      Array.from({ length: count }, () => login(WRONG_INPUT))
    );
    expect(gate.arrived()).toBe(count);
    expect(results.map(r => r.status)).toEqual(Array(count).fill(401));
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.failedLoginAttempts).toBe(count);
    expect(row.lockedUntil).toBeNull();
  });

  it('seven wrong passwords in parallel are all counted and the ones past the limit get a 423', async () => {
    const count = 7;
    const gate = barrier(count);
    const results = await Promise.all(
      Array.from({ length: count }, () => attempt(WRONG_INPUT))
    );
    expect(gate.arrived()).toBe(count);
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.failedLoginAttempts).toBe(count);
    expect(row.lockedUntil).not.toBeNull();
    expect(results.filter(r => r.status === 401)).toHaveLength(4);
    expect(results.filter(r => r.status === 423)).toHaveLength(3);
    for (const r of results.filter(r => r.status === 401))
      expect(r.body).toStrictEqual({ error: 'Invalid credentials' });
  });

  it('the fifth wrong password locks the account with a 423', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++)
      statuses.push((await login(WRONG_INPUT)).status);
    expect(statuses).toEqual([401, 401, 401, 401, 423]);
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.failedLoginAttempts).toBe(5);
    expect(row.lockedUntil).not.toBeNull();
  });

  it('a correct login that passed bcrypt before the account was locked gets a 423 and no session, and the account lock is not extended', async () => {
    let compared!: () => void;
    const comparedP = new Promise<void>(r => (compared = r));
    after.onCompared = compared;
    let letGo!: () => void;
    const held = new Promise<void>(r => (letGo = r));
    after.hook = () => held;
    const correct = attempt(LOGIN_INPUT);
    await comparedP;
    for (let i = 0; i < 5; i++) await attempt(WRONG_INPUT);
    const locked = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(locked.lockedUntil).not.toBeNull();
    letGo();
    const res = await correct;
    expect(res.status).toBe(423);
    expect(await db.session.count({ where: { userId, revokedAt: null } })).toBe(
      0
    );
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.lockedUntil?.getTime()).toBe(locked.lockedUntil!.getTime());
    // it went on as a wrong password: counted, and the account lock in force is not extended
    expect(row.failedLoginAttempts).toBe(6);
  });

  it('a correct login and a wrong one that both passed bcrypt before the account was locked get the same 423', async () => {
    let arrivedCount = 0;
    let allArrived!: () => void;
    const everyone = new Promise<void>(r => (allArrived = r));
    let letGo!: () => void;
    const held = new Promise<void>(r => (letGo = r));
    const arrive = async () => {
      after.hook = arrive;
      if (++arrivedCount === 2) allArrived();
      await held;
    };
    after.hook = arrive;
    const correct = attempt(LOGIN_INPUT);
    const wrong = attempt(WRONG_INPUT);
    await everyone;
    after.hook = null;
    for (let i = 0; i < 5; i++) await attempt(WRONG_INPUT);
    letGo();
    const [a, b] = await Promise.all([correct, wrong]);
    expect(a.status).toBe(423);
    expect(b.status).toBe(423);
    expect(a.body.error).toBe(b.body.error);
    expect(a.body.lockedUntil).toBe(b.body.lockedUntil);
    expect(
      Math.abs(
        (a.body.retryAfterMinutes ?? 0) - (b.body.retryAfterMinutes ?? 0)
      )
    ).toBeLessThanOrEqual(1);
    expect(await db.session.count({ where: { userId, revokedAt: null } })).toBe(
      0
    );
  });

  it('whichever of the fifth wrong password and a correct login comes first, the lock, the count and the sessions stay consistent (the order is not fixed)', async () => {
    for (let i = 0; i < 4; i++) await attempt(WRONG_INPUT);
    let compared!: () => void;
    const comparedP = new Promise<void>(r => (compared = r));
    after.onCompared = compared;
    let letGo!: () => void;
    const held = new Promise<void>(r => (letGo = r));
    after.hook = () => held;
    const correct = attempt(LOGIN_INPUT);
    await comparedP;
    after.onCompared = null;
    const [fifth, res] = await Promise.all([
      attempt(WRONG_INPUT),
      (async () => {
        letGo();
        return correct;
      })(),
    ]);
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    const live = await db.session.count({ where: { userId, revokedAt: null } });
    if (res.status === 200) {
      // the login came first: it cleared the count, and the fifth wrong password is the first of a new run
      expect(live).toBe(1);
      expect(fifth.status).toBe(401);
      expect(row.failedLoginAttempts).toBe(1);
      expect(row.lockedUntil).toBeNull();
    } else {
      // the wrong password came first and locked the account: no session, the lock stays and is not extended, and the
      // correct login is counted as a failure too
      expect(fifth.status).toBe(423);
      expect(res.status).toBe(423);
      expect(live).toBe(0);
      expect(row.failedLoginAttempts).toBe(6);
      expect(row.lockedUntil).not.toBeNull();
    }
  });

  const post = async (address: string, input: string) => {
    const res = await loginRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/login', {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          'x-ceviora-client-ip': `198.51.100.${(++seq % 250) + 1}`,
        },
        body: JSON.stringify({ email: address, password: input }),
      })
    );
    return { status: res.status, body: (await res.json()) as unknown };
  };

  it('an email with no account, a deleted account and a wrong password get the same 401 body, and each spends one bcrypt comparison', async () => {
    let compared = 0;
    after.onCompared = () => {
      compared++;
    };
    const deletedEmail = `loginrace-deleted-${stamp}@example.test`;
    const deleted = await db.user.create({
      data: {
        email: deletedEmail,
        passwordHash: hash,
        name: 'loginrace-deleted',
        role: 'ADMIN',
        deletedAt: new Date(),
      },
    });
    try {
      const missing = await post(`nobody-${stamp}@example.test`, WRONG_INPUT);
      expect(compared).toBe(1);
      const gone = await post(deletedEmail, LOGIN_INPUT);
      expect(compared).toBe(2);
      const wrong = await post(email, WRONG_INPUT);
      expect(compared).toBe(3);
      for (const r of [missing, gone, wrong]) {
        expect(r.status).toBe(401);
        expect(r.body).toStrictEqual({ error: 'Invalid credentials' });
      }
      // a second request for a missing account reuses the same comparison hash: still one comparison each
      await post(`nobody-${stamp}@example.test`, WRONG_INPUT);
      expect(compared).toBe(4);
    } finally {
      await db.user.deleteMany({ where: { id: deleted.id } });
    }
  });

  it('a wrong password on an account whose lock has run out locks it again (423, a later lockedUntil, the count goes on)', async () => {
    const before = Date.now();
    await db.user.update({
      where: { id: userId },
      data: {
        failedLoginAttempts: 5,
        lockedUntil: new Date(before - 60_000),
      },
    });
    const res = await attempt(WRONG_INPUT);
    expect(res.status).toBe(423);
    const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
    expect(row.failedLoginAttempts).toBe(6);
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(before);
  });

  describe('recordFailedLogin', () => {
    const limits = { maxAttempts: 5, lockoutMs: 15 * 60_000 };
    let record: typeof import('@/app/api/_lib/auth/session-store').recordFailedLogin;
    beforeAll(async () => {
      record = (await import('@/app/api/_lib/auth/session-store'))
        .recordFailedLogin;
    });

    it('reports the failure that sets the lock, and not the ones that find it in force', async () => {
      await db.user.update({
        where: { id: userId },
        data: { failedLoginAttempts: 4 },
      });
      const now = new Date();
      const first = await record(userId, now, limits);
      expect(first.failedLoginAttempts).toBe(5);
      expect(first.lockedNow).toBe(true);
      expect(first.lockedUntil!.getTime()).toBe(now.getTime() + 15 * 60_000);
      const later = await record(
        userId,
        new Date(now.getTime() + 1000),
        limits
      );
      expect(later.failedLoginAttempts).toBe(6);
      expect(later.lockedNow).toBe(false);
      expect(later.lockedUntil!.getTime()).toBe(first.lockedUntil!.getTime());
    });

    it('reports a lock set again after the previous one ran out', async () => {
      const now = new Date();
      await db.user.update({
        where: { id: userId },
        data: {
          failedLoginAttempts: 5,
          lockedUntil: new Date(now.getTime() - 60_000),
        },
      });
      const again = await record(userId, now, limits);
      expect(again.lockedNow).toBe(true);
      expect(again.failedLoginAttempts).toBe(6);
    });

    it('is not a lock below the limit, and not one for a row that does not exist', async () => {
      const below = await record(userId, new Date(), limits);
      expect(below).toMatchObject({
        failedLoginAttempts: 1,
        lockedUntil: null,
        lockedNow: false,
      });
      expect(
        await record('00000000-0000-4000-8000-000000000000', new Date(), limits)
      ).toStrictEqual({
        failedLoginAttempts: 0,
        lockedUntil: null,
        lockedNow: false,
      });
    });
  });

  it('a wrong password and a right one that both wait on the user row while the fifth failure is due end in the same 423, with no session and the count at 6', async () => {
    await db.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: 4 },
    });
    let release!: () => void;
    const held = new Promise<void>(r => (release = r));
    let holding!: () => void;
    const holdingP = new Promise<void>(r => (holding = r));
    const holder = db.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
        holding();
        await held;
      },
      { timeout: 60_000, maxWait: 10_000 }
    );
    const waitForLockWaits = async (atLeast: number) => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const rows = await db.$queryRaw<{ n: bigint }[]>`
          SELECT count(*)::bigint AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`;
        if (Number(rows[0]?.n ?? 0) >= atLeast) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error(`fewer than ${atLeast} sessions waiting on a lock`);
    };
    try {
      await holdingP;
      const wrong = attempt(WRONG_INPUT);
      await waitForLockWaits(1);
      const right = attempt(LOGIN_INPUT);
      await waitForLockWaits(2);
      release();
      await holder;
      const [w, r] = await Promise.all([wrong, right]);
      expect(w.status).toBe(423);
      expect(r.status).toBe(423);
      expect(
        await db.session.count({ where: { userId, revokedAt: null } })
      ).toBe(0);
      const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
      expect(row.failedLoginAttempts).toBe(6);
      expect(row.lockedUntil).not.toBeNull();
    } finally {
      release();
      await holder.catch(() => undefined);
    }
  });
});
