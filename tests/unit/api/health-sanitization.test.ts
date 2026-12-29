/**
 * The public health probe never returns a Prisma / driver error text (CWE-209).
 * @vitest-environment node
 */
import { describe, it, expect, vi } from 'vitest';

const PRISMA_TEXT =
  '\nInvalid `prisma.alert.findMany()` invocation:\n\nRaw query failed. Code: `42703`. Message: `column "alerts.secretColumn" does not exist`';

const text = async (res: Response) => JSON.stringify(await res.json());

describe('GET /api/health does not return driver messages', () => {
  it('database and redis errors become fixed texts', async () => {
    vi.resetModules();
    vi.doMock('@/app/lib/prisma', () => ({
      prisma: { $queryRaw: vi.fn().mockRejectedValue(new Error(PRISMA_TEXT)) },
    }));
    vi.doMock('@/lib/config/redis.config', () => ({
      createRedisClient: () => ({
        ping: vi
          .fn()
          .mockRejectedValue(new Error('connect ECONNREFUSED 10.1.2.3:6379')),
        disconnect: vi.fn(),
      }),
    }));
    const { GET } = await import('@/app/api/health/route');
    const res = await GET();
    const body = await text(res);
    expect(res.status).toBe(503);
    expect(body).not.toContain('secretColumn');
    expect(body).not.toContain('10.1.2.3');
    expect(body).toContain('Database unavailable');
    expect(body).toContain('Redis unavailable');
    vi.doUnmock('@/app/lib/prisma');
    vi.doUnmock('@/lib/config/redis.config');
  });
});
