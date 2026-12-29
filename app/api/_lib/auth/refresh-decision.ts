/**
 * The decisions of POST /api/auth/refresh that do not need I/O (ADR-0027), so the route is a sequence of steps and
 * each rule is tested on its own. The clock is a parameter.
 */
import { REFRESH_RACE_WINDOW_MS, type SessionRow } from './session-store';

export type SessionVerdict = 'ok' | 'invalid' | 'revoked';

/**
 * Whether the row can be refreshed by a token of `sub`: it exists, belongs to `sub`, is not revoked and not past its
 * absolute expiry. `revoked` (a revoked row) and `invalid` (anything else) differ only for the metric.
 */
export function classifySession(
  session: Pick<
    SessionRow,
    'userId' | 'revokedAt' | 'isActive' | 'expiresAt'
  > | null,
  sub: string,
  now: Date
): SessionVerdict {
  if (!session || session.userId !== sub) return 'invalid';
  if (session.revokedAt || !session.isActive) return 'revoked';
  if (session.expiresAt <= now) return 'invalid';
  return 'ok';
}

/**
 * Whether a refresh token can be signed at `signedAt` for a session that ends at `expiresAt`: the same rule as
 * `signRefreshToken` (iat is `signedAt` rounded down to the second, and less than a second of lifetime left cannot be
 * signed). A session this close to its absolute expiry is over, so the route answers 401 rather than a signing failure.
 */
export function canSignRefreshToken(expiresAt: Date, signedAt: Date): boolean {
  return (
    expiresAt.getTime() - Math.floor(signedAt.getTime() / 1000) * 1000 >= 1000
  );
}

export type JtiVerdict = 'current' | 'raced' | 'reuse';

/**
 * Where a token's `jti` stands against the row. `current` is the live generation. `raced` is the loser of a race:
 * exactly the PREVIOUS generation (`refreshToken`), within the window of the rotation. Every other jti that is not
 * current is a `reuse` (a token rotated away earlier, or one from long ago, however recent the last rotation): a copy
 * of it exists somewhere.
 */
export function classifyStaleJti(
  jti: string,
  session: Pick<SessionRow, 'token' | 'refreshToken' | 'updatedAt'>,
  now: Date
): JtiVerdict {
  if (jti === session.token) return 'current';
  if (
    session.refreshToken !== null &&
    jti === session.refreshToken &&
    now.getTime() - session.updatedAt.getTime() <= REFRESH_RACE_WINDOW_MS
  )
    return 'raced';
  return 'reuse';
}
