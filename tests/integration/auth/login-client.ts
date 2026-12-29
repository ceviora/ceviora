/**
 * One user of a real database, with the real login and refresh routes, for the tests of what ends a session. The test
 * file replaces `next/headers` with the cookie jar it passes here (`vi.mock` belongs to the file that is tested); every
 * module of the app is imported here after that, so that the replacement is in place.
 */
import { NextRequest } from 'next/server';
import { expect } from 'vitest';

export interface CookieJar {
  incoming: Map<string, string>;
  written: { name: string; value: string }[];
}

export async function loginClient(jar: CookieJar, url: string, name: string) {
  process.env['DATABASE_URL'] = url;
  const { createPrismaClient } = await import('@/lib/prisma-client');
  const { PasswordService } = await import('@/app/lib/auth/password');
  const { resolveUserFromToken } =
    await import('@/app/api/_lib/auth/user-resolution');
  const { authenticateSocketToken } =
    await import('@/app/lib/auth/socket-handshake');
  const post = {
    login: (await import('@/app/api/auth/login/route')).POST,
    refresh: (await import('@/app/api/auth/refresh/route')).POST,
  };
  const db = createPrismaClient({}, { connectionString: url, max: 5 });
  const email = `${name}-${Date.now()}@example.test`;
  const right = `${name}-right-input-1`;
  const { id: userId } = await db.user.create({
    data: {
      email,
      name,
      role: 'ADMIN',
      passwordHash: await PasswordService.hashPassword(right),
    },
  });
  let seq = 0;

  const send = async (route: 'login' | 'refresh', body: object) => {
    jar.written.length = 0;
    const res = await post[route](
      new NextRequest(`http://localhost:33000/api/auth/${route}`, {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          // an address of its own each time: the limiter per address is not what is tested
          'x-ceviora-client-ip': `198.51.100.${(++seq % 250) + 1}`,
        },
        body: JSON.stringify(body),
      })
    );
    return res.status;
  };
  const written = (cookie: string) =>
    jar.written.find(w => w.name.endsWith(cookie) && w.value)!.value;

  return {
    db,
    email,
    userId,
    resolveUserFromToken,
    authenticateSocketToken,
    login: (password = right) => send('login', { email, password }),
    signIn: async () => {
      expect(await send('login', { email, password: right })).toBe(200);
      return {
        access: written('access_token'),
        refresh: written('refresh_token'),
      };
    },
    refresh: (token: string) => {
      jar.incoming.clear();
      jar.incoming.set('refresh_token', token);
      return send('refresh', {});
    },
    /** The user as created: no failed logins, no lock, no cut-off of access tokens */
    reset: () =>
      db.user.update({
        where: { id: userId },
        data: {
          failedLoginAttempts: 0,
          lockedUntil: null,
          tokensValidAfter: null,
        },
      }),
    close: async () => {
      await db.session.deleteMany({ where: { userId } });
      await db.auditLog.deleteMany({ where: { userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.$disconnect();
    },
  };
}

export type LoginClient = Awaited<ReturnType<typeof loginClient>>;
