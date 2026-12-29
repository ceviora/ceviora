/** AuthProvider: a check or a WebSocket token refresh still in flight when the visitor signs out must not sign them back in. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useContext, useEffect } from 'react';
import { AuthContext, AuthProvider } from '@/contexts/AuthContext';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const sessionFetch = vi.fn();
vi.mock('@/app/lib/http/session-fetch', () => ({
  sessionFetch: (...args: unknown[]) => sessionFetch(...args),
}));

const calls: { resolve: (r: unknown) => void }[] = [];
const user = { id: 'u1', email: 'a@example.com', name: 'A', role: 'ADMIN' };

let ctx: React.ContextType<typeof AuthContext>;
function Probe() {
  const value = useContext(AuthContext);
  useEffect(() => {
    ctx = value;
  });
  return null;
}

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
  );
  sessionFetch.mockImplementation(
    () => new Promise<unknown>(resolve => calls.push({ resolve }))
  );
});
afterEach(() => {
  cleanup();
  calls.length = 0;
  sessionFetch.mockReset();
  vi.unstubAllGlobals();
});

async function mount() {
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );
  await waitFor(() => expect(calls).toHaveLength(1)); // the mount probe
}

describe('AuthProvider logout and requests in flight', () => {
  it('a check started before logout does not set the user after it', async () => {
    await mount();
    await act(async () => {
      await ctx!.logout();
    });
    await act(async () => {
      calls[0]!.resolve(ok({ user, token: 'ws-1' }));
    });
    expect(ctx!.user).toBeNull();
    expect(ctx!.token).toBeNull();
  });

  it('a WebSocket token refresh started before logout does not restore the token', async () => {
    await mount();
    await act(async () => {
      calls[0]!.resolve(ok({ user, token: null }));
    });
    await waitFor(() => expect(ctx!.user).toEqual(user));
    act(() => {
      void ctx!.refreshWsToken();
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => {
      await ctx!.logout();
    });
    await act(async () => {
      calls[1]!.resolve(ok({ token: 'ws-2' }));
    });
    expect(ctx!.user).toBeNull();
    expect(ctx!.token).toBeNull();
  });

  it('a WebSocket token refresh still applies when nothing newer happened', async () => {
    await mount();
    await act(async () => {
      calls[0]!.resolve(ok({ user, token: null }));
    });
    act(() => {
      void ctx!.refreshWsToken();
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => {
      calls[1]!.resolve(ok({ token: 'ws-3' }));
    });
    await waitFor(() => expect(ctx!.token).toBe('ws-3'));
  });
});
