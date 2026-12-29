'use client';

import { useEffect, useRef } from 'react';
import { io, type Socket } from 'socket.io-client';
import { sessionFetch } from '@/app/lib/http/session-fetch';
import { useAuth } from './useAuth';

/** The payload of the `notification` event for a stored notification (suspicious-delivery.ts): a hint, not the data. */
export interface UserNotificationSignal {
  kind: 'user-notification';
  id: string;
}

const LOCK_NAME = 'ceviora-notification-signal';
const CHANNEL_NAME = 'ceviora-notification-signal';
/** Waits before asking for a new websocket token after the server ended or refused the connection (backoff, then give up). */
const TOKEN_RETRY_DELAYS_MS = [1000, 2000];

function socketOrigin(): string | undefined {
  return (
    process.env['NEXT_PUBLIC_APP_URL'] ||
    (typeof window !== 'undefined' ? window.location.origin : undefined)
  );
}

/**
 * Calls `onSignal` when the server says a notification was stored for this user (PTL-8'). The bell reads
 * GET /api/notifications on it; the event carries no notification text. Deliberately not `useSocket`: that hook keeps
 * the in-memory alert list of /dashboard/notifications and plays sounds / asks for browser permission, none of which
 * belongs to the top bar. Other `notification` events (alerts) also trigger a read; that is harmless.
 *
 * One Socket.IO connection per browser, not per tab (the server allows a few connections per user, and every
 * dashboard tab has a bell): the tab that holds the Web Lock `ceviora-notification-signal` is the leader and owns the
 * socket; it relays each signal to the other tabs over a BroadcastChannel (same origin, no payload). When the leader
 * closes, the lock passes to a waiting tab, which connects. A browser without Web Locks connects in every tab.
 */
export function useNotificationSignal(onSignal: () => void): void {
  const auth = useAuth();
  const token = auth?.token;
  const userId = auth?.user?.id;
  const callback = useRef(onSignal);

  useEffect(() => {
    callback.current = onSignal;
  });

  useEffect(() => {
    if (!userId || !token || token === 'authenticated') return;
    let closed = false;
    let socket: Socket | null = null;
    let releaseLock: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    const abort = new AbortController();
    const channel =
      typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel(CHANNEL_NAME)
        : null;
    channel?.addEventListener('message', () => callback.current());

    const reconnectWithNewToken = () => {
      if (closed || retryTimer || retries >= TOKEN_RETRY_DELAYS_MS.length)
        return;
      const delay = TOKEN_RETRY_DELAYS_MS[retries++]!;
      retryTimer = setTimeout(async () => {
        retryTimer = undefined;
        let connected = false;
        try {
          const response = await sessionFetch('/api/auth/websocket-token', {
            method: 'POST',
          });
          if (response.ok && !closed && socket) {
            const body = (await response.json()) as { token?: unknown };
            if (typeof body.token === 'string' && !closed) {
              socket.auth = { token: body.token };
              socket.connect();
              connected = true;
            }
          }
        } catch {
          // offline, or the session is over: handled below like any other failed request
        }
        // A failed request ends nothing by itself (no event follows it): ask again, within the same retry limit
        if (!connected && !closed) reconnectWithNewToken();
      }, delay);
    };

    const lead = () => {
      socket = io(socketOrigin(), {
        path: '/socket.io/',
        transports: ['websocket', 'polling'],
        auth: { token },
        reconnection: true,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        reconnectionAttempts: 5,
      });
      const signal = () => {
        callback.current();
        channel?.postMessage('signal');
      };
      socket.on('notification', signal);
      // After a reconnect an event may have been missed: read again
      socket.on('connect', () => {
        retries = 0;
        signal();
      });
      // The server ended the connection (its token check, or sockets closed after a sign-out) or refused the
      // handshake: socket.io does not reconnect by itself, and the token it holds is the one that was refused.
      socket.on('disconnect', (reason: string) => {
        if (reason === 'io server disconnect') reconnectWithNewToken();
      });
      // `active` is false when socket.io-client will not retry by itself, which is the server refusing the handshake;
      // a transport error (server down, network) is retried by the client with the token it has.
      socket.on('connect_error', () => {
        if (!socket?.active) reconnectWithNewToken();
      });
    };

    const locks =
      typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (locks) {
      locks
        .request(
          LOCK_NAME,
          { signal: abort.signal },
          () =>
            new Promise<void>(resolve => {
              if (closed) return resolve();
              releaseLock = resolve;
              lead();
            })
        )
        .catch(() => undefined); // aborted while waiting: this tab left before it became the leader
    } else {
      lead();
    }

    return () => {
      closed = true;
      clearTimeout(retryTimer);
      abort.abort();
      releaseLock?.();
      socket?.disconnect();
      channel?.close();
    };
  }, [userId, token]);
}
