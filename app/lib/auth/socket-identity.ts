import { rateLimitIpKey } from '../../../lib/client-ip';
import { isDevAuthBypassEnabled } from '../../api/_lib/auth/dev-bypass';

export interface AnonymousSocketIdentity {
  isAuthenticated: false;
  userId: string | null;
  user: null;
}

/**
 * Identity of a Socket.IO connection that sent no token. The client-supplied `auth.userId` is trusted only with the
 * explicit development opt-in (DEV_AUTH_BYPASS=true, outside production, loopback only); otherwise it is ignored, so an anonymous
 * client cannot pick the `user:<id>` room of somebody else and receive their events.
 */
export function resolveAnonymousSocketIdentity(
  handshakeAuth: { userId?: unknown } | undefined,
  remoteAddress?: string
): AnonymousSocketIdentity {
  const claimed = handshakeAuth?.userId;
  if (
    isDevAuthBypassEnabled(remoteAddress ?? '') &&
    typeof claimed === 'string' &&
    claimed.length > 0 &&
    claimed.length <= 128
  ) {
    return { isAuthenticated: false, userId: claimed, user: null };
  }
  return { isAuthenticated: false, userId: null, user: null };
}

/**
 * May a connection that sent no token be accepted at all? Only under the explicit development opt-in (DEV_AUTH_BYPASS=true,
 * outside production, loopback only). The only client (hooks/useNotificationSignal.ts) always sends a token, so
 * everywhere else a handshake without one is refused before it takes a connection slot.
 */
export function anonymousSocketAllowed(remoteAddress?: string): boolean {
  return isDevAuthBypassEnabled(remoteAddress ?? '');
}

/** The personal room of a connection, or null for an anonymous one (never `user:null`). */
export function personalRoom(userId: unknown): string | null {
  return typeof userId === 'string' && userId.length > 0
    ? `user:${userId}`
    : null;
}

/**
 * May this connection act as `socket.data.userId` (acknowledge alerts, change notification preferences, subscribe to
 * a target)? Only an authenticated connection (a verified token), or an anonymous one under the explicit development
 * opt-in (DEV_AUTH_BYPASS=true), and in both cases only with a user id. Defence in depth: an anonymous connection
 * already has no user id outside the opt-in, so the handlers did not reach the database by luck of the schema.
 */
export function canActAsUser(
  data:
    | { isAuthenticated?: unknown; userId?: unknown; remoteAddress?: unknown }
    | undefined
): boolean {
  if (!data || typeof data.userId !== 'string' || data.userId.length === 0)
    return false;
  return (
    data.isAuthenticated === true ||
    isDevAuthBypassEnabled(
      typeof data.remoteAddress === 'string' ? data.remoteAddress : ''
    )
  );
}

/** The part of a Socket.IO server that disconnectUserSockets needs. */
export interface SocketServerLike {
  in(room: string): { disconnectSockets(close?: boolean): unknown };
}

/**
 * Disconnect every connected socket of a user (after a password change: their tokens are revoked, and a connection
 * authenticated by a revoked token must not keep receiving events). `io.in(room).disconnectSockets()` is
 * cluster-wide with the Redis adapter (it is broadcast to the other nodes), so it also reaches sockets held by
 * another server process. `server.ts` sets `globalThis.io`; false when this process has no Socket.IO server
 * (a worker, a test) or the user has no personal room.
 */
export function disconnectUserSockets(
  userId: string,
  io: SocketServerLike | undefined = (globalThis as { io?: SocketServerLike })
    .io
): boolean {
  const room = personalRoom(userId);
  if (!io || !room) return false;
  io.in(room).disconnectSockets(true);
  return true;
}

/** The key of the per-address handshake limit: an IPv6 address counts as its /64 (an IPv4 address as itself). */
export function socketHandshakeIpKey(clientIp: string): string {
  return `ip:${rateLimitIpKey(clientIp)}`;
}
