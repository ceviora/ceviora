// @vitest-environment node
/**
 * The session lists of `/api/user/sessions` and `/api/user/profile` (`activeSessions`) never carry an IP address: the
 * column is not written any more (ADR-0027), and rows stored before that keep theirs, so the query must not select it
 * (SDL-IP-1, PR #397 CRO-1). The RBAC wrapper is replaced by one that attaches the user; the handlers are real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const db = vi.hoisted(() => ({
  session: { findMany: vi.fn() },
  user: { findUnique: vi.fn() },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: db }));
vi.mock('@/app/lib/auth/rbac', () => ({
  createProtectedHandler:
    (handler: (req: NextRequest, ctx: unknown) => Promise<Response>) =>
    (req: NextRequest, ctx: unknown) => {
      (req as unknown as { user: unknown }).user = {
        id: 'u1',
        permissions: ['user:view'],
      };
      return handler(req, ctx);
    },
}));
vi.mock('@/app/api/_lib/auth/current-session', () => ({
  currentSessionId: () => 's1',
}));
vi.mock('@/app/lib/auth/password', () => ({
  PasswordService: { checkPasswordExpiry: vi.fn(async () => null) },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

/** A stored row from before ADR-0027: it still has an IP address */
const OLD_ROW = {
  id: 's1',
  lastActivity: new Date('2026-12-01T00:00:00Z'),
  userAgent: 'Chrome · Windows',
  createdAt: new Date('2026-11-01T00:00:00Z'),
  expiresAt: new Date('2026-12-31T00:00:00Z'),
  ipAddress: '203.0.113.5',
};

/** What a select returns from OLD_ROW: only the fields it asks for */
const pick = (select: Record<string, boolean>) =>
  Object.fromEntries(
    Object.entries(OLD_ROW).filter(([key]) => select[key] === true)
  );

beforeEach(() => {
  vi.clearAllMocks();
  db.session.findMany.mockImplementation(
    async ({ select }: { select: Record<string, boolean> }) => [pick(select)]
  );
  db.user.findUnique.mockResolvedValue({
    id: 'u1',
    email: 'u1@example.invalid',
  });
});

const get = () =>
  new NextRequest('http://localhost:33000/api/user/x', { method: 'GET' });

describe('session lists carry no IP address', () => {
  it('GET /api/user/sessions does not select ipAddress, and no row has it', async () => {
    const { GET } = await import('@/app/api/user/sessions/route');
    const res = await GET(get(), {});
    expect(res.status).toBe(200);
    const select = db.session.findMany.mock.calls[0]![0].select;
    expect(select).not.toHaveProperty('ipAddress');
    const body = await res.json();
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]).not.toHaveProperty('ipAddress');
    expect(JSON.stringify(body)).not.toContain('203.0.113.5');
  });

  it('GET /api/user/profile does not select ipAddress for activeSessions', async () => {
    const { GET } = await import('@/app/api/user/profile/route');
    const res = await GET(get(), {});
    expect(res.status).toBe(200);
    const select = db.session.findMany.mock.calls[0]![0].select;
    expect(select).not.toHaveProperty('ipAddress');
    const body = await res.json();
    expect(body.activeSessions).toHaveLength(1);
    expect(body.activeSessions[0]).not.toHaveProperty('ipAddress');
    expect(JSON.stringify(body)).not.toContain('203.0.113.5');
  });
});
