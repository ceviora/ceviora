// @vitest-environment node
/**
 * The SQL of "Stopping an account" (docs/docker.md) does what the document says: against a real PostgreSQL, with the real
 * login and refresh routes and real tokens. Only `next/headers` is replaced (a cookie jar) and Redis is absent.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** The two blocks of the document (stop, allow again), each as its UPDATE statements for the address given */
const documented = (doc: string, email: string) => {
  const text = readFileSync(join(process.cwd(), 'docs', doc), 'utf8');
  return [...text.matchAll(/```sql\n([\s\S]*?)```/g)]
    .map(m => m[1]!)
    .filter(block => block.includes('"lockedUntil"'))
    .map(block =>
      block
        .replaceAll('person@example.com', email)
        .split(';')
        .map(statement => statement.trim())
        .filter(statement => statement.startsWith('UPDATE'))
    );
};

describe.skipIf(!url)('stopping an account with the documented SQL', () => {
  let user: LoginClient;
  beforeAll(async () => {
    user = await loginClient(jar, url!, 'stop-account');
  });
  afterAll(() => user?.close());
  beforeEach(() => user.reset());
  /** Runs the statements in one transaction, in a session whose time zone is not UTC. The rows each one changed. */
  const run = (statements: string[]) =>
    user.db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL TIME ZONE 'Asia/Tokyo'");
      const changed: number[] = [];
      for (const statement of statements)
        changed.push(await tx.$executeRawUnsafe(statement));
      return changed;
    });
  const row = () =>
    user.db.user.findUniqueOrThrow({ where: { id: user.userId } });
  const isNow = (date: Date | null) =>
    expect(Math.abs(Date.now() - date!.getTime())).toBeLessThan(60_000);

  it.each(['docker.md', 'docker.ja.md'])(
    'the SQL of %s ends the sessions and refuses new logins until it is undone',
    async doc => {
      const session = await user.signIn();
      expect((await user.resolveUserFromToken(session.access)).ok).toBe(true);
      await user.db.user.update({
        where: { id: user.userId },
        data: { failedLoginAttempts: 9 },
      });
      const [stop, allow, ...rest] = documented(doc, user.email);
      expect(rest).toEqual([]);

      expect(await run(stop!)).toEqual([1, expect.any(Number)]);
      const stopped = await row();
      expect(stopped.failedLoginAttempts).toBe(0);
      isNow(stopped.tokensValidAfter);
      const sessions = await user.db.session.findMany({
        where: { userId: user.userId },
        orderBy: { createdAt: 'desc' },
      });
      expect(sessions.every(s => !s.isActive && s.revokedAt)).toBe(true);
      isNow(sessions[0]!.revokedAt);
      expect((await user.resolveUserFromToken(session.access)).ok).toBe(false);
      expect((await user.authenticateSocketToken(session.access)).ok).toBe(
        false
      );
      expect(await user.refresh(session.refresh)).toBe(401);
      expect(await user.login()).toBe(423);

      // allowed again: the cut-off moves on, the old session stays ended, and a new login works
      await user.db.user.update({
        where: { id: user.userId },
        data: { tokensValidAfter: null },
      });
      expect(await run(allow!)).toEqual([1]);
      const allowed = await row();
      expect(allowed.lockedUntil).toBeNull();
      isNow(allowed.tokensValidAfter);
      expect((await user.resolveUserFromToken(session.access)).ok).toBe(false);
      expect(await user.refresh(session.refresh)).toBe(401);
      expect(await user.login()).toBe(200);
    }
  );
});
