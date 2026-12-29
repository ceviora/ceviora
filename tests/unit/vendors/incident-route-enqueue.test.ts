// @vitest-environment node
/**
 * POST /api/admin/vendor-incidents puts the notice run on the queue only while the job is on, only after the
 * registration committed, and not for an incident too old to be notified (CRO-4).
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const add = vi.fn(async () => ({ id: 'j' }));
const order: string[] = [];
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    getQueue: () => ({
      add: (...a: unknown[]) => {
        order.push('enqueue');
        return add(...(a as []));
      },
    }),
  }),
}));
vi.mock('@/app/lib/monitoring/logger', () => {
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: log, authLogger: log };
});
vi.mock('@/app/lib/prisma', () => ({
  prisma: {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const result = await fn({});
      order.push('commit');
      return result;
    },
  },
}));
vi.mock('@/app/lib/vendors/service', () => ({
  isSuperAdmin: () => true,
  createManualIncident: async () => ({ id: 'i-1' }),
}));
vi.mock('@/app/lib/supply-chain/management-http', async importOriginal => {
  const real =
    await importOriginal<
      typeof import('@/app/lib/supply-chain/management-http')
    >();
  return {
    ...real,
    authenticate: async () => ({
      user: { id: 'u-1', email: 'u@example.test', role: 'SUPER_ADMIN' },
    }),
  };
});

const post = async (publishedAt: string) => {
  const { POST } = await import('@/app/api/admin/vendor-incidents/route');
  const res = await POST(
    new NextRequest('http://localhost:33000/api/admin/vendor-incidents', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-ceviora-client-ip': '198.51.100.82',
      },
      body: JSON.stringify({
        vendorId: '11111111-1111-4111-8111-111111111111',
        title: 'Key leak',
        sourceUrl: 'https://acme.example/post',
        publishedAt,
        confidence: 'suspected',
      }),
    }),
    { params: Promise.resolve({}) }
  );
  return { status: res.status, body: await res.json() };
};

afterEach(() => {
  add.mockClear();
  order.length = 0;
  delete process.env['VENDOR_INCIDENT_JOB_ENABLED'];
});

describe('the registration route and the queue', () => {
  const recent = () => new Date(Date.now() - 60_000).toISOString();

  it('puts nothing on the queue while the job is off', async () => {
    const res = await post(recent());
    expect(res.status).toBe(201);
    expect(res.body.notify).toBe('disabled');
    expect(add).not.toHaveBeenCalled();
  });

  it('puts the notice run after the commit while the job is on', async () => {
    process.env['VENDOR_INCIDENT_JOB_ENABLED'] = 'true';
    const res = await post(recent());
    expect(res.body.notify).toBe('queued');
    expect(add).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['commit', 'enqueue']);
  });

  it('puts nothing for an incident too old to be notified', async () => {
    process.env['VENDOR_INCIDENT_JOB_ENABLED'] = 'true';
    const res = await post(
      new Date(Date.now() - 20 * 86_400_000).toISOString()
    );
    expect(res.body).toMatchObject({ willNotify: false, notify: 'too-old' });
    expect(add).not.toHaveBeenCalled();
  });
});
