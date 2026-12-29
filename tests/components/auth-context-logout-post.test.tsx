/**
 * AuthProvider.logout goes through the one logout POST of the browser (`postLogout`), and signs the visitor out and
 * leaves for /login even when that POST fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useContext, useEffect } from 'react';
import { AuthContext, AuthProvider } from '@/contexts/AuthContext';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const sessionFetch = vi.fn();
vi.mock('@/app/lib/http/session-fetch', () => ({
  sessionFetch: (...args: unknown[]) => sessionFetch(...args),
}));

const postLogout = vi.fn();
vi.mock('@/app/lib/http/logout', () => ({
  postLogout: () => postLogout(),
}));

const user = { id: 'u1', email: 'a@example.com', name: 'A', role: 'ADMIN' };

let ctx: React.ContextType<typeof AuthContext>;
function Probe() {
  const value = useContext(AuthContext);
  useEffect(() => {
    ctx = value;
  });
  return null;
}

let href: string;
beforeEach(() => {
  href = '';
  vi.stubGlobal('location', {
    ...window.location,
    set href(v: string) {
      href = v;
    },
    get href() {
      return href;
    },
  });
  vi.stubGlobal('fetch', vi.fn());
  sessionFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ user, token: 't' }),
  });
});
afterEach(() => {
  cleanup();
  sessionFetch.mockReset();
  postLogout.mockReset();
  vi.unstubAllGlobals();
});

async function mount() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );
  await waitFor(() => expect(ctx?.user).toEqual(user));
}

describe('AuthProvider.logout', () => {
  it.each([
    ['the POST succeeds', () => postLogout.mockResolvedValue(true)],
    ['the server refuses', () => postLogout.mockResolvedValue(false)],
    ['the POST throws', () => postLogout.mockRejectedValue(new Error('net'))],
  ])('signs out and leaves for /login when %s', async (_, arrange) => {
    arrange();
    await mount();
    await act(async () => {
      await ctx!.logout();
    });
    expect(postLogout).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(ctx!.user).toBeNull();
    expect(href).toBe('/login');
  });

  it('has no logout POST of its own: the raw fetch of /api/auth/logout lives in app/lib/http/logout.ts only', () => {
    const text = readFileSync(
      join(process.cwd(), 'contexts/AuthContext.tsx'),
      'utf8'
    );
    expect(text).not.toMatch(/api\/auth\/logout/);
  });
});
