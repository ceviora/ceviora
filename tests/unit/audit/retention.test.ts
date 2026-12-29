// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@/lib/generated/prisma/client';

const mocks = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: mocks.warn,
    debug: vi.fn(),
  },
}));

import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_SECURITY_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  SHORT_RETENTION_ACTIONS,
  auditLogRetentionDays,
  auditLogRetentionEnabled,
  clampDays,
  expiredAuditRows,
  pruneAuditLogs,
  resolveRetentionDays,
} from '@/app/lib/audit/retention';
import { GITHUB_AUDIT_ACTIONS } from '@/app/lib/github/audit-actions';
import { FINDING_EMAIL_FAILED_ACTION } from '@/app/lib/supply-chain/finding-delivery';
import { SUSPICIOUS_ACTION } from '@/app/lib/supply-chain/suspicious';
import {
  EXPIRY_LOOKBACK_MS,
  NOTICE_MAX_AGE_MS,
  VENDOR_NOTICE_ACTION,
} from '@/app/lib/vendors/notify';

const DAY = 24 * 60 * 60 * 1000;
const env = (days?: string, security?: string) => ({
  ...(days !== undefined && { AUDIT_LOG_RETENTION_DAYS: days }),
  ...(security !== undefined && {
    AUDIT_LOG_SECURITY_RETENTION_DAYS: security,
  }),
});

describe('audit log retention: switch and periods', () => {
  beforeEach(() => mocks.warn.mockClear());

  it('is opt-in: only AUDIT_LOG_RETENTION_ENABLED=true turns it on', () => {
    expect(auditLogRetentionEnabled({})).toBe(false);
    expect(auditLogRetentionEnabled({ AUDIT_LOG_RETENTION_ENABLED: '1' })).toBe(
      false
    );
    expect(
      auditLogRetentionEnabled({ AUDIT_LOG_RETENTION_ENABLED: 'TRUE' })
    ).toBe(false);
    expect(
      auditLogRetentionEnabled({ AUDIT_LOG_RETENTION_ENABLED: 'true' })
    ).toBe(true);
  });

  it('defaults: 90 days short, 365 days long; the long one is never shorter than the short one', () => {
    expect(resolveRetentionDays({}, {})).toEqual({
      days: 90,
      securityDays: 365,
    });
    expect(DEFAULT_RETENTION_DAYS).toBe(90);
    expect(DEFAULT_SECURITY_RETENTION_DAYS).toBe(365);
    expect(resolveRetentionDays({}, env('500'))).toEqual({
      days: 500,
      securityDays: 500,
    });
    expect(resolveRetentionDays({}, env('120', '200'))).toEqual({
      days: 120,
      securityDays: 200,
    });
    expect(auditLogRetentionDays(env('120'))).toBe(120);
  });

  it('a value outside its range is rounded to the nearest limit, not reset to the default, and warned once', () => {
    expect(resolveRetentionDays({}, env('30'))).toMatchObject({ days: 90 });
    expect(resolveRetentionDays({}, env('0'))).toMatchObject({ days: 90 });
    expect(resolveRetentionDays({}, env('-5'))).toMatchObject({ days: 90 });
    expect(resolveRetentionDays({}, env('99999'))).toMatchObject({
      days: MAX_RETENTION_DAYS,
      securityDays: MAX_RETENTION_DAYS,
    });
    // long period below the short one: raised to it
    expect(resolveRetentionDays({}, env('200', '100'))).toEqual({
      days: 200,
      securityDays: 200,
    });
    expect(resolveRetentionDays({}, env(undefined, '99999'))).toMatchObject({
      securityDays: MAX_RETENTION_DAYS,
    });
    expect(mocks.warn).toHaveBeenCalled();
    // the same value is not warned about again
    const calls = mocks.warn.mock.calls.length;
    resolveRetentionDays({}, env('30'));
    expect(mocks.warn.mock.calls.length).toBe(calls);
  });

  it('a value that is not an integer is not set (the default)', () => {
    for (const bad of ['', ' ', 'abc', '1.5', '1e3', '0x10'])
      expect(resolveRetentionDays({}, env(bad, bad))).toEqual({
        days: 90,
        securityDays: 365,
      });
    expect(resolveRetentionDays({}, env(' 120 '))).toMatchObject({ days: 120 });
  });

  it('clampDays: NaN and Infinity are the fallback, fractions go down, ends are rounded to', () => {
    expect(clampDays(Number.NaN, 90, 3650, 90)).toBe(90);
    expect(clampDays(Infinity, 90, 3650, 90)).toBe(90);
    expect(clampDays(undefined, 90, 3650, 123)).toBe(123);
    expect(clampDays(100.9, 90, 3650, 90)).toBe(100);
    expect(clampDays(-1, 90, 3650, 90)).toBe(90);
    expect(clampDays(5000, 90, 3650, 90)).toBe(3650);
  });

  it('the minimum is not shorter than any window that reads these rows back', () => {
    const lockoutWindow = DAY; // resetAfter of accountLockout.ts: 24 hours
    expect(MIN_RETENTION_DAYS).toBe(90);
    for (const window of [EXPIRY_LOOKBACK_MS, NOTICE_MAX_AGE_MS, lockoutWindow])
      expect(MIN_RETENTION_DAYS * DAY).toBeGreaterThanOrEqual(window);
  });
});

