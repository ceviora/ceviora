import { describe, expect, it } from 'vitest';
import {
  FINDINGS_LOCK_TIMEOUT_MS,
  findingsLockTimeoutMs,
  type CheckContext,
} from '@/app/lib/supply-chain/check-service';

const ctx = (lockTimeoutLimitMs?: number) =>
  ({
    projectId: 'p',
    tokenId: 't',
    now: new Date(),
    lockTimeoutLimitMs,
  }) as CheckContext;

describe('findingsLockTimeoutMs', () => {
  it('is 2 s unless the API client lock_timeout is shorter (never widened)', () => {
    expect(findingsLockTimeoutMs(ctx())).toBe(FINDINGS_LOCK_TIMEOUT_MS);
    expect(findingsLockTimeoutMs(ctx(10_000))).toBe(2_000);
    expect(findingsLockTimeoutMs(ctx(2_000))).toBe(2_000);
    expect(findingsLockTimeoutMs(ctx(500))).toBe(500);
    expect(findingsLockTimeoutMs(ctx(100))).toBe(100);
  });
});
