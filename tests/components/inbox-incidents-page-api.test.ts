/** inboxApi.listIncidents reads the list and the server's `truncated` flag from the response. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inboxApi } from '@/app/dashboard/inbox/api';

afterEach(() => vi.unstubAllGlobals());

const respond = (status: number, body: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status }))
  );

describe('inboxApi.listIncidents', () => {
  it('carries truncated: true', async () => {
    respond(200, { incidents: [{ id: 'i1' }], truncated: true });
    const r = await inboxApi.listIncidents('t1');
    expect(r).toMatchObject({
      ok: true,
      data: { incidents: [{ id: 'i1' }], truncated: true },
    });
  });

  it('carries truncated: false', async () => {
    respond(200, { incidents: [], truncated: false });
    const r = await inboxApi.listIncidents('t1');
    expect(r).toMatchObject({ ok: true, data: { truncated: false } });
  });

  it('reads a response without the flag as not truncated (an older server)', async () => {
    respond(200, { incidents: [] });
    const r = await inboxApi.listIncidents('t1');
    expect(r).toMatchObject({ ok: true, data: { truncated: false } });
  });

  it('fails when incidents is not an array', async () => {
    respond(200, { incidents: {}, truncated: true });
    const r = await inboxApi.listIncidents('t1');
    expect(r.ok).toBe(false);
  });

  it('reads the team path (encoded) without the open filter', async () => {
    respond(200, { incidents: [], truncated: false });
    await inboxApi.listIncidents('t/1');
    const url = (fetch as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as string;
    expect(url).toBe('/api/teams/t%2F1/vendor-incidents');
  });
});
