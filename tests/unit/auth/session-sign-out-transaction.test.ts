/**
 * The sign-out writes go through the transaction client only (CRO-3 of the #288 audit): `tx` is a different object from
 * `prisma`, and the shared client must not be touched. Also the cut-off rule (`max(now, latest lastActivity)`), the lock
 * order (user before session, the same as storePassword) and the socket disconnect for a session that is not this browser's.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    order: [] as string[],
    prismaSessionUpdateMany: fn(),
    prismaUserUpdateMany: fn(),
    txSessionUpdateMany: fn(),
    txSessionFindFirst: fn(),
    txUserUpdateMany: fn(),
    txQueryRaw: fn(),
    prismaQueryRaw: fn(),
    sockets: fn(),
  };
});

vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    session: { updateMany: m.prismaSessionUpdateMany, findFirst: vi.fn() },
    user: { updateMany: m.prismaUserUpdateMany },
    $queryRaw: m.prismaQueryRaw,
    $transaction: async (run: (tx: unknown) => unknown) =>
      run({
        session: {
          updateMany: m.txSessionUpdateMany,
          findFirst: m.txSessionFindFirst,
        },
        user: { updateMany: m.txUserUpdateMany },
        $queryRaw: m.txQueryRaw,
      }),
  },
}));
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
vi.mock('@/app/lib/auth/socket-identity', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/lib/auth/socket-identity')>()),
  disconnectUserSockets: m.sockets,
}));

import {
  signOutAllSessions,
  signOutSession,
} from '@/app/api/_lib/auth/session-store';

const T = new Date('2026-12-01T10:00:00.000Z');
const SID = '0b9f9d3e-6d0a-4f43-9c43-1c7c0c2f6a11';

beforeEach(() => {
  vi.clearAllMocks();
  m.order.length = 0;
  m.txSessionUpdateMany.mockImplementation(async () => {
    m.order.push('session');
    return { count: 1 };
  });
  m.txUserUpdateMany.mockImplementation(async () => {
    m.order.push('user');
    return { count: 1 };
  });
  m.txQueryRaw.mockImplementation(async () => {
    m.order.push('lock-user');
    return [];
  });
  m.txSessionFindFirst.mockResolvedValue(null);
});

const sharedClientUntouched = () => {
  expect(m.prismaSessionUpdateMany).not.toHaveBeenCalled();
  expect(m.prismaUserUpdateMany).not.toHaveBeenCalled();
  expect(m.prismaQueryRaw).not.toHaveBeenCalled();
};

describe('signOutSession / signOutAllSessions', () => {
  it('write through the transaction client only, user locked before the session rows (same order as storePassword)', async () => {
    expect(await signOutSession(SID, 'u1', T)).toBe(true);
    expect(await signOutAllSessions('u1', T)).toBe(1);
    sharedClientUntouched();
    expect(m.order).toEqual([
      'lock-user',
      'session',
      'user',
      'lock-user',
      'session',
      'user',
    ]);
    const sql = String(m.txQueryRaw.mock.calls[0]![0].join('?'));
    expect(sql).toMatch(/FROM "users" WHERE "id" = \?\s+FOR NO KEY UPDATE/);
    expect(m.txQueryRaw.mock.calls[0]!.slice(1)).toEqual(['u1']);
  });

  it('write nothing to the user when no row was revoked', async () => {
    m.txSessionUpdateMany.mockResolvedValue({ count: 0 });
    expect(await signOutSession(SID, 'u1', T)).toBe(false);
    expect(m.txUserUpdateMany).not.toHaveBeenCalled();
    sharedClientUntouched();
  });

  it('cut off at now, or at the latest lastActivity of the revoked rows when that is later (a refresh that committed first)', async () => {
    await signOutSession(SID, 'u1', T);
    expect(m.txUserUpdateMany.mock.calls[0]![0].data).toEqual({
      tokensValidAfter: T,
    });
    const later = new Date(T.getTime() + 1000);
    m.txSessionFindFirst.mockResolvedValue({ lastActivity: later });
    await signOutSession(SID, 'u1', T);
    await signOutAllSessions('u1', T);
    expect(m.txUserUpdateMany.mock.calls[1]![0].data).toEqual({
      tokensValidAfter: later,
    });
    expect(m.txUserUpdateMany.mock.calls[2]![0].data).toEqual({
      tokensValidAfter: later,
    });
    // an earlier lastActivity does not pull the cut-off back
    m.txSessionFindFirst.mockResolvedValue({
      lastActivity: new Date(T.getTime() - 5000),
    });
    await signOutAllSessions('u1', T);
    expect(m.txUserUpdateMany.mock.calls[3]![0].data).toEqual({
      tokensValidAfter: T,
    });
  });

  it('only ever raises the stored value (the where carries the comparison)', async () => {
    await signOutAllSessions('u1', T);
    expect(m.txUserUpdateMany.mock.calls[0]![0].where).toEqual({
      id: 'u1',
      OR: [{ tokensValidAfter: null }, { tokensValidAfter: { lt: T } }],
    });
  });
});

describe('DELETE /api/user/sessions/[sessionId]', () => {
  it("disconnects the user's sockets for a session that is not this browser's, through the transaction client only", async () => {
    const { DELETE } =
      await import('@/app/api/user/sessions/[sessionId]/route');
    const res = await DELETE(
      new NextRequest(`http://localhost:33000/api/user/sessions/${SID}`, {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ sessionId: SID }) }
    );
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie()).toEqual([]); // no refresh cookie: not the caller's own session
    expect(m.sockets).toHaveBeenCalledWith('u1');
    sharedClientUntouched();
  });
});
