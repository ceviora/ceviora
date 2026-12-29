import {
  resolveUserFromToken,
  type RequestUser,
  type UserResolutionFailure,
} from '../../api/_lib/auth/user-resolution';

/** Longest handshake token accepted (a signed JWT of this server is far shorter). */
export const MAX_SOCKET_TOKEN_LENGTH = 2048;

export type SocketHandshakeResult =
  | { ok: true; user: RequestUser }
  | { ok: false; reason: UserResolutionFailure; message: string };

/** Message sent to the client. Same wording as before the handshake used resolveUserFromToken; no detail about why. */
export function handshakeFailureMessage(reason: UserResolutionFailure): string {
  switch (reason) {
    case 'user-not-found':
    case 'user-locked':
      return 'User not found';
    case 'unavailable':
      return 'Authentication failed';
    default:
      return 'Invalid token';
  }
}

/**
 * The Socket.IO handshake resolves the user exactly like an HTTP request (resolveUserFromToken: claims -> database ->
 * not deleted / locked / revoked -> database role), instead of a path of its own. It accepts access tokens and
 * websocket tokens (POST /api/auth/websocket-token); refresh tokens, tokens of another key, expired tokens and
 * tokens issued before the last password change are refused. Has no Next.js dependency (server.ts bundles it).
 */
export async function authenticateSocketToken(
  token: unknown
): Promise<SocketHandshakeResult> {
  if (
    typeof token !== 'string' ||
    !token ||
    token.length > MAX_SOCKET_TOKEN_LENGTH
  ) {
    return {
      ok: false,
      reason: 'invalid-token',
      message: handshakeFailureMessage('invalid-token'),
    };
  }
  const resolution = await resolveUserFromToken(token, {
    accept: ['access', 'websocket'],
  });
  if (resolution.ok === true) return resolution;
  return {
    ok: false,
    reason: resolution.reason,
    message: handshakeFailureMessage(resolution.reason),
  };
}

/**
 * The reason when the token is now definitely refused (revoked, user gone or locked, invalid), else null. A lookup
 * that is only unavailable is not a refusal. For the check after the connection joined its rooms: a sign-out that
 * committed between the handshake check and the join is not covered by `disconnectUserSockets`.
 */
export async function socketTokenRefusal(
  token: unknown
): Promise<UserResolutionFailure | null> {
  const result = await authenticateSocketToken(token);
  return result.ok === false && result.reason !== 'unavailable'
    ? result.reason
    : null;
}

/**
 * The token a handshake presents: `auth.token` first, else the `Authorization: Bearer` header. The one place that
 * reads it, for the handshake middleware and for the check after the connection joined its rooms.
 */
export function handshakeToken(handshake: {
  auth?: Record<string, unknown> | undefined;
  headers: { authorization?: string | undefined };
}): unknown {
  return (
    handshake.auth?.['token'] ||
    handshake.headers.authorization?.replace('Bearer ', '')
  );
}
