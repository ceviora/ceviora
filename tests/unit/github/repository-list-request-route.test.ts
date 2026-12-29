// @vitest-environment node
/**
 * POST /api/github/installations/:id/sync when the database fails: a 500 that says nothing about the inside (no
 * Prisma message, no stack).
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

vi.mock('@/app/lib/monitoring/logger', () => {
  const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  return { logger: log, authLogger: log };
});
vi.mock('@/app/lib/supply-chain/management-http', async importOriginal => {
  const real =
    await importOriginal<
      typeof import('@/app/lib/supply-chain/management-http')
    >();
  return {
    ...real,
    authenticate: async () => ({
      user: { id: 'u-1', email: 'u@example.test', role: 'USER' },
    }),
  };
});
vi.mock('@/app/lib/github/connections', () => ({
  requestRepositoryList: async () => {
    throw new Error(
      'PrismaClientKnownRequestError: relation "github_installations" secret-detail'
    );
  },
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));

describe('the list request route on a failure', () => {
  it('answers 500 without the error text', async () => {
    const { POST } =
      await import('@/app/api/github/installations/[id]/sync/route');
    const res = await POST(
      new NextRequest(
        'http://localhost:33000/api/github/installations/x/sync',
        { method: 'POST', headers: { 'x-ceviora-client-ip': '198.51.100.74' } }
      ),
      {
        params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
      }
    );
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('secret-detail');
    expect(text).not.toContain('Prisma');
    expect(text).not.toContain('github_installations');
  });
});
