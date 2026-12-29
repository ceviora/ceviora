// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { dbTimeoutResponseOrNull } from '@/app/api/_lib/utils/db-error-response';

describe('dbTimeoutResponseOrNull', () => {
  it('turns a statement timeout (57014) into 503 with Retry-After and a fixed body', async () => {
    const error = Object.assign(
      new Error(
        'Invalid `prisma.user.findMany()` invocation: canceling statement due to statement timeout'
      ),
      {
        name: 'PrismaClientKnownRequestError',
        code: 'P2010',
        meta: { driverAdapterError: { cause: { code: '57014' } } },
      }
    );
    const res = dbTimeoutResponseOrNull(error);
    expect(res?.status).toBe(503);
    expect(res?.headers.get('Retry-After')).toBe('5');
    const body = await res!.json();
    expect(body).toEqual({
      error: 'Service temporarily unavailable',
      code: 'DB_TIMEOUT',
    });
    expect(JSON.stringify(body)).not.toMatch(/prisma|statement/i);
  });

  it('turns a lock timeout (55P03) into 503', () => {
    const res = dbTimeoutResponseOrNull(
      Object.assign(new Error('canceling statement due to lock timeout'), {
        name: 'PrismaClientKnownRequestError',
        code: 'P2010',
        meta: { driverAdapterError: { cause: { code: '55P03' } } },
      })
    );
    expect(res?.status).toBe(503);
  });

  it('returns null for other errors, including a non-database error that only mentions a timeout', () => {
    expect(dbTimeoutResponseOrNull(new Error('boom'))).toBeNull();
    expect(
      dbTimeoutResponseOrNull(new Error('statement timeout in my own text'))
    ).toBeNull();
    expect(dbTimeoutResponseOrNull(null)).toBeNull();
    expect(dbTimeoutResponseOrNull('x')).toBeNull();
  });
});
