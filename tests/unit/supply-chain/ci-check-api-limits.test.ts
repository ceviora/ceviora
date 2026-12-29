/**
 * The limits of a check from what the API client runs with (ADR-0023 section 7): narrowed, never widened, and 0 (the app
 * sets none, outside production) is no ceiling.
 */
import { describe, expect, it } from 'vitest';
import {
  FINDINGS_LOCK_TIMEOUT_MS,
  ciCheckApiLimits,
  findingsLockTimeoutMs,
  type CheckContext,
} from '@/app/lib/supply-chain/check-service';

const lockOf = (lockTimeoutLimitMs: number | undefined) =>
  findingsLockTimeoutMs({
    projectId: 'p',
    tokenId: 't',
    now: new Date(),
    lockTimeoutLimitMs,
  } as CheckContext);

describe('ciCheckApiLimits', () => {
  it('statement 0 leaves the check its own value (10 s by default, or CI_CHECK_STATEMENT_TIMEOUT_MS)', () => {
    expect(ciCheckApiLimits(0, 10_000, {}).statementTimeoutMs).toBe(10_000);
    expect(
      ciCheckApiLimits(0, 10_000, { CI_CHECK_STATEMENT_TIMEOUT_MS: '30000' })
        .statementTimeoutMs
    ).toBe(30_000);
  });

  it('lock 0 leaves the findings lock at 2 s', () => {
    const { lockTimeoutLimitMs } = ciCheckApiLimits(15_000, 0, {});
    expect(lockTimeoutLimitMs).toBeUndefined();
    expect(lockOf(lockTimeoutLimitMs)).toBe(FINDINGS_LOCK_TIMEOUT_MS);
  });

  it('a positive value is the smaller of the two', () => {
    expect(ciCheckApiLimits(5_000, 500, {}).statementTimeoutMs).toBe(5_000);
    expect(ciCheckApiLimits(15_000, 500, {}).statementTimeoutMs).toBe(10_000);
    expect(
      ciCheckApiLimits(5_000, 500, { CI_CHECK_STATEMENT_TIMEOUT_MS: '9000' })
        .statementTimeoutMs
    ).toBe(5_000);
    expect(lockOf(ciCheckApiLimits(15_000, 500, {}).lockTimeoutLimitMs)).toBe(
      500
    );
    expect(
      lockOf(ciCheckApiLimits(15_000, 10_000, {}).lockTimeoutLimitMs)
    ).toBe(2_000);
  });
});
