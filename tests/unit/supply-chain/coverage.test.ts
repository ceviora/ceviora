// @vitest-environment node
/** The rule that decides whether "no finding" may be read as "nothing to do" (app/lib/supply-chain/coverage.ts). */
import { describe, expect, it } from 'vitest';
import {
  coverageOf,
  isCovered,
  readCoverage,
  type CoverageInput,
} from '@/app/lib/supply-chain/coverage';
import { REMATCH_HEAD_WINDOW_MS } from '@/app/lib/supply-chain/rematch-window';

const NOW = new Date('2026-12-23T00:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const repo = (
  over: Partial<NonNullable<CoverageInput['repository']>> = {}
): NonNullable<CoverageInput['repository']> => ({
  enabled: true,
  syncStatus: 'ok',
  installationActive: true,
  partial: false,
  workflowChecked: true,
  ...over,
});
const of = (
  repository: CoverageInput['repository'],
  checkedAt: Date | null = ago(1000),
  rematchOn = true,
  advisoriesFresh = true
) =>
  coverageOf(
    { repository, checkedAt, rematchOn, advisoriesFresh },
    NOW,
    REMATCH_HEAD_WINDOW_MS
  );

describe('coverageOf', () => {
  it('is checked only when a lockfile was read and is still re-matched', () => {
    expect(of(repo())).toEqual({
      state: 'checked',
      checkedAt: ago(1000).toISOString(),
      workflowChecked: true,
    });
    expect(of(null).state).toBe('checked');
  });

  it.each([
    ['the repository was turned off', repo({ enabled: false })],
    ['the App was removed or suspended', repo({ installationActive: false })],
  ])('is stopped when %s, whatever the last status was', (_, r) => {
    expect(of(r).state).toBe('stopped');
    expect(of({ ...r, syncStatus: 'error' }).state).toBe('stopped');
  });

  it.each([
    'no-lockfile',
    'unsupported-lockfile',
    'too-large',
    'not-found',
    'forbidden',
    'error',
    'a-status-of-a-newer-version',
  ])('is unread when the last sync ended as %s', syncStatus => {
    expect(of(repo({ syncStatus })).state).toBe('unread');
  });

  it('is never before the first check, from GitHub or from CI', () => {
    expect(of(repo({ syncStatus: 'pending' }), null).state).toBe('never');
    expect(of(repo(), null).state).toBe('never');
    expect(of(null, null)).toEqual({
      state: 'never',
      checkedAt: null,
      workflowChecked: false,
    });
  });

  it('is stale once the re-match window has passed, not at its edge', () => {
    expect(of(null, ago(REMATCH_HEAD_WINDOW_MS)).state).toBe('checked');
    expect(of(null, ago(REMATCH_HEAD_WINDOW_MS + 1)).state).toBe('stale');
  });

  it('is not checked when the last sync left something out, or new advisories are not matched', () => {
    expect(of(repo({ partial: true })).state).toBe('partial');
    expect(of(repo(), ago(1000), false).state).toBe('unmatched');
    expect(of(null, ago(1000), false).state).toBe('unmatched');
    for (const c of [of(repo({ partial: true })), of(null, ago(1000), false)])
      expect(isCovered(c)).toBe(false);
  });

  it('is outdated when the advisories are, whoever submits the lockfile', () => {
    for (const r of [null, repo(), repo({ partial: true })])
      expect(of(r, ago(1000), true, false).state).toBe('outdated');
    expect(isCovered(of(null, ago(1000), true, false))).toBe(false);
  });

  it('is waiting, not never, when a connected-again repository has an older check', () => {
    expect(of(repo({ syncStatus: 'pending' })).state).toBe('waiting');
  });

  it('says the CI settings of a project checked from CI are not looked at', () => {
    expect(of(null).workflowChecked).toBe(false);
  });
});

describe('readCoverage', () => {
  it('is undefined for an older server, and covered then (the screens say what they said before)', () => {
    expect(readCoverage(undefined)).toBeUndefined();
    expect(isCovered(undefined)).toBe(true);
  });

  it.each([
    null,
    'checked',
    {},
    { state: 'fine' },
    { state: 'toString' },
    { state: 'never', checkedAt: 'soon', workflowChecked: 'yes' },
  ])('reads %j as never, not as checked', raw => {
    const read = readCoverage(raw);
    expect(read).toEqual({
      state: 'never',
      checkedAt: null,
      workflowChecked: false,
    });
    expect(isCovered(read)).toBe(false);
  });

  it('keeps a well-formed value', () => {
    const v = of(repo());
    expect(readCoverage(JSON.parse(JSON.stringify(v)))).toEqual(v);
  });
});
