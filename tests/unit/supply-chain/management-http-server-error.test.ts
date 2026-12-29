// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { serverError } from '@/app/lib/supply-chain/management-http';

const timeout = (sqlState: string) =>
  Object.assign(
    new Error('Invalid `prisma.x.findMany()` invocation: canceling statement'),
    {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      meta: { driverAdapterError: { cause: { code: sqlState } } },
    }
  );

describe('serverError', () => {
  it('answers 500 with a fixed body for an ordinary failure', async () => {
    const res = serverError('x failed', new Error('boom'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });

  it.each(['57014', '55P03'])(
    'answers 503 with Retry-After for a database timeout (%s)',
    async state => {
      const res = serverError('x failed', timeout(state));
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = await res.json();
      expect(body).toEqual({
        error: 'Service temporarily unavailable',
        code: 'DB_TIMEOUT',
      });
    }
  );

  it('keeps a non-timeout database error a 500 without its text', async () => {
    const res = serverError('x failed', timeout('23505'));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toMatch(/prisma/i);
  });
});
