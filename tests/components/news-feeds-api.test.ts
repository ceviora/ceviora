import { afterEach, describe, expect, it, vi } from 'vitest';
import { newsFeedsApi } from '@/app/dashboard/admin/news-feeds-api';

const respond = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

const feed = (over: Record<string, unknown> = {}) => ({
  id: 'f-1',
  name: 'N',
  url: 'https://www.cisa.gov/f',
  type: 'RSS',
  isActive: true,
  registeredAt: '2026-11-01T00:00:00.000Z',
  lastFetchedAt: null,
  lastSuccessAt: null,
  lastFetchStatus: null,
  lastFetchError: null,
  lastItemCount: null,
  ...over,
});

const listBody = {
  allowedDomains: ['cisa.gov'],
  limit: 30,
  crawl: {
    userAgent: 'Ceviora-RSS/1',
    intervalMinutes: 30,
    contactConfigured: true,
  },
  feeds: [feed()],
};

describe('newsFeedsApi', () => {
  it('lists', async () => {
    vi.stubGlobal('fetch', respond(200, listBody));
    const result = await newsFeedsApi.listNewsFeeds();
    expect(result).toMatchObject({
      ok: true,
      data: { limit: 30 },
    });
  });

  it.each([
    {},
    null,
    { ...listBody, feeds: {} },
    { ...listBody, allowedDomains: 'x' },
    { ...listBody, limit: '30' },
    { ...listBody, crawl: null },
    {
      ...listBody,
      crawl: { userAgent: 1, intervalMinutes: 30, contactConfigured: true },
    },
    {
      ...listBody,
      crawl: { userAgent: 'x', intervalMinutes: 30, contactConfigured: 'yes' },
    },
    { ...listBody, feeds: [{ id: 'f-1' }] },
    { ...listBody, feeds: [feed({ isActive: 'yes' })] },
    { ...listBody, feeds: [feed({ lastItemCount: '3' })] },
    { ...listBody, feeds: [feed({ url: 5 })] },
  ])('refuses a list of an unexpected shape: %j', async body => {
    vi.stubGlobal('fetch', respond(200, body));
    expect((await newsFeedsApi.listNewsFeeds()).ok).toBe(false);
  });

  it('registers with the confirmation always set, and carries a 409 code', async () => {
    const fetchMock = respond(201, { feed: feed() });
    vi.stubGlobal('fetch', fetchMock);
    const result = await newsFeedsApi.createNewsFeed({
      name: 'N',
      url: 'https://www.cisa.gov/f',
    });
    expect(result).toMatchObject({ ok: true, data: { id: 'f-1' } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/admin/news-feeds');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'N',
      url: 'https://www.cisa.gov/f',
      termsAcknowledged: true,
    });

    vi.stubGlobal('fetch', respond(409, { code: 'NAME_TAKEN' }));
    expect(
      await newsFeedsApi.createNewsFeed({
        name: 'N',
        url: 'https://www.cisa.gov/f',
      })
    ).toEqual({ ok: false, status: 409, code: 'NAME_TAKEN' });
  });

  it('updates and unregisters by an encoded id', async () => {
    const patch = respond(200, { feed: feed({ id: 'f 1' }) });
    vi.stubGlobal('fetch', patch);
    await newsFeedsApi.updateNewsFeed('f 1', { isActive: false });
    const [patchUrl, patchInit] = patch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(patchUrl).toBe('/api/admin/news-feeds/f%201');
    expect(patchInit.method).toBe('PATCH');
    expect(JSON.parse(String(patchInit.body))).toEqual({ isActive: false });

    const del = respond(200, { ok: true });
    vi.stubGlobal('fetch', del);
    expect(await newsFeedsApi.deleteNewsFeed('f-1')).toMatchObject({
      ok: true,
    });
    expect(
      (del.mock.calls[0] as unknown as [string, RequestInit])[1].method
    ).toBe('DELETE');
  });

  it('keeps the fields of a feed as the screen reads them, and nothing else', async () => {
    vi.stubGlobal(
      'fetch',
      respond(200, {
        ...listBody,
        feeds: [
          feed({
            apiKey: 'nope',
            lastFetchStatus: 'error',
            lastFetchError: 'timeout',
            lastItemCount: 4,
          }),
        ],
      })
    );
    const result = await newsFeedsApi.listNewsFeeds();
    expect(result.ok && Object.keys(result.data.feeds[0]!).sort()).toEqual([
      'id',
      'isActive',
      'lastFetchError',
      'lastFetchStatus',
      'lastFetchedAt',
      'lastItemCount',
      'lastSuccessAt',
      'name',
      'registeredAt',
      'type',
      'url',
    ]);
  });

  it('refuses a 2xx of an unexpected shape', async () => {
    vi.stubGlobal('fetch', respond(200, {}));
    expect(
      (await newsFeedsApi.createNewsFeed({ name: 'N', url: 'u' })).ok
    ).toBe(false);
    expect(
      (await newsFeedsApi.updateNewsFeed('f', { isActive: true })).ok
    ).toBe(false);
    expect((await newsFeedsApi.deleteNewsFeed('f')).ok).toBe(false);
  });

  it('reports a network failure as status 0', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await newsFeedsApi.listNewsFeeds()).toEqual({
      ok: false,
      status: 0,
    });
  });
});
