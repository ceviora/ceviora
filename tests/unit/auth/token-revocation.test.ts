/**
 * PTL-4: server-side revocation of access tokens. The user's passwordChangedAt is the "valid after" time: a token
 * issued (iat) at or before it is rejected, so a password change ends every earlier session. Real tokens; only
 * the database is mocked. DELETE /api/user/sessions used to answer 200 and mail "sessions revoked" without revoking
 * anything (then 501); it now revokes every Session row of the caller (ADR-0027).
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { NextRequest } from 'next/server';

const SECRET = 'token-revocation-test-key-0123456789abcdef0123456';
vi.stubEnv('JWT_SECRET', SECRET);

const db = vi.hoisted(() => ({
  passwordChangedAt: null as Date | null,
  findUnique: vi.fn(),
  sessionUpdateMany: vi.fn(),
  userUpdate: vi.fn(),
  userUpdateMany: vi.fn(),
}));

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: db.findUnique,
      update: db.userUpdate,
      updateMany: db.userUpdateMany,
    },
    session: {
      findMany: vi.fn(async () => []),
      updateMany: db.sessionUpdateMany,
      findFirst: vi.fn(async () => null),
    },
    $transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        session: {
          updateMany: db.sessionUpdateMany,
          findFirst: vi.fn(async () => null),
        },
        user: { updateMany: db.userUpdateMany },
        $queryRaw: vi.fn(async () => []),
      }),
  },
}));
const audit = vi.hoisted(() => ({ logSecurityEvent: vi.fn(), log: vi.fn() }));
vi.mock('@/app/lib/services/audit', () => ({ AuditService: audit }));
vi.mock('@/app/lib/auth/rbac', () => ({
  createProtectedHandler:
    (handler: (req: NextRequest, ctx: unknown) => Promise<Response>) =>
    (req: NextRequest, ctx: unknown) => {
      (req as unknown as { user: unknown }).user = {
        id: 'u1',
        email: 'u1@example.invalid',
      };
      return handler(req, ctx);
    },
}));
const sockets = vi.hoisted(() => ({ disconnectUserSockets: vi.fn() }));
vi.mock('@/app/lib/auth/socket-identity', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/lib/auth/socket-identity')>()),
  disconnectUserSockets: sockets.disconnectUserSockets,
}));
vi.mock('@/app/lib/auth/accountLockout', () => ({
  getAccountLockout: () => ({
    isLocked: vi.fn(async () => ({ isLocked: false })),
    recordFailedAttempt: vi.fn(),
    clearLockout: vi.fn(),
  }),
}));
const changePassword = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/auth/password', () => ({
  PasswordService: {
    changePassword: changePassword,
    checkPasswordExpiry: vi.fn(async () => ({ expired: false })),
  },
}));

type RequestAuth = typeof import('@/app/api/_lib/auth/request-auth');
let ra: RequestAuth;
beforeAll(async () => {
  ra = await import('@/app/api/_lib/auth/request-auth');
});

const NOW = Math.floor(Date.now() / 1000);
const tokenIssuedAt = (iat: number | undefined) =>
  jwt.sign(
    iat === undefined
      ? { sub: 'u1', email: 'u1@example.invalid' }
      : { sub: 'u1', email: 'u1@example.invalid', iat },
    SECRET,
    {
      algorithm: 'HS256',
      expiresIn: '15m',
      issuer: 'ceviora',
      audience: 'ceviora-users',
    }
  );

beforeEach(() => {
  vi.clearAllMocks();
  db.passwordChangedAt = null;
  db.findUnique.mockImplementation(async () => ({
    id: 'u1',
    email: 'u1@example.invalid',
    role: 'USER',
    name: null,
    deletedAt: null,
    lockedUntil: null,
    passwordChangedAt: db.passwordChangedAt,
  }));
});

describe('resolveUserFromToken: iat against passwordChangedAt', () => {
  it('rejects a token issued before the password change', async () => {
    db.passwordChangedAt = new Date((NOW - 60) * 1000);
    expect(await ra.resolveUserFromToken(tokenIssuedAt(NOW - 120))).toEqual({
      ok: false,
      reason: 'token-revoked',
    });
  });

  it('rejects a token issued in the same second as the change (fail closed)', async () => {
    db.passwordChangedAt = new Date((NOW - 60) * 1000 + 500);
    expect(await ra.resolveUserFromToken(tokenIssuedAt(NOW - 60))).toEqual({
      ok: false,
      reason: 'token-revoked',
    });
  });

  it('accepts a token issued after the password change', async () => {
    db.passwordChangedAt = new Date((NOW - 60) * 1000 + 500);
    const result = await ra.resolveUserFromToken(tokenIssuedAt(NOW - 59));
    expect(result.ok).toBe(true);
  });

  it('accepts any valid token when the password was never changed', async () => {
    expect((await ra.resolveUserFromToken(tokenIssuedAt(NOW - 600))).ok).toBe(
      true
    );
  });

  it('rejects a token without iat once passwordChangedAt is set', async () => {
    db.passwordChangedAt = new Date((NOW - 3600) * 1000);
    const noIat = jwt.sign({ sub: 'u1', email: 'u1@example.invalid' }, SECRET, {
      algorithm: 'HS256',
      expiresIn: '15m',
      issuer: 'ceviora',
      audience: 'ceviora-users',
      noTimestamp: true,
    });
    expect(await ra.resolveUserFromToken(noIat)).toEqual({
      ok: false,
      reason: 'token-revoked',
    });
  });

  it('a token signed by signAccessToken right after a change older than a second is accepted', async () => {
    const { signAccessToken } = await import('@/app/api/_lib/auth');
    db.passwordChangedAt = new Date(Date.now() - 5000);
    const token = signAccessToken({
      sub: 'u1',
      email: 'u1@example.invalid',
      role: 'USER',
    });
    expect((await ra.resolveUserFromToken(token as string)).ok).toBe(true);
  });

  it('answers 401 for a revoked token', () => {
    expect(ra.resolutionFailureStatus('token-revoked')).toBe(401);
  });

  it('isIssuedBeforeRevocation: boundaries', () => {
    const at = new Date(1_000_000_000_500);
    expect(ra.isIssuedBeforeRevocation(1_000_000_000, at)).toBe(true);
    expect(ra.isIssuedBeforeRevocation(1_000_000_001, at)).toBe(false);
    expect(ra.isIssuedBeforeRevocation(undefined, at)).toBe(true);
    expect(ra.isIssuedBeforeRevocation('1000000009', at)).toBe(true);
    expect(ra.isIssuedBeforeRevocation(undefined, null)).toBe(false);
  });

  it('SEC-6: a token whose iat is more than 60 s in the future is an invalid token', async () => {
    expect(await ra.resolveUserFromToken(tokenIssuedAt(NOW + 3600))).toEqual({
      ok: false,
      reason: 'invalid-token',
    });
    expect(await ra.resolveUserFromToken(tokenIssuedAt(NOW + 120))).toEqual({
      ok: false,
      reason: 'invalid-token',
    });
  });

  it('SEC-6: a small skew (within 60 s) is tolerated', async () => {
    expect((await ra.resolveUserFromToken(tokenIssuedAt(NOW + 30))).ok).toBe(
      true
    );
  });
});

describe('requests', () => {
  it('a revoked Bearer token is 401 through requireRequestUser, a newer one passes', async () => {
    db.passwordChangedAt = new Date((NOW - 60) * 1000);
    const call = (token: string) =>
      ra.requireRequestUser(
        new NextRequest('http://localhost:33000/api/x', {
          headers: {
            authorization: `Bearer ${token}`,
            host: 'localhost:33000',
          },
        })
      );
    const revoked = await call(tokenIssuedAt(NOW - 300));
    expect(revoked.response?.status).toBe(401);
    const fresh = await call(tokenIssuedAt(NOW - 30));
    expect(fresh.user?.id).toBe('u1');
  });
});

describe('/api/user/sessions', () => {
  const req = (method: string) =>
    new NextRequest('http://localhost:33000/api/user/sessions', { method });

  it('DELETE /api/user/sessions revokes every session of the caller, closes the sockets and drops the cookies', async () => {
    db.sessionUpdateMany.mockResolvedValueOnce({ count: 3 });
    const { DELETE } = await import('@/app/api/user/sessions/route');
    const res = await DELETE(req('DELETE'), {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ revoked: 3 });
    expect(db.sessionUpdateMany).toHaveBeenCalledTimes(1);
    expect(db.sessionUpdateMany.mock.calls[0]![0]).toMatchObject({
      where: { userId: 'u1', revokedAt: null },
      data: { isActive: false },
    });
    expect(sockets.disconnectUserSockets).toHaveBeenCalledWith('u1');
    const cleared = res.headers.getSetCookie();
    expect(cleared.filter(c => /Max-Age=0/i.test(c))).toHaveLength(4);
    expect(db.userUpdate).not.toHaveBeenCalled();
  });

  it("DELETE /api/user/sessions/[sessionId] revokes the caller's own row only (the where carries the user)", async () => {
    db.sessionUpdateMany.mockResolvedValueOnce({ count: 1 });
    const { DELETE } =
      await import('@/app/api/user/sessions/[sessionId]/route');
    const id = '0b9f9d3e-6d0a-4f43-9c43-1c7c0c2f6a11';
    const res = await DELETE(req('DELETE'), {
      params: Promise.resolve({ sessionId: id }),
    });
    expect(res.status).toBe(200);
    expect(db.sessionUpdateMany.mock.calls.at(-1)![0]).toMatchObject({
      where: { id, userId: 'u1', revokedAt: null },
      data: { isActive: false },
    });
    expect(audit.logSecurityEvent).not.toHaveBeenCalled();
  });

  it("DELETE /api/user/sessions/[sessionId]: a row that is not the caller's (nothing updated) and a malformed id are 404", async () => {
    const { DELETE } =
      await import('@/app/api/user/sessions/[sessionId]/route');
    db.sessionUpdateMany.mockResolvedValueOnce({ count: 0 });
    const other = await DELETE(req('DELETE'), {
      params: Promise.resolve({
        sessionId: '1c9f9d3e-6d0a-4f43-9c43-1c7c0c2f6a11',
      }),
    });
    expect(other.status).toBe(404);
    db.sessionUpdateMany.mockClear();
    const bad = await DELETE(req('DELETE'), {
      params: Promise.resolve({ sessionId: 's1' }),
    });
    expect(bad.status).toBe(404);
    expect(db.sessionUpdateMany).not.toHaveBeenCalled();
  });

  describe('tokensValidAfter (access tokens issued so far end with the sign-out)', () => {
    const revokedAtOf = () =>
      db.sessionUpdateMany.mock.calls.at(-1)![0].data.revokedAt as Date;

    it('DELETE /api/user/sessions writes it once, for the caller, with the revokedAt of the sessions', async () => {
      db.userUpdateMany.mockClear();
      db.sessionUpdateMany.mockResolvedValueOnce({ count: 2 });
      const { DELETE } = await import('@/app/api/user/sessions/route');
      expect((await DELETE(req('DELETE'), {})).status).toBe(200);
      expect(db.userUpdateMany).toHaveBeenCalledTimes(1);
      const arg = db.userUpdateMany.mock.calls[0]![0];
      expect(arg.where.id).toBe('u1');
      expect(arg.data).toEqual({ tokensValidAfter: revokedAtOf() });
    });

    it('DELETE /api/user/sessions/[sessionId] writes it once when a row was revoked', async () => {
      db.userUpdateMany.mockClear();
      db.sessionUpdateMany.mockResolvedValueOnce({ count: 1 });
      const { DELETE } =
        await import('@/app/api/user/sessions/[sessionId]/route');
      const res = await DELETE(req('DELETE'), {
        params: Promise.resolve({
          sessionId: '2b9f9d3e-6d0a-4f43-9c43-1c7c0c2f6a11',
        }),
      });
      expect(res.status).toBe(200);
      expect(db.userUpdateMany).toHaveBeenCalledTimes(1);
      const arg = db.userUpdateMany.mock.calls[0]![0];
      expect(arg.where.id).toBe('u1');
      expect(arg.data).toEqual({ tokensValidAfter: revokedAtOf() });
    });

    it('is not written when no row was revoked (404)', async () => {
      db.userUpdateMany.mockClear();
      db.sessionUpdateMany.mockResolvedValueOnce({ count: 0 });
      const { DELETE } =
        await import('@/app/api/user/sessions/[sessionId]/route');
      const res = await DELETE(req('DELETE'), {
        params: Promise.resolve({
          sessionId: '3b9f9d3e-6d0a-4f43-9c43-1c7c0c2f6a11',
        }),
      });
      expect(res.status).toBe(404);
      expect(db.userUpdateMany).not.toHaveBeenCalled();
    });
  });
});

describe('password change', () => {
  const post = () =>
    new NextRequest('http://localhost:33000/api/user/profile', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: 'Old-password-1!',
        newPassword: 'New-password-2@xyz',
        confirmPassword: 'New-password-2@xyz',
      }),
      headers: { 'content-type': 'application/json' },
    });

  it('tells the caller to sign in again and drops the cookies', async () => {
    changePassword.mockResolvedValue({ success: true });
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post(), {});
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reauthRequired).toBe(true);
    expect(sockets.disconnectUserSockets).toHaveBeenCalledWith('u1');
    const cookies = res.headers.getSetCookie().join('\n');
    expect(cookies).toMatch(/access_token=;/);
    expect(cookies).toMatch(/refresh_token=;/);
  });

  it('in production expires the __Host- and the plain names (Secure, Max-Age=0, Path=/, no Domain on __Host-)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      changePassword.mockResolvedValue({ success: true });
      const { POST } = await import('@/app/api/user/profile/route');
      const res = await POST(post(), {});
      const set = res.headers.getSetCookie();
      const names = set.map(c => c.split('=')[0]).sort();
      expect(names).toEqual([
        '__Host-access_token',
        '__Host-refresh_token',
        'access_token',
        'refresh_token',
      ]);
      for (const c of set.filter(c => c.startsWith('__Host-'))) {
        expect(c).toMatch(/;\s*Secure/i);
        expect(c).toMatch(/Max-Age=0/i);
        expect(c).toMatch(/Path=\//i);
        expect(c).not.toMatch(/Domain=/i);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the cookies when the change failed', async () => {
    changePassword.mockResolvedValue({
      success: false,
      errors: ['Current password is incorrect'],
    });
    const { POST } = await import('@/app/api/user/profile/route');
    const res = await POST(post(), {});
    expect(res.status).toBe(400);
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(sockets.disconnectUserSockets).not.toHaveBeenCalled();
  });
});

describe('requireRequestUser answers 401 for a revoked token', () => {
  it('returns 401 like any invalid token (not 503, and a body that does not reveal the revocation)', async () => {
    db.passwordChangedAt = new Date((NOW - 60) * 1000);
    const { requireRequestUser } =
      await import('@/app/api/_lib/auth/request-auth');
    const result = await requireRequestUser(
      new NextRequest('http://localhost/api/x', {
        headers: { authorization: `Bearer ${tokenIssuedAt(NOW - 120)}` },
      })
    );
    expect(result.response?.status).toBe(401);
    expect(await result.response?.json()).toEqual({ error: 'Unauthorized' });
  });
});
