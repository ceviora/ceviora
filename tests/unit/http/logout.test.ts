import { afterEach, describe, expect, it, vi } from 'vitest';
import { postLogout } from '@/app/lib/http/logout';

afterEach(() => vi.unstubAllGlobals());

describe('postLogout', () => {
  it('posts to the logout route with the session cookie and is true when the server answers ok', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    expect(await postLogout()).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/auth/logout');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
  });

  it('is false when the server refuses', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    expect(await postLogout()).toBe(false);
  });

  it('is false, not an error, when the request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await postLogout()).toBe(false);
  });
});
