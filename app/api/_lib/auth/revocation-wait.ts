import { setTimeout as delay } from 'node:timers/promises';
import { msUntilNextSecondAfterRevocation } from './token-revocation';

/**
 * The time to sign an access token at (and whether it had to wait), given the user's `tokensValidAfter`: now, or (when now is in the same second as
 * the cut-off) the first instant of the next second, at most one second later. The wait happens here, outside any
 * transaction or row lock. A timer that fires a little early is waited out again (a few rounds at most).
 */
export async function clockAfterRevocation(
  revokedAt: Date | null | undefined
): Promise<{ at: Date; waited: boolean }> {
  let now = new Date();
  let waited = false;
  for (let round = 0; round < 3; round += 1) {
    const ms = msUntilNextSecondAfterRevocation(now.getTime(), revokedAt);
    if (ms <= 0) break;
    waited = true;
    await delay(ms);
    now = new Date();
  }
  return { at: now, waited };
}
