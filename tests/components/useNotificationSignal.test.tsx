/**
 * One Socket.IO connection per browser (CRO-2): the tab that holds the Web Lock owns the socket and relays the signals
 * to the other tabs over a BroadcastChannel; when it closes, the next tab takes over.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

const sockets: Array<{
  handlers: Record<string, () => void>;
  disconnect: ReturnType<typeof vi.fn>;
}> = [];
vi.mock('socket.io-client', () => ({
  io: vi.fn(() => {
    const socket = {
      handlers: {} as Record<string, () => void>,
      on(event: string, handler: () => void) {
        socket.handlers[event] = handler;
      },
      off() {},
      disconnect: vi.fn(),
    };
    sockets.push(socket);
    return socket;
  }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ token: 'jwt-token', user: { id: 'u1' } }),
}));

import { io } from 'socket.io-client';
import { useNotificationSignal } from '@/hooks/useNotificationSignal';

/** The Web Locks API as far as the hook uses it: one holder, the others wait in order; abort leaves the queue. */
function fakeLocks() {
  const queue: Array<() => void> = [];
  let held = false;
  const grantNext = () => {
    held = false;
    queue.shift()?.();
  };
  return {
    request: (
      _name: string,
      options: { signal: AbortSignal },
      callback: () => Promise<void>
    ) =>
      new Promise<void>((resolve, reject) => {
        const run = () => {
          held = true;
          callback().then(() => {
            grantNext();
            resolve();
          });
        };
        if (!held) return run();
        const entry = run;
        queue.push(entry);
        options.signal.addEventListener('abort', () => {
          const i = queue.indexOf(entry);
          if (i >= 0) queue.splice(i, 1);
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
  };
}

class FakeChannel {
  static all = new Set<FakeChannel>();
  listeners: Array<() => void> = [];
  constructor() {
    FakeChannel.all.add(this);
  }
  addEventListener(_type: string, listener: () => void) {
    this.listeners.push(listener);
  }
  postMessage() {
    for (const other of FakeChannel.all)
      if (other !== this) other.listeners.forEach(l => l());
  }
  close() {
    FakeChannel.all.delete(this);
  }
}

function Tab({ onSignal }: { onSignal: () => void }) {
  useNotificationSignal(onSignal);
  return null;
}

beforeEach(() => {
  sockets.length = 0;
  vi.mocked(io).mockClear();
  FakeChannel.all.clear();
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  Object.defineProperty(navigator, 'locks', {
    value: fakeLocks(),
    configurable: true,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, 'locks', {
    value: undefined,
    configurable: true,
  });
});

describe('useNotificationSignal', () => {
  it('opens one socket for two tabs; the leader relays a signal to the other tab', async () => {
    const first = vi.fn();
    const second = vi.fn();
    await act(async () => {
      render(<Tab onSignal={first} />);
      render(<Tab onSignal={second} />);
    });
    expect(io).toHaveBeenCalledTimes(1);

    await act(async () => sockets[0]!.handlers['notification']!());
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('the next tab connects when the leader closes', async () => {
    let leader!: ReturnType<typeof render>;
    await act(async () => {
      leader = render(<Tab onSignal={vi.fn()} />);
      render(<Tab onSignal={vi.fn()} />);
    });
    expect(io).toHaveBeenCalledTimes(1);

    await act(async () => leader.unmount());

    expect(sockets[0]!.disconnect).toHaveBeenCalled();
    expect(io).toHaveBeenCalledTimes(2);
  });

  it('connects directly in a browser without Web Locks', async () => {
    Object.defineProperty(navigator, 'locks', {
      value: undefined,
      configurable: true,
    });
    await act(async () => {
      render(<Tab onSignal={vi.fn()} />);
    });
    expect(io).toHaveBeenCalledTimes(1);
  });
});
