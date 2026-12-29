/**
 * Server-side revocation of access tokens, with no Next.js dependency so the custom server (Socket.IO handshake)
 * and the HTTP routes (resolveUserFromToken) apply the same rule.
 *
 * A token is rejected when it was issued (`iat`, whole seconds) at or before the second of the user's
 * `passwordChangedAt` or `tokensValidAfter` (the same rule for both; the later one is the boundary in effect). A password
 * change therefore ends every earlier session, including the one that changed it; signing a session out (or a replayed
 * refresh token) ends every access token issued so far.
 * `<=` rather than `<` because `iat` has one-second resolution: a token issued earlier in the same second as the
 * change cannot be told apart from one issued after it, so fail closed (a login within the same second as the change
 * has to be repeated). Without a revocation time nothing is revoked; with one, a token without a numeric `iat`
 * is rejected. The comparison assumes the clocks of the app servers are NTP-synchronised.
 */
export function isIssuedBeforeRevocation(
  iat: unknown,
  revokedAt: Date | null | undefined
): boolean {
  if (!revokedAt) return false;
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return true;
  return iat <= Math.floor(revokedAt.getTime() / 1000);
}

/** Tolerated clock skew for an `iat` in the future (seconds). */
export const MAX_IAT_FUTURE_SKEW_SECONDS = 60;

/**
 * True for an `iat` further in the future than the tolerated skew. Such a token cannot have been signed by this
 * server, and a far-future `iat` would stay "after" any later passwordChangedAt, i.e. it would never be revoked.
 */
export function isIssuedInTheFuture(
  iat: unknown,
  nowMs: number = Date.now()
): boolean {
  return (
    typeof iat === 'number' &&
    Number.isFinite(iat) &&
    iat > Math.floor(nowMs / 1000) + MAX_IAT_FUTURE_SKEW_SECONDS
  );
}

/**
 * Milliseconds to wait before a token signed now is not "issued at or before" `revokedAt` (0 when none is needed).
 * `iat` has one-second resolution, so a token signed in the same second as the revocation is rejected
 * (isIssuedBeforeRevocation). The caller waits for the next second and signs after that; `iat` is never moved
 * forward, which would make a token for a time after the cut-off. A cut-off further ahead of the clock (a node with
 * a fast clock wrote it) needs more than one second, so it is not waited for: the wait is at most one second.
 */
export function msUntilNextSecondAfterRevocation(
  nowMs: number,
  revokedAt: Date | null | undefined
): number {
  if (!revokedAt) return 0;
  const second = Math.floor(nowMs / 1000);
  if (second !== Math.floor(revokedAt.getTime() / 1000)) return 0;
  return (second + 1) * 1000 - nowMs;
}
