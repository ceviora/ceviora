import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminApi } from '@/app/dashboard/admin/api';
import { errorMessage } from '@/app/dashboard/admin/model';

const respond = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

const vendorBody = {
  slug: 'acme',
  displayName: 'Acme',
  aliases: ['Acme'],
  domains: ['acme.example'],
  sources: [],
  revokePlaybook: [],
};

/** Each method: the shape it accepts, the shapes it must refuse on a 2xx, and the status / code of a 4xx it carries. */
const cases: {
  name: string;
  run: () => Promise<{
    ok: boolean;
    status: number;
    code?: string | undefined;
    data?: unknown;
  }>;
  good: { status: number; body: unknown };
  data: unknown;
  bad: unknown[];
}[] = [
  {
    name: 'listVendors',
    run: () => adminApi.listVendors(),
    good: { status: 200, body: { vendors: [{ id: 'v-1' }] } },
    data: [{ id: 'v-1' }],
    bad: [{}, { vendors: {} }, null, []],
  },
  {
    name: 'createVendor',
    run: () => adminApi.createVendor(vendorBody),
    good: { status: 201, body: { vendor: { id: 'v-1', slug: 'acme' } } },
    data: { id: 'v-1' },
    bad: [{}, { vendor: {} }, { vendor: { id: 1 } }, null],
  },
  {
    name: 'updateVendor',
    run: () => adminApi.updateVendor('v-1', { displayName: 'B' }),
    good: { status: 200, body: { vendor: { id: 'v-1' } } },
    data: { id: 'v-1' },
    bad: [{}, { vendor: null }, { vendor: { id: null } }, 'x'],
  },
  {
    name: 'createIncident',
    run: () =>
      adminApi.createIncident({
        vendorId: 'v-1',
        title: 'T',
        sourceUrl: 'https://acme.example/p',
        publishedAt: '2026-11-01T00:00:00.000Z',
        confidence: 'suspected',
      }),
    good: { status: 201, body: { incident: { id: 'i-1' }, willNotify: false } },
    data: { id: 'i-1', willNotify: false },
    bad: [
      {},
      { incident: { id: 'i-1' } },
      { incident: { id: 'i-1' }, willNotify: 'yes' },
      { incident: {}, willNotify: true },
      null,
    ],
  },
  {
    name: 'osvStatus',
    run: () => adminApi.osvStatus(),
    good: {
      status: 200,
      body: { staleAfterMs: 7_200_000, ecosystems: [], runs: [] },
    },
    data: { staleAfterMs: 7_200_000, ecosystems: [], runs: [] },
    bad: [
      { ecosystems: [], runs: [] },
      { staleAfterMs: 1, ecosystems: {}, runs: [] },
      { staleAfterMs: 1, ecosystems: [], runs: 'x' },
      null,
    ],
  },
];

describe.each(cases)('adminApi.$name', ({ run, good, data, bad }) => {
  it('a body of the right shape is ok', async () => {
    vi.stubGlobal('fetch', respond(good.status, good.body));
    expect(await run()).toEqual({ ok: true, status: good.status, data });
  });

  it('a 2xx of the wrong shape is not ok (and does not throw)', async () => {
    for (const body of bad) {
      vi.stubGlobal('fetch', respond(200, body));
      const result = await run();
      expect(result.ok).toBe(false);
      expect(result.status).toBe(200);
    }
  });

  it.each([
    [400, undefined],
    [403, undefined],
    [409, 'SLUG_TAKEN'],
    [422, 'CONFIRMED_NOT_ALLOWED'],
    [429, undefined],
    [500, undefined],
  ])('a %i keeps its status and code', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      respond(status, code ? { error: 'x', code } : { error: 'x' })
    );
    expect(await run()).toEqual({ ok: false, status, code });
  });

  it('a request that never got an answer is status 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network');
      })
    );
    expect(await run()).toEqual({ ok: false, status: 0 });
  });
});

describe('adminApi requests', () => {
  it('createVendor POSTs the body as JSON to /api/admin/vendors', async () => {
    const fetchMock = respond(201, { vendor: { id: 'v-1' } });
    vi.stubGlobal('fetch', fetchMock);
    await adminApi.createVendor(vendorBody);
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/admin/vendors');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(JSON.parse(init.body as string)).toEqual(vendorBody);
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('updateVendor PATCHes the vendorId with only the given fields', async () => {
    const fetchMock = respond(200, { vendor: { id: 'v-1' } });
    vi.stubGlobal('fetch', fetchMock);
    await adminApi.updateVendor('v-1', { displayName: 'B' });
    const [, init] = fetchMock.mock.calls[0]! as unknown as [
      string,
      RequestInit,
    ];
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body as string)).toEqual({
      vendorId: 'v-1',
      displayName: 'B',
    });
  });

  it('the reads pass the abort signal', async () => {
    const fetchMock = respond(200, { vendors: [] });
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    await adminApi.listVendors(controller.signal);
    expect(
      (fetchMock.mock.calls[0]! as unknown as [string, RequestInit])[1].signal
    ).toBe(controller.signal);
  });
});

describe('errorMessage', () => {
  const messages = {
    rejected: 'R',
    forbidden: 'F',
    notFound: 'N',
    tooMany: 'T',
    failed: 'X',
  };

  it.each([
    [400, 'R'],
    [403, 'F'],
    [404, 'N'],
    [429, 'T'],
    [500, 'X'],
    [0, 'X'],
  ])('status %i → %s', (status, text) => {
    expect(errorMessage({ status }, messages)).toBe(text);
  });

  it('an override by code wins over one by status, which wins over the default', () => {
    const overrides = { '422': 'by status', CODE: 'by code' };
    expect(
      errorMessage({ status: 422, code: 'CODE' }, messages, overrides)
    ).toBe('by code');
    expect(errorMessage({ status: 422 }, messages, overrides)).toBe(
      'by status'
    );
    expect(
      errorMessage({ status: 400, code: 'OTHER' }, messages, overrides)
    ).toBe('R');
  });
});
