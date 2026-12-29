import { afterEach, describe, expect, it, vi } from 'vitest';
import { inboxApi, readFindingsPage } from '@/app/dashboard/inbox/api';

const respond = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

describe('inbox API client (TDA-2)', () => {
  it('readFindingsPage は形の合う応答だけを受け取る', () => {
    const good = {
      findings: [],
      truncated: false,
      nextCursor: null,
      limit: 200,
      counts: { malicious: 1, vulnerable: 2 },
    };
    expect(readFindingsPage(good)).toEqual(good);
    for (const bad of [
      null,
      { ...good, truncated: 'no' },
      { ...good, limit: -1 },
      { ...good, nextCursor: 5 },
      { ...good, nextCursor: undefined },
      { ...good, counts: { malicious: 1 } },
      { ...good, counts: { malicious: 1.5, vulnerable: 0 } },
      { ...good, findings: {} },
    ])
      expect(readFindingsPage(bad)).toBeUndefined();
  });

  it('listFindings はチームの path を encode して読む', async () => {
    const fetchMock = respond(200, {
      findings: [],
      truncated: false,
      nextCursor: null,
      limit: 200,
      counts: { malicious: 0, vulnerable: 0 },
    });
    vi.stubGlobal('fetch', fetchMock);
    const result = await inboxApi.listFindings('a/b');
    expect(result.ok).toBe(true);
    expect(fetchMock.mock.calls[0]![0]).toBe('/api/teams/a%2Fb/findings');
  });

  it('listFindings は cursor を encode して付ける', async () => {
    const fetchMock = respond(200, {
      findings: [],
      truncated: false,
      nextCursor: null,
      limit: 200,
      counts: { malicious: 0, vulnerable: 0 },
    });
    vi.stubGlobal('fetch', fetchMock);
    await inboxApi.listFindings('t1', undefined, 'abc_-9');
    expect(fetchMock.mock.calls[0]![0]).toBe(
      '/api/teams/t1/findings?cursor=abc_-9'
    );
  });

  it('listOpenIncidents は state=open を読み、形が違えば失敗にする', async () => {
    vi.stubGlobal('fetch', respond(200, { incidents: [], truncated: false }));
    expect((await inboxApi.listOpenIncidents('t1')).ok).toBe(true);
    vi.stubGlobal('fetch', respond(200, { incidents: [] }));
    expect((await inboxApi.listOpenIncidents('t1')).ok).toBe(false);
  });

  it('acknowledgeFinding: 200 → ok、409 → still-installed、それ以外 → failed', async () => {
    vi.stubGlobal('fetch', respond(200, { acknowledged: true }));
    expect(await inboxApi.acknowledgeFinding('t1', 'f1')).toBe('ok');
    vi.stubGlobal(
      'fetch',
      respond(409, { error: 'Conflict', code: 'STILL_INSTALLED' })
    );
    expect(await inboxApi.acknowledgeFinding('t1', 'f1')).toBe(
      'still-installed'
    );
    vi.stubGlobal('fetch', respond(500, { error: 'Not found' }));
    expect(await inboxApi.acknowledgeFinding('t1', 'f1')).toBe('failed');
  });

  it('countProjects は他のチームの project を数えない', async () => {
    vi.stubGlobal(
      'fetch',
      respond(200, {
        projects: [{ teamId: 't1' }, { teamId: 't2' }, { teamId: 't1' }],
      })
    );
    expect(await inboxApi.countProjects('t1')).toMatchObject({
      ok: true,
      data: 2,
    });
  });

  it('countVendors は在庫の件数、失敗はそのまま失敗', async () => {
    vi.stubGlobal('fetch', respond(200, { role: 'OWNER', vendors: [{}, {}] }));
    expect(await inboxApi.countVendors('t1')).toMatchObject({
      ok: true,
      data: 2,
    });
    vi.stubGlobal('fetch', respond(404, {}));
    expect(await inboxApi.countVendors('t1')).toMatchObject({
      ok: false,
      status: 404,
    });
  });
});