describe('the allowlist of short-lived actions', () => {
  it('names the actions the code writes (the constants of their modules)', () => {
    expect(SHORT_RETENTION_ACTIONS).toContain(VENDOR_NOTICE_ACTION);
    expect(SHORT_RETENTION_ACTIONS).toContain(SUSPICIOUS_ACTION);
    expect(SHORT_RETENTION_ACTIONS).toContain(FINDING_EMAIL_FAILED_ACTION);
    expect(SHORT_RETENTION_ACTIONS).toContain('LOCKOUT_STATE');
    for (const action of Object.values(GITHUB_AUDIT_ACTIONS))
      expect(SHORT_RETENTION_ACTIONS).toContain(action);
  });

  it('keeps what must be long: sign-in, permission, administration and SECURITY_ actions are not in it', () => {
    for (const action of [
      'LOGIN',
      'LOGIN_FAILED',
      'FAILED_LOGIN',
      'PERMISSION_DENIED',
      'SECURITY_LOGIN_FAILED',
      'supply_chain.finding.acknowledge',
    ])
      expect(SHORT_RETENTION_ACTIONS).not.toContain(action);
    expect(
      SHORT_RETENTION_ACTIONS.filter(a => a.startsWith('SECURITY_'))
    ).toEqual([]);
  });
});

describe('expiredAuditRows cutoffs', () => {
  it('uses now - days for the allowlist and now - securityDays for the rest', () => {
    const now = new Date('2026-11-15T00:00:00Z');
    const sql = expiredAuditRows('a', now, { days: 90, securityDays: 365 });
    expect(sql).toBeInstanceOf(Prisma.Sql);
    const dates = sql.values.filter((v): v is Date => v instanceof Date);
    expect(dates).toEqual([
      new Date(now.getTime() - 90 * DAY),
      new Date(now.getTime() - 365 * DAY),
    ]);
    expect(sql.values.filter(Array.isArray)).toHaveLength(2);
  });
});

describe('pruneAuditLogs', () => {
  afterEach(() => mocks.warn.mockClear());

  it('stops at a short batch', async () => {
    const $executeRaw = vi.fn().mockResolvedValueOnce(3);
    const r = await pruneAuditLogs({ $executeRaw } as never, { batchSize: 5 });
    expect(r).toEqual({ deleted: 3, truncated: false });
  });

  it('continues while batches are full and stops at the batch limit', async () => {
    const $executeRaw = vi.fn().mockResolvedValue(5);
    const r = await pruneAuditLogs({ $executeRaw } as never, {
      batchSize: 5,
      maxBatches: 3,
    });
    expect(r).toEqual({ deleted: 15, truncated: true });
    expect($executeRaw).toHaveBeenCalledTimes(3);
  });

  it('the statement is a materialized, bounded select joined to the delete', async () => {
    const $executeRaw = vi.fn().mockResolvedValue(0);
    await pruneAuditLogs({ $executeRaw } as never, { batchSize: 7 });
    const strings = ($executeRaw.mock.calls[0]![0] as string[]).join('?');
    expect(strings).toContain('AS MATERIALIZED');
    expect(strings).toContain('FOR UPDATE SKIP LOCKED');
    expect(strings).toContain('USING doomed');
  });

  it('rounds a retention below the minimum instead of deleting younger rows (-1, 0, NaN)', async () => {
    for (const bad of [-1, 0, Number.NaN]) {
      const $executeRaw = vi.fn().mockResolvedValue(0);
      const now = new Date('2026-11-15T00:00:00Z');
      await pruneAuditLogs({ $executeRaw } as never, {
        now,
        retentionDays: bad,
      });
      const values = JSON.stringify($executeRaw.mock.calls[0]);
      // the short cutoff is 90 days back at the youngest
      expect(values).toContain(
        new Date(now.getTime() - 90 * DAY).toISOString()
      );
      expect(values).not.toContain(
        new Date(now.getTime() - 1 * DAY).toISOString()
      );
    }
  });

  it('propagates a failure so the job is marked failed', async () => {
    const $executeRaw = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(pruneAuditLogs({ $executeRaw } as never)).rejects.toThrow(
      'boom'
    );
  });
});
