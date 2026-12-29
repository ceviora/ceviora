/** AuthProvider: an older checkAuth that fails or reads its body late must not undo the newer check's user. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useContext, useEffect } from 'react';
import { AuthContext, AuthProvider } from '@/contexts/AuthContext';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const sessionFetch = vi.fn();
vi.mock('@/app/lib/http/session-fetch', () => ({
  sessionFetch: (...args: unknown[]) => sessionFetch(...args),
}));

interface Call {
  resolve: (r: unknown) => void;
  reject: (e: unknown) => void;
}
const calls: Call[] = [];
const user = { id: 'u1', email: 'a@example.com', name: 'A', role: 'ADMIN' };

let ctx: React.ContextType<typeof AuthContext>;
function Probe() {
  const value = useContext(AuthContext);
  useEffect(() => {
    ctx = value;
  });
  return null;
}

afterEach(() => {
  cleanup();
  calls.length = 0;
  sessionFetch.mockReset();
});

async function mount() {
  sessionFetch.mockImplementation(
    () =>
      new Promise<unknown>((resolve, reject) => calls.push({ resolve, reject }))
  );
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );
  await waitFor(() => expect(calls).toHaveLength(1)); // the mount probe
}

/** The mount probe is call 0 (the older one); refreshAuth starts call 1 (the newer one) and succeeds. */
async function newerCheckSucceeds() {
  let refresh!: Promise<void>;
  act(() => {
    refresh = ctx!.refreshAuth();
  });
  await waitFor(() => expect(calls).toHaveLength(2));
  await act(async () => {
    calls[1]!.resolve({
      ok: true,
      status: 200,
      json: async () => ({ user, token: null }),
    });
    await refresh;
  });
  expect(ctx!.user).toEqual(user);
}

describe('AuthProvider checkAuth ordering: late failures', () => {
  it('keeps the user when an older check rejects (network error) after a newer one succeeded', async () => {
    await mount();
    await newerCheckSucceeds();

    await act(async () => {
      calls[0]!.reject(new Error('network down'));
      await Promise.resolve();
    });
    expect(ctx!.user).toEqual(user);
  });

  it('keeps the user when an older check reads its body late (response.json() resolves after the newer check)', async () => {
    await mount();
    let releaseBody!: (v: unknown) => void;
    const body = new Promise<unknown>(resolve => (releaseBody = resolve));
    // the older response arrives (ok) but its body is still being read
    await act(async () => {
      calls[0]!.resolve({ ok: true, status: 200, json: () => body });
      await Promise.resolve();
    });
    await newerCheckSucceeds();

    await act(async () => {
      releaseBody({ user: null, token: null });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ctx!.user).toEqual(user);
  });
});
