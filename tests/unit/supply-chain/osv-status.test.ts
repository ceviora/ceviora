import { afterEach, describe, expect, it } from 'vitest';
import {
  publicSyncError,
  staleAfterMs,
} from '@/app/lib/supply-chain/osv-status';
import { latestSuccessByEcosystem } from '@/app/lib/supply-chain/osv-sync';
import { DEFAULT_STALE_AFTER_MS } from '@/app/lib/supply-chain/check-service';
import { isNoticeable, NOTICE_MAX_AGE_MS } from '@/app/lib/vendors/notify';

describe('publicSyncError', () => {
  it.each([
    'abandoned (worker stopped)',
    'run 3f2c9a0e-1b7d-4c55-9a77-0d6f6f0a1e11 in progress',
    '12 record(s) will be fetched again next run',
    'HTTP 404',
    'modified_id.csv: HTTP 500',
    'response larger than 5242880 bytes',
    'the index has no valid line',
    'the index has 4 unreadable line(s) out of 100',
    'index has 5 records, 2000 are stored: refusing a shrunken index',
    'invalid ecosystem',
    'invalid OSV id',
    'not JSON',
  ])('passes the known text %j', text => {
    expect(publicSyncError(text)).toEqual({ error: text, redacted: false });
  });

  it.each([
    'connect ECONNREFUSED 10.0.3.5:5432',
    'HTTP 503 from 10.0.3.5',
    'HTTP 5030',
    'prefix HTTP 503',
    'run x in progress',
    'x'.repeat(900),
    '',
    'HTTP 503\nsecond line',
  ])('withholds %j', text => {
    expect(publicSyncError(text)).toEqual({ error: null, redacted: true });
  });

  it('no error is not redacted', () => {
    expect(publicSyncError(null)).toEqual({ error: null, redacted: false });
  });
});

describe('staleAfterMs', () => {
  const original = process.env['SUPPLY_CHAIN_STALE_AFTER_MS'];
  afterEach(() => {
    if (original === undefined)
      delete process.env['SUPPLY_CHAIN_STALE_AFTER_MS'];
    else process.env['SUPPLY_CHAIN_STALE_AFTER_MS'] = original;
  });

  it('defaults, takes a positive number, and ignores anything else', () => {
    delete process.env['SUPPLY_CHAIN_STALE_AFTER_MS'];
    expect(staleAfterMs()).toBe(DEFAULT_STALE_AFTER_MS);
    process.env['SUPPLY_CHAIN_STALE_AFTER_MS'] = '5000';
    expect(staleAfterMs()).toBe(5000);
    for (const bad of ['0', '-1', 'abc', '']) {
      process.env['SUPPLY_CHAIN_STALE_AFTER_MS'] = bad;
      expect(staleAfterMs()).toBe(DEFAULT_STALE_AFTER_MS);
    }
  });
});

describe('latestSuccessByEcosystem', () => {
  it('asks only for succeeded, finished runs and maps each ecosystem to its latest start', async () => {
    const asked: unknown[] = [];
    const db = {
      osvSyncRun: {
        groupBy: async (args: unknown) => (
          asked.push(args),
          [
            { ecosystem: 'npm', _max: { startedAt: new Date(1000) } },
            { ecosystem: 'PyPI', _max: { startedAt: null } },
          ]
        ),
      },
    };
    const map = await latestSuccessByEcosystem(db as never);
    expect([...map]).toEqual([['npm', new Date(1000)]]);
    expect(asked[0]).toMatchObject({
      by: ['ecosystem'],
      where: { status: 'succeeded', finishedAt: { not: null } },
    });
  });
});

describe('isNoticeable', () => {
  const now = new Date('2026-11-14T00:00:00Z');

  it('is true from 14 days before up to now, false outside', () => {
    expect(isNoticeable(new Date(now.getTime() - NOTICE_MAX_AGE_MS), now)).toBe(
      true
    );
    expect(
      isNoticeable(new Date(now.getTime() - NOTICE_MAX_AGE_MS - 1), now)
    ).toBe(false);
    expect(isNoticeable(now, now)).toBe(true);
    expect(isNoticeable(new Date(now.getTime() + 1), now)).toBe(false);
  });

  it('uses the current time by default', () => {
    expect(isNoticeable(new Date())).toBe(true);
  });
});
