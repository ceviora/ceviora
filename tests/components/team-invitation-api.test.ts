/** /api/teams client for invitations: the URLs (ids are encoded), the methods, and the refusal text that is kept. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { teamApi } from '@/app/dashboard/settings/team/api';

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

const sessionFetch = vi.fn();
const stub = (impl: () => Promise<Response>) => {
  sessionFetch.mockReset();
  sessionFetch.mockImplementation(impl);
  vi.stubGlobal('fetch', sessionFetch);
};

describe('teamApi: invitations', () => {
  it('cancelInvitation is a DELETE of the encoded team and invitation ids', async () => {
    stub(async () => reply(200, { message: 'Invitation cancelled' }));
    expect(await teamApi.cancelInvitation('t/x', 'i?')).toEqual({
      ok: true,
      status: 200,
      data: null,
    });
    expect(sessionFetch.mock.calls[0]![0]).toBe(
      '/api/teams/t%2Fx/invitations/i%3F'
    );
    expect(sessionFetch.mock.calls[0]![1].method).toBe('DELETE');
  });

  it('resendInvitation is a POST to .../resend of the encoded ids', async () => {
    stub(async () => reply(200, { message: 'Invitation sent again' }));
    expect((await teamApi.resendInvitation('t/x', 'i?')).ok).toBe(true);
    expect(sessionFetch.mock.calls[0]![0]).toBe(
      '/api/teams/t%2Fx/invitations/i%3F/resend'
    );
    expect(sessionFetch.mock.calls[0]![1].method).toBe('POST');
  });

  it.each([
    ['cancelInvitation', 409, 'Can only cancel pending invitations'],
    ['resendInvitation', 429, 'Invitation was sent a moment ago'],
  ] as const)(
    '%s keeps the status and the error text of a refusal',
    async (method, status, error) => {
      stub(async () => reply(status, { error }));
      expect(await teamApi[method]('t', 'i')).toEqual({
        ok: false,
        status,
        message: error,
      });
    }
  );

  it('a network failure is status 0', async () => {
    stub(() => Promise.reject(new Error('down')));
    expect(await teamApi.resendInvitation('t', 'i')).toEqual({
      ok: false,
      status: 0,
    });
  });
});
