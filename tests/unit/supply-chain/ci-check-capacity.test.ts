// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CI_CHECK_MAX_CONCURRENCY,
  ciCheckInFlight,
  ciCheckMaxConcurrency,
  ciCheckTeamLimit,
  tryAcquireCiCheckSlot,
} from '@/app/lib/supply-chain/ci-check-capacity';
import { DbTimeoutError } from '@/app/lib/supply-chain/check-service';
import {
  recordCiCheckRejected,
  ciCheckRejected,
} from '@/app/lib/supply-chain/metrics';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import { metricsRegistry } from '@/app/lib/monitoring/metrics';

describe('CI check concurrency limit', () => {
  it('defaults to 4 and reads CI_CHECK_MAX_CONCURRENCY', () => {
    expect(DEFAULT_CI_CHECK_MAX_CONCURRENCY).toBe(4);
    expect(ciCheckMaxConcurrency({})).toBe(4);
    expect(ciCheckMaxConcurrency({ CI_CHECK_MAX_CONCURRENCY: '8' })).toBe(8);
    expect(ciCheckMaxConcurrency({ CI_CHECK_MAX_CONCURRENCY: ' 2 ' })).toBe(2);
  });

  it.each(['0', '-1', '1.5', 'abc', '', '1e3', '99999999999999999999'])(
    'falls back to the default for %j',
    value => {
      expect(ciCheckMaxConcurrency({ CI_CHECK_MAX_CONCURRENCY: value })).toBe(
        4
      );
    }
  );

  it('lets a team hold half of the slots, and at least one', () => {
    expect(ciCheckTeamLimit(8)).toBe(4);
    expect(ciCheckTeamLimit(4)).toBe(2);
    expect(ciCheckTeamLimit(3)).toBe(1);
    expect(ciCheckTeamLimit(1)).toBe(1);
  });

  it('hands out slots up to the limit and refuses the next without waiting', () => {
    const slots = [1, 2].map(() => tryAcquireCiCheckSlot('a', 4));
    const other = [1, 2].map(() => tryAcquireCiCheckSlot('b', 4));
    expect([...slots, ...other].every(s => typeof s === 'function')).toBe(true);
    expect(tryAcquireCiCheckSlot('c', 4)).toBeNull(); // 4 of 4 taken
    expect(ciCheckInFlight()).toBe(4);

    slots[0]!();
    expect(ciCheckInFlight()).toBe(3);
    const again = tryAcquireCiCheckSlot('c', 4);
    expect(again).not.toBeNull();
    for (const release of [slots[1], ...other, again]) release!();
    expect(ciCheckInFlight()).toBe(0);
  });

  it("keeps one team from taking more than half: team A holds 4 of 8, team B still gets one, A's 5th is refused", () => {
    const a = [1, 2, 3, 4].map(() => tryAcquireCiCheckSlot('team-a', 8));
    expect(a.every(s => typeof s === 'function')).toBe(true);

    expect(tryAcquireCiCheckSlot('team-a', 8)).toBeNull();
    const b = tryAcquireCiCheckSlot('team-b', 8);
    expect(b).not.toBeNull();

    // A slot given back frees the team's share again
    a[0]!();
    const a5 = tryAcquireCiCheckSlot('team-a', 8);
    expect(a5).not.toBeNull();
    for (const release of [...a.slice(1), a5, b]) release!();
    expect(ciCheckInFlight()).toBe(0);
    // Nothing is left behind for a team that holds nothing
    const solo = tryAcquireCiCheckSlot('team-a', 2);
    expect(solo).not.toBeNull();
    expect(tryAcquireCiCheckSlot('team-a', 2)).toBeNull(); // limit 1
    solo!();
    expect(ciCheckInFlight()).toBe(0);
  });

  it('gives a slot back once even when release is called twice', () => {
    const a = tryAcquireCiCheckSlot('x', 4)!;
    const b = tryAcquireCiCheckSlot('x', 4)!;
    a();
    a();
    expect(ciCheckInFlight()).toBe(1);
    const c = tryAcquireCiCheckSlot('x', 4); // the team's second slot is free again, a third is not
    expect(c).not.toBeNull();
    expect(tryAcquireCiCheckSlot('x', 4)).toBeNull();
    b();
    c!();
    expect(ciCheckInFlight()).toBe(0);
  });

  it('returns the slot when the work throws (try / finally)', async () => {
    const run = async () => {
      const release = tryAcquireCiCheckSlot('t', 1);
      if (!release) throw new Error('refused');
      try {
        throw new Error('boom');
      } finally {
        release();
      }
    };
    await expect(run()).rejects.toThrow('boom');
    await expect(run()).rejects.toThrow('boom'); // not 'refused'
  });
});

describe('refund of a token allowance', () => {
  it('gives back one check, never below zero', () => {
    ciRateLimit.reset();
    const id = 'token-refund';
    for (let i = 0; i < 30; i++)
      expect(ciRateLimit.overTokenLimit(id)).toBe(false);
    ciRateLimit.refundToken(id);
    expect(ciRateLimit.overTokenLimit(id)).toBe(false); // the 30th again
    expect(ciRateLimit.overTokenLimit(id)).toBe(true); // the 31st
    ciRateLimit.reset();
    ciRateLimit.refundToken('unknown'); // nothing to refund: no effect
    for (let i = 0; i < 30; i++)
      expect(ciRateLimit.overTokenLimit('unknown')).toBe(false);
    ciRateLimit.reset();
  });
});

describe('database timeouts of the check', () => {
  it('has its own error class', () => {
    expect(new DbTimeoutError('x')).toBeInstanceOf(Error);
  });
});

describe('ceviora_ci_check_rejected_total', () => {
  it('counts refusals by reason, and maps an unknown reason to the catch-all', async () => {
    const read = async () =>
      (
        await metricsRegistry
          .getSingleMetric('ceviora_ci_check_rejected_total')!
          .get()
      ).values.map(v => ({ labels: v.labels, value: v.value }));
    const before =
      (await read()).find(v => v.labels['reason'] === 'concurrency')?.value ??
      0;

    recordCiCheckRejected('concurrency');
    recordCiCheckRejected('project-1234' as never);

    const after = await read();
    expect(after.find(v => v.labels['reason'] === 'concurrency')?.value).toBe(
      before + 2
    );
    expect(JSON.stringify(after)).not.toContain('project-1234');
    expect(ciCheckRejected).toBeDefined();
  });
});
