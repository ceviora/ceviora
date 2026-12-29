/**
 * The password change and the bcrypt threads (ADR-0027 section 3): an unavailable hasher is a 503 + Retry-After that
 * counts no failed attempt and leaves the hash alone; a password of megabytes is a 400 before any bcrypt; a change has
 * a cap of its own (and one change at a time per user), so a signed-in user cannot fill the queue that the logins use.
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  clearPasswordHasher,
  comparePassword,
  PasswordHasherUnavailableError,
  registerPasswordHasher,
} from '@/app/lib/auth/password-hasher';
import { passwordChangesInFlight } from '@/app/lib/auth/password-change-budget';

vi.stubEnv('REDIS_URL', '');

const store = vi.hoisted(() => ({
  audit: [] as Array<{ action: string; resourceId: string; details: string }>,
  userUpdate: vi.fn(),
}));
vi.mock('@/app/lib/prisma', () => {
  const prisma = {
    auditLog: {
      create: vi.fn(
        async ({ data }: { data: (typeof store.audit)[number] }) => {
          store.audit.push(data);
        }
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { action: string; resourceId: string } }) =>
          store.audit
            .filter(
              r =>
                r.action === where.action && r.resourceId === where.resourceId
            )
            .at(-1) ?? null
      ),
    },
    session: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    user: {
      findUnique: vi.fn(async () => ({
        passwordHash: '$2b$12$' + 'a'.repeat(53),
        passwordChangedAt: null,
      })),
      update: store.userUpdate,
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});
vi.mock('@/app/lib/services/audit', () => ({
  AuditService: { logSecurityEvent: vi.fn(), log: vi.fn() },
}));
vi.mock('@/app/lib/auth/rbac', () => ({
  createProtectedHandler:
    (handler: (req: NextRequest, ctx: unknown) => Promise<Response>) =>
    (req: NextRequest, ctx: unknown) => {
      (req as unknown as { user: unknown }).user = {
        id: req.headers.get('x-test-user') ?? 'u1',
      };
      return handler(req, ctx);
    },
}));
vi.mock('@/app/lib/auth/socket-identity', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/lib/auth/socket-identity')>()),
  disconnectUserSockets: vi.fn(),
}));

const post = (
  currentPassword = 'Old-Password-123!x',
  newPassword = 'New-Password-456@y',
  userId = 'u1'
) =>
  new NextRequest('http://localhost:33000/api/user/profile', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
    headers: { 'content-type': 'application/json', 'x-test-user': userId },
  });

describe('a password change with a password over the limit', () => {
  const compare = vi.fn();
  const hash = vi.fn();
  beforeEach(() => {
    compare.mockReset().mockResolvedValue(true);
    hash.mockReset();
    store.audit.length = 0;
    registerPasswordHasher({ compare, hash });
  });
  afterEach(() => clearPasswordHasher());

  it('a 10 MB current password is a 400 and the hasher is never called', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post('p'.repeat(10 * 1024 * 1024)), {});
    expect(res.status).toBe(400);
    expect(compare).not.toHaveBeenCalled();
    expect(hash).not.toHaveBeenCalled();
    expect(store.userUpdate).not.toHaveBeenCalled();
  });

  it('a new password over the limit is a 400 too', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post('Old-Password-123!x', 'N1!'.repeat(400)), {});
    expect(res.status).toBe(400);
    expect(compare).not.toHaveBeenCalled();
  });
});

describe('the cap on password changes at once', () => {
  afterEach(() => {
    clearPasswordHasher();
    vi.unstubAllEnvs();
  });

  it('with the cap full, a further change gets 503 + Retry-After without asking the hasher, and a login comparison is still accepted', async () => {
    vi.stubEnv('PASSWORD_CHANGE_CONCURRENCY', '1');
    let release!: (value: boolean) => void;
    const held = new Promise<boolean>(r => (release = r));
    const compare = vi.fn().mockReturnValueOnce(held).mockResolvedValue(true);
    registerPasswordHasher({ compare, hash: vi.fn() });
    store.userUpdate.mockReset();
    store.audit.length = 0;

    const { POST } = await import('@/app/api/user/profile/route');
    const first = POST(post('Old-Password-123!x'), {});
    await vi.waitFor(() => expect(passwordChangesInFlight()).toBe(1));
    expect(compare).toHaveBeenCalledTimes(1);

    const refused = await POST(post('Old-Password-123!x'), {});
    expect(refused.status).toBe(503);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(compare).toHaveBeenCalledTimes(1); // no thread was asked for it
    expect(store.audit.filter(r => r.action === 'FAILED_LOGIN')).toEqual([]);

    // the logins use the same hasher and are not held by the change's cap
    expect(await comparePassword('typed', 'h')).toBe(true);

    release(false);
    expect((await first).status).toBe(400); // the held comparison said "no match"
    expect(passwordChangesInFlight()).toBe(0);
  });
});

describe('an unavailable password hasher', () => {
  beforeEach(() => {
    store.audit.length = 0;
    store.userUpdate.mockReset();
    registerPasswordHasher({
      compare: () =>
        Promise.reject(new PasswordHasherUnavailableError('queue-full')),
      hash: () =>
        Promise.reject(new PasswordHasherUnavailableError('queue-full')),
    });
  });
  afterEach(() => clearPasswordHasher());

  it('answers 503 with Retry-After, never writes the hash, and is not counted as a failed attempt (more than 5 in a row never lock)', async () => {
    const { POST } = await import('@/app/api/user/profile/route');
    for (let i = 0; i < 7; i++) {
      const res = await POST(post(), {});
      expect(res.status).toBe(503);
      expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    }
    expect(store.userUpdate).not.toHaveBeenCalled();
    expect(
      store.audit.filter(
        r => r.action === 'FAILED_LOGIN' || r.action === 'PASSWORD_CHANGED'
      )
    ).toEqual([]);
  });
});

describe('one change at a time per user', () => {
  afterEach(() => {
    clearPasswordHasher();
    vi.unstubAllEnvs();
  });

  it('a second concurrent change by the same user gets 503 before the global cap or a thread; another user passes', async () => {
    vi.stubEnv('PASSWORD_CHANGE_CONCURRENCY', '4');
    let release!: (value: boolean) => void;
    const held = new Promise<boolean>(r => (release = r));
    const compare = vi.fn().mockReturnValueOnce(held).mockResolvedValue(false);
    registerPasswordHasher({ compare, hash: vi.fn() });
    store.userUpdate.mockReset();
    store.audit.length = 0;

    const { POST } = await import('@/app/api/user/profile/route');
    const first = POST(post(undefined, undefined, 'alice'), {});
    await vi.waitFor(() => expect(passwordChangesInFlight()).toBe(1));

    const same = await POST(post(undefined, undefined, 'alice'), {});
    expect(same.status).toBe(503);
    expect(Number(same.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(passwordChangesInFlight()).toBe(1); // the refused one took no place of the global cap

    const other = await POST(post(undefined, undefined, 'bob'), {});
    expect(other.status).toBe(400); // it ran: the comparison said "no match"
    expect(compare).toHaveBeenCalledTimes(2);

    release(false);
    expect((await first).status).toBe(400);
    expect(passwordChangesInFlight()).toBe(0);
    // alice can change again once her first change ended
    expect((await POST(post(undefined, undefined, 'alice'), {})).status).toBe(
      400
    );
  });
});

describe('the error answers of the profile routes are not mixed up', () => {
  beforeEach(() => {
    store.userUpdate.mockReset();
    registerPasswordHasher({
      compare: vi.fn().mockRejectedValue(new Error('broken hash')),
      hash: vi.fn(),
    });
  });
  afterEach(() => clearPasswordHasher());

  it('a failed profile update (PATCH) is "Failed to update profile", not a password change failure', async () => {
    const { logger } = await import('@/app/lib/monitoring/logger');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    store.userUpdate.mockRejectedValueOnce(new Error('db down'));
    const { PATCH } = await import('@/app/api/user/profile/route');
    const res = await PATCH(
      new NextRequest('http://localhost:33000/api/user/profile', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'New Name' }),
        headers: { 'content-type': 'application/json', 'x-test-user': 'u1' },
      }),
      {}
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to update profile' });
    const messages = error.mock.calls.map(c => c[0]);
    expect(messages).toContain('Failed to update profile:');
    expect(messages).not.toContain('Failed to change password:');
    error.mockRestore();
  });

  it('a failed password change (POST) that is not a hasher outage is "Failed to change password"', async () => {
    const { logger } = await import('@/app/lib/monitoring/logger');
    const error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post(), {});
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to change password' });
    expect(error.mock.calls.map(c => c[0])).toContain(
      'Failed to change password:'
    );
    expect(store.userUpdate).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
