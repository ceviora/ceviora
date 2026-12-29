// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrgMembership } from '@/app/lib/github/web-client';

const fetchMock = vi.fn();

describe('getOrgMembership and a temporary limit', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['retry-after', { 'retry-after': '30' }],
    ['an empty rate limit', { 'x-ratelimit-remaining': '0' }],
  ])('throws (not a refusal) on a 403 with %s', async (_name, headers) => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 403, headers })
    );
    await expect(getOrgMembership('tok', 'acme')).rejects.toMatchObject({
      kind: 'http',
      status: 403,
    });
  });

  it('throws on a 403 whose body names the secondary limit, with no header', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          message: 'You have exceeded a secondary rate limit. Please wait.',
        }),
        { status: 403, headers: { 'content-type': 'application/json' } }
      )
    );
    await expect(getOrgMembership('tok', 'acme')).rejects.toMatchObject({
      kind: 'http',
      status: 403,
    });
  });

  it('keeps a 403 with another message as a refusal', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Resource not accessible' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    );
    await expect(getOrgMembership('tok', 'acme')).resolves.toBeNull();
  });

  it('keeps a plain 403 and a 403 with budget left as a refusal', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(getOrgMembership('tok', 'acme')).resolves.toBeNull();
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 403,
        headers: { 'x-ratelimit-remaining': '12' },
      })
    );
    await expect(getOrgMembership('tok', 'acme')).resolves.toBeNull();
  });
});
