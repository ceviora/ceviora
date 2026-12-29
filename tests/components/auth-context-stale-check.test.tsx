/** AuthProvider: only the latest checkAuth call may set state (a late 401 from the mount probe must not undo a refresh). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { useContext, useEffect } from 'react';
import { AuthContext, AuthProvider } from '@/contexts/AuthContext';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

const sessionFetch = vi.fn();
vi.mock('@/app/lib/http/session-fetch', () => ({
  sessionFetch: (...args: unknown[]) => sessionFetch(...args),
}));

type Resolver = (r: unknown) => void;
const pending: Resolver[] = [];
const user = { id: 'u1', email: 'a@example.com', name: 'A', role: 'ADMIN' };

function respond(i: number, status: number, body: unknown) {
  pending[i]!({ ok: status === 200, status, json: async () => body });
}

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
  pending.length = 0;
  sessionFetch.mockReset();
});

async function mount() {
  sessionFetch.mockImplementation(
    () => new Promise<unknown>(resolve => pending.push(resolve))
  );
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );
  await waitFor(() => expect(pending).toHaveLength(1)); // the mount probe
}

describe('AuthProvider checkAuth ordering', () => {
  it('keeps the user of the newer check when the older one answers 401 last', async () => {
    await mount();
    let refresh!: Promise<void>;
    act(() => {
      refresh = ctx!.refreshAuth();
    });
    await waitFor(() => expect(pending).toHaveLength(2));

    await act(async () => {
      respond(1, 200, { user, token: null });
      await refresh;
    });
    expect(ctx!.user).toEqual(user);

    await act(async () => {
      respond(0, 401, {});
      await Promise.resolve();
    });
    expect(ctx!.user).toEqual(user);
  });

  it('still applies a 401 when it is the latest check', async () => {
    await mount();
    await act(async () => {
      respond(0, 200, { user, token: null });
      await Promise.resolve();
    });
    await waitFor(() => expect(ctx!.user).toEqual(user));
    let refresh!: Promise<void>;
    act(() => {
      refresh = ctx!.refreshAuth();
    });
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      respond(1, 401, {});
      await refresh;
    });
    expect(ctx!.user).toBeNull();
  });
});
