// @vitest-environment node
/**
 * Login stores the device label only (ADR-0027): the vocabulary label in `userAgent`, never the raw header, `ipAddress`
 * stays null, and a refresh does not change it. Real login route, real rows, against PostgreSQL.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/login-device-label.db.test.ts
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

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const PASSWORD = 'Device-Label-Pw-123!x';
const CHROME_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

describe.skipIf(!url)('login stores a device label (PostgreSQL)', () => {
  let db: PrismaClient;
  let loginRoute: { POST: (r: NextRequest) => Promise<Response> };
  let refreshRoute: { POST: (r: NextRequest) => Promise<Response> };
  let userId: string;
  let email: string;
  let seq = 0;

  const login = async (userAgent?: string) => {
    jar.written.length = 0;
    const headers: Record<string, string> = {
      host: 'localhost:33000',
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      'x-ceviora-client-ip': `203.0.113.${(++seq % 250) + 1}`,
    };
    if (userAgent !== undefined) headers['user-agent'] = userAgent;
    const res = await loginRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/login', {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, password: PASSWORD }),
      })
    );
    expect(res.status).toBe(200);
    return jar.written.find(w => w.name.endsWith('refresh_token') && w.value)
      ?.value;
  };
  const refresh = async (token: string, userAgent: string) => {
    jar.incoming.clear();
    jar.written.length = 0;
    jar.incoming.set('refresh_token', token);
    const res = await refreshRoute.POST(
      new NextRequest('http://localhost:33000/api/auth/refresh', {
        method: 'POST',
        headers: {
          host: 'localhost:33000',
          'content-type': 'application/json',
          'sec-fetch-site': 'same-origin',
          'user-agent': userAgent,
          'x-ceviora-client-ip': `203.0.113.${(++seq % 250) + 1}`,
        },
        body: '{}',
      })
    );
    expect(res.status).toBe(200);
    return jar.written.find(w => w.name.endsWith('refresh_token') && w.value)!
      .value;
  };
  const stored = async () => {
    const rows = await db.session.findMany({
      where: { userId },
      select: { userAgent: true, ipAddress: true },
    });
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    loginRoute = await import('@/app/api/auth/login/route');
    refreshRoute = await import('@/app/api/auth/refresh/route');
    const { PasswordService } = await import('@/app/lib/auth/password');
    email = `devicelabel-${Date.now()}@example.test`;
    userId = (
      await db.user.create({
        data: {
          email,
          passwordHash: await PasswordService.hashPassword(PASSWORD),
          name: 'devicelabel',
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
    await db.session.deleteMany({ where: { userId } });
    await db.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });
  });

  it('stores the label, not the raw header, and leaves ipAddress null', async () => {
    await login(CHROME_MAC);
    expect(await stored()).toEqual({
      userAgent: 'Chrome · macOS',
      ipAddress: null,
    });
  });

  it('stores null without a header or with an unknown one', async () => {
    await login();
    expect((await stored()).userAgent).toBeNull();
    await db.session.deleteMany({ where: { userId } });
    await login('SomethingElse/1.0');
    expect((await stored()).userAgent).toBeNull();
  });

  it.each([
    ['8 KB of filler', 'A'.repeat(8192)],
    ['a script', '<script>alert(1)</script> Chrome/1 Windows'],
    ['a look-alike label', 'Chrome · macOS<img src=x>'],
  ])('keeps attacker text out of the column: %s', async (_n, attack) => {
    await login(attack);
    const { userAgent, ipAddress } = await stored();
    expect(ipAddress).toBeNull();
    expect(
      userAgent === null || /^[A-Za-z]+( · [A-Za-z]+)?$/.test(userAgent)
    ).toBe(true);
    expect(userAgent ?? '').not.toContain('<');
  });

  it('a refresh never writes the label, whatever header it carries', async () => {
    let token = (await login(CHROME_MAC))!;
    token = await refresh(token, '<script>alert(1)</script>');
    await refresh(
      token,
      'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0'
    );
    expect(await stored()).toEqual({
      userAgent: 'Chrome · macOS',
      ipAddress: null,
    });
  });

  describe('createSession, the last guard before the column', () => {
    it('stores a vocabulary label as it is and null for anything else', async () => {
      const store = await import('@/app/api/_lib/auth/session-store');
      const read = async (label: string | null) => {
        const { id } = await store.createSession(
          userId,
          new Date(),
          process.env,
          undefined,
          label
        );
        return (await db.session.findUniqueOrThrow({ where: { id } }))
          .userAgent;
      };
      expect(await read('Chrome · macOS')).toBe('Chrome · macOS');
      expect(await read('<script>alert(1)</script>')).toBeNull();
      expect(await read('Chrome · macOS<script>')).toBeNull();
      expect(await read(null)).toBeNull();
    });
  });
});
