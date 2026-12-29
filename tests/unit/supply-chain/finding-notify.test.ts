import { describe, expect, it } from 'vitest';
import { findingNotifyConfig } from '@/app/lib/supply-chain/finding-notify-config';
import {
  describeFindings,
  plain,
  safeVersion,
  type FindingRow,
} from '@/app/lib/supply-chain/finding-delivery';
import {
  FINDING_JOB_PRIORITY,
  NOTIFY_JOB_FINDING,
  addFindingJob,
} from '@/app/lib/supply-chain/notify-queue';

describe('findingNotifyConfig', () => {
  const since = '2026-11-13T00:00:00Z';
  it('is off by default and unless the switch is exactly true', () => {
    expect(findingNotifyConfig({})).toEqual({
      enabled: false,
      reason: 'disabled',
    });
    for (const v of ['false', '1', 'yes', ''])
      expect(
        findingNotifyConfig({
          SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED: v,
          SUPPLY_CHAIN_FINDING_NOTIFY_SINCE: since,
        })
      ).toMatchObject({ enabled: false, reason: 'disabled' });
  });
  it('fails closed without a valid boundary', () => {
    const on = { SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED: 'true' };
    expect(findingNotifyConfig(on)).toMatchObject({ reason: 'since-missing' });
    for (const bad of [
      'yesterday',
      '2026',
      '12345',
      '2026-13-45T00:00:00Z',
      '2026-11-13T00:00:00', // no zone: read in the server's local zone
      '2026-11-13T00:00:00.000',
      '2026-11-13',
    ])
      expect(
        findingNotifyConfig({
          ...on,
          SUPPLY_CHAIN_FINDING_NOTIFY_SINCE: bad,
        })
      ).toMatchObject({ enabled: false, reason: 'since-invalid' });
  });
  it('accepts Z and an offset', () => {
    for (const ok of [
      '2026-11-13T00:00:00Z',
      '2026-11-13T09:00:00+09:00',
      '2026-11-13T00:00:00.500-05:00',
    ])
      expect(
        findingNotifyConfig({
          SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED: 'true',
          SUPPLY_CHAIN_FINDING_NOTIFY_SINCE: ok,
        })
      ).toMatchObject({ enabled: true });
  });
  it('returns the boundary when both are set', () => {
    expect(
      findingNotifyConfig({
        SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED: ' TRUE ',
        SUPPLY_CHAIN_FINDING_NOTIFY_SINCE: since,
      })
    ).toEqual({ enabled: true, since: new Date(since) });
  });
});

describe('text from OSV', () => {
  it('plain strips controls (CR, LF, NUL, bidi, line separators), collapses spaces and cuts by code points', () => {
    const dirty = 'a\r\nb\u0000c\u202ed\u2028e\u0007f   g';
    expect(plain(dirty, 100)).toBe('a b c d e f g');
    expect(plain(null, 10)).toBe('');
    expect(plain('x'.repeat(50), 10)).toBe(`${'x'.repeat(9)}…`);
    // never in the middle of a surrogate pair
    expect(plain('😀'.repeat(20), 5)).toBe(`${'😀'.repeat(4)}…`);
  });

  it('describeFindings keeps every OSV string on one line and the subject free of CR / LF', () => {
    const rows: FindingRow[] = [
      {
        id: '1',
        advisoryId: 'MAL-1\r\nBcc: x',
        ecosystem: 'npm',
        name: 'pkg\nname',
        version: '1\r',
        isMalicious: true,
        openedAt: new Date(),
        summary: 'line1\r\nline2',
      },
    ];
    const m = describeFindings('malicious', 'proj\r\nBcc: evil', rows, 'p1');
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.title).not.toMatch(/[\r\n]/);
    expect(m.inApp.split('\n')).toHaveLength(2); // the head and one finding
    expect(m.path).toBe('/dashboard/projects/p1');
  });
});

describe('finding job', () => {
  it('has a name of its own, a deduplication id instead of a jobId (no colon) and a lower priority', async () => {
    const calls: unknown[][] = [];
    await addFindingJob('p1', {
      add: (async (...args: unknown[]) => {
        calls.push(args);
      }) as never,
    });
    const [name, data, opts] = calls[0] as [
      string,
      unknown,
      Record<string, unknown>,
    ];
    expect(name).toBe(NOTIFY_JOB_FINDING);
    expect(data).toEqual({ projectId: 'p1' });
    expect(opts).toMatchObject({
      deduplication: { id: 'finding-p1' },
      priority: FINDING_JOB_PRIORITY,
      attempts: 5,
    });
    expect(opts['jobId']).toBeUndefined();
    expect(FINDING_JOB_PRIORITY).toBeGreaterThan(0);
  });
});

describe('invisible characters and versions', () => {
  it('plain also strips the soft hyphen, zero-width, word-joiner and BOM characters', () => {
    const cps = [
      0x00ad, 0x061c, 0x200b, 0x200c, 0x200d, 0x2060, 0x2064, 0xfeff,
    ];
    const dirty = `a${cps.map(c => String.fromCodePoint(c)).join('')}b`;
    expect(plain(dirty, 50)).toBe('a b');
  });
  it('safeVersion keeps [0-9A-Za-z.+-] and cuts to 40', () => {
    expect(safeVersion('1.0.0-rc.1+build.5')).toBe('1.0.0-rc.1+build.5');
    expect(safeVersion('1<b>')).toBe('1?b?');
    expect(safeVersion('9'.repeat(100))).toHaveLength(40);
  });
});
