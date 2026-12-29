// @vitest-environment node
/**
 * Failed logins lock the account for new logins only (ADR-0027): against a real PostgreSQL, with the real login and
 * refresh routes and real tokens. Only `next/headers` is replaced (a cookie jar) and Redis is absent.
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
import { loginClient, type LoginClient } from './login-client';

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

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const WRONG = 'login-lock-wrong-input-1';
const MINUTE = 60_000;

describe.skipIf(!url)('sessions of an account that failed logins lock', () => {
  let user: LoginClient;
  beforeAll(async () => {
    user = await loginClient(jar, url!, 'login-lock');
  });
  afterAll(() => user?.close());
  beforeEach(() => user.reset());
  const lock = (failedLoginAttempts: number, left: number) =>
    user.db.user.update({
      where: { id: user.userId },
      data: { failedLoginAttempts, lockedUntil: new Date(Date.now() + left) },
    });

  it('five wrong passwords refuse every new login and leave the session working', async () => {
    const session = await user.signIn();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push(await user.login(WRONG));
    expect(statuses).toEqual([401, 401, 401, 401, 423]);
    expect(await user.login()).toBe(423);

    expect((await user.resolveUserFromToken(session.access)).ok).toBe(true);
    expect((await user.authenticateSocketToken(session.access)).ok).toBe(true);
    expect(await user.refresh(session.refresh)).toBe(200);
  });

  it('so does one wrong password once such a lock has run out', async () => {
    const session = await user.signIn();
    await lock(5, -MINUTE);
    expect(await user.login(WRONG)).toBe(423);
    expect((await user.resolveUserFromToken(session.access)).ok).toBe(true);
    expect(await user.refresh(session.refresh)).toBe(200);
  });

  it("an operator's lock refuses the session, also on an account with failed logins", async () => {
    const session = await user.signIn();
    for (const [count, left] of [
      [0, 5 * MINUTE],
      [9, 60 * MINUTE],
    ] as const) {
      await lock(count, left);
      expect(await user.resolveUserFromToken(session.access)).toMatchObject({
        ok: false,
        reason: 'user-locked',
      });
      expect(await user.refresh(session.refresh)).toBe(423);
    }
  });
});
