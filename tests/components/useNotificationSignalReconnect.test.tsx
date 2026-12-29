/**
 * After a sign-out the server ends the socket (`io server disconnect`) or refuses the handshake (`connect_error`): the
 * hook asks for a new websocket token and reconnects, with a backoff and a limit (CRO-2 / TPA-6 of the #288 audit).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

type Handler = (...args: unknown[]) => void;
const sockets: Array<{
  handlers: Record<string, Handler>;
  auth: unknown;
  active: boolean;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}> = [];
vi.mock('socket.io-client', () => ({
  io: vi.fn((_origin: unknown, options: { auth: unknown }) => {
    const socket = {
      handlers: {} as Record<string, Handler>,
      auth: options.auth,
      active: false,
      connect: vi.fn(),
      disconnect: vi.fn(),
      on(event: string, handler: Handler) {
        socket.handlers[event] = handler;
      },
    };
    sockets.push(socket);
    return socket;
  }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ token: 'jwt', user: { id: 'u1' } }),
}));
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/app/lib/http/session-fetch', () => ({ sessionFetch: fetchMock }));

import { useNotificationSignal } from '@/hooks/useNotificationSignal';

function Probe() {
  useNotificationSignal(() => undefined);
  return null;
}
const tokenResponse = (token = 'ws-new') =>
  Promise.resolve(new Response(JSON.stringify({ token }), { status: 200 }));

beforeEach(() => {
  vi.useFakeTimers();
  sockets.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal('navigator', { ...navigator, locks: undefined });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useNotificationSignal: reconnecting with a new websocket token', () => {
  it('after `io server disconnect`, fetches a new token after 1 s and reconnects with it', async () => {
    fetchMock.mockImplementation(() => tokenResponse());
    render(<Probe />);
    const socket = sockets[0]!;
    socket.handlers['disconnect']!('io server disconnect');
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/auth/websocket-token', {
      method: 'POST',
    });
    expect(socket.auth).toEqual({ token: 'ws-new' });
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it('does not react to the reasons socket.io recovers from by itself', async () => {
    render(<Probe />);
    sockets[0]!.handlers['disconnect']!('transport close');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('after connect_error, retries with backoff (1 s, then 2 s) and gives up after that', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(new Response('{}', { status: 401 }))
    );
    render(<Probe />);
    const socket = sockets[0]!;
    socket.handlers['connect_error']!(new Error('Authentication error'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    socket.handlers['connect_error']!(new Error('Authentication error'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    socket.handlers['connect_error']!(new Error('Authentication error'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(socket.connect).not.toHaveBeenCalled();
  });

  it('a successful connect resets the retry budget', async () => {
    fetchMock.mockImplementation(() => tokenResponse());
    render(<Probe />);
    const socket = sockets[0]!;
    for (let i = 0; i < 3; i++) {
      socket.handlers['disconnect']!('io server disconnect');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      socket.handlers['connect']!();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does nothing after the hook unmounted', async () => {
    fetchMock.mockImplementation(() => tokenResponse());
    render(<Probe />);
    const socket = sockets[0]!;
    socket.handlers['disconnect']!('io server disconnect');
    cleanup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(socket.connect).not.toHaveBeenCalled();
  });

  it('a failed token request is asked again (budget of 2): disconnect, fetch rejects, 2 s later the second fetch, then connect', async () => {
    fetchMock
      .mockImplementationOnce(() => Promise.reject(new Error('offline')))
      .mockImplementation(() => tokenResponse());
    render(<Probe />);
    const socket = sockets[0]!;
    socket.handlers['disconnect']!('io server disconnect');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(socket.connect).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(socket.auth).toEqual({ token: 'ws-new' });
    expect(socket.connect).toHaveBeenCalledTimes(1);
    socket.handlers['connect']!();
  });

  it.each([
    [
      'a non-OK answer',
      () => Promise.resolve(new Response('{}', { status: 500 })),
    ],
    [
      'an answer without a token string',
      () => Promise.resolve(new Response('{"token":1}', { status: 200 })),
    ],
  ])(
    '%s is asked again too, and the chain stops at the budget',
    async (_n, answer) => {
      fetchMock.mockImplementation(answer);
      render(<Probe />);
      const socket = sockets[0]!;
      socket.handlers['disconnect']!('io server disconnect');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(socket.connect).not.toHaveBeenCalled();
    }
  );

  it('connect_error while socket.io retries by itself (socket.active) does not ask for a token', async () => {
    render(<Probe />);
    const socket = sockets[0]!;
    socket.active = true;
    socket.handlers['connect_error']!(new Error('xhr poll error'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
