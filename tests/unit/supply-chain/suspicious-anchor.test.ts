/**
 * SEC-1b (ADR-0023): the pure parts of the anchor comparison: when the anchor makes a drop, how it combines with the
 * window, and what the notice says when the anchor is the basis.
 */
import { describe, expect, it } from 'vitest';
import {
  whatArrived,
  anchorDrop,
  describeSuspicious,
  detectSuspicious,
  dropEvidence,
  isDropShare,
  nextAnchor,
  type ResolvedAnchor,
  type SuspiciousEvent,
} from '@/app/lib/supply-chain/suspicious';

describe('anchorDrop', () => {
  it('is a drop from half of the names missing, with at least 5 names', () => {
    expect(anchorDrop({ present: true, count: 100, missing: 50 })).toBe(true);
    expect(anchorDrop({ present: true, count: 100, missing: 49 })).toBe(false);
    expect(anchorDrop({ present: true, count: 5, missing: 3 })).toBe(true);
    expect(anchorDrop({ present: true, count: 4, missing: 4 })).toBe(false);
  });

  it('is never a drop for an anchor that is gone or absent', () => {
    expect(anchorDrop({ present: false, count: 100, missing: 100 })).toBe(
      false
    );
    expect(anchorDrop(null)).toBe(false);
    expect(anchorDrop(undefined)).toBe(false);
  });
});

describe('detectSuspicious with an anchor', () => {
  const base = { knownRef: true, projectRefs: 1, currentCount: 26 };

  it('flags a drop that only the anchor sees', () => {
    expect(
      detectSuspicious({
        ...base,
        baselines: [{ count: 51, missing: 25 }],
        anchor: { present: true, count: 100, missing: 74 },
      })
    ).toBe('components-dropped');
  });

  it('flags nothing when neither the window nor the anchor does', () => {
    expect(
      detectSuspicious({
        ...base,
        baselines: [{ count: 51, missing: 25 }],
        anchor: { present: true, count: 100, missing: 49 },
      })
    ).toBeNull();
  });

  it('ignores the anchor of a new ref', () => {
    expect(
      detectSuspicious({
        ...base,
        knownRef: false,
        projectRefs: 0,
        baselines: [],
        anchor: { present: true, count: 100, missing: 100 },
      })
    ).toBeNull();
  });
});

describe('describeSuspicious with the anchor as the basis', () => {
  const event: SuspiciousEvent = {
    auditId: 'a',
    projectId: 'p',
    ref: 'main',
    kind: 'components-dropped',
    scope: 'default',
    previousCount: 100,
    basis: 'anchor',
    missingCount: 74,
    anchorAt: new Date('2026-11-01T10:00:00Z'),
    currentCount: 26,
    tokenId: 't',
    tokenName: 'ci-main',
    tokenPrefix: 'abc',
    notify: true,
    retryTargets: null,
    suppressedCount: 0,
    suppressedRefs: [],
  };

  it('says how many of the names the ref had on the anchor date are missing, not that the count fell', () => {
    const { text } = describeSuspicious(event, 'web');
    expect(text).toContain(
      'a submission missing 74 of the 100 packages the ref had on 2026-11-01 (26 components now)'
    );
    expect(text).not.toContain('component count fell');
  });

  it('keeps the window wording for a row without a basis (written before SEC-1b)', () => {
    const { text } = describeSuspicious(
      {
        ...event,
        basis: undefined,
        missingCount: undefined,
        anchorAt: undefined,
      },
      'web'
    );
    expect(text).toContain('component count fell (100 → 26)');
  });
});

describe('isDropShare', () => {
  it('is the one rule of the window and the anchor', () => {
    expect(isDropShare(10, 5)).toBe(true);
    expect(isDropShare(10, 4)).toBe(false);
    expect(isDropShare(4, 4)).toBe(false);
  });
});

const resolved = (over: Partial<ResolvedAnchor> = {}): ResolvedAnchor => ({
  setId: 'anchor-set',
  at: new Date('2026-11-01T00:00:00Z'),
  diff: { present: true, count: 100, missing: 74 },
  lost: false,
  changed: false,
  ...over,
});

describe('dropEvidence', () => {
  it('names the window when a baseline of the window makes the drop, even if the anchor does too', () => {
    expect(dropEvidence({ count: 40, missing: 30 }, resolved())).toEqual({
      basis: 'window',
      previousCount: 40,
      missingCount: 30,
      anchorAt: null,
    });
  });

  it('names the anchor when only the anchor makes the drop', () => {
    expect(dropEvidence(null, resolved())).toEqual({
      basis: 'anchor',
      previousCount: 100,
      missingCount: 74,
      anchorAt: new Date('2026-11-01T00:00:00Z'),
    });
  });

  it('has no evidence when neither does', () => {
    expect(
      dropEvidence(
        null,
        resolved({ diff: { present: true, count: 100, missing: 10 } })
      )
    ).toEqual({
      basis: null,
      previousCount: null,
      missingCount: null,
      anchorAt: null,
    });
    expect(dropEvidence(null, null).basis).toBeNull();
  });
});

describe('nextAnchor', () => {
  const now = new Date('2026-11-27T00:00:00Z');
  const base = { app: false, componentSetId: 'current', now, anchor: null };

  it('moves to the current set after a notification to everyone', () => {
    expect(
      nextAnchor({ ...base, suspicious: { notify: true, retryTargets: null } })
    ).toEqual({ setId: 'current', at: now });
  });

  it('does not move on a suppressed detection or a retry of failed targets', () => {
    expect(
      nextAnchor({ ...base, suspicious: { notify: false, retryTargets: null } })
    ).toBeNull();
    expect(
      nextAnchor({
        ...base,
        suspicious: { notify: true, retryTargets: ['u:email'] },
      })
    ).toBeNull();
  });

  it('keeps the set a lost anchor was anchored to again, unless the team was told', () => {
    const again = resolved({ setId: 'oldest', lost: true, changed: true });
    expect(nextAnchor({ ...base, suspicious: null, anchor: again })).toEqual({
      setId: 'oldest',
      at: again.at,
    });
    expect(
      nextAnchor({
        ...base,
        suspicious: { notify: true, retryTargets: null },
        anchor: again,
      })
    ).toEqual({ setId: 'current', at: now });
  });

  it('never moves for the GitHub App', () => {
    expect(
      nextAnchor({
        ...base,
        app: true,
        suspicious: { notify: true, retryTargets: null },
        anchor: resolved({ changed: true }),
      })
    ).toBeNull();
  });
});

describe('describeSuspicious with the window as the basis', () => {
  it('says how many of the components the ref had are missing, so an inflated count cannot read as growth', () => {
    const { text } = describeSuspicious(
      {
        auditId: 'a',
        projectId: 'p',
        ref: 'main',
        kind: 'components-dropped',
        scope: 'default',
        previousCount: 100,
        basis: 'window',
        missingCount: 50,
        anchorAt: null,
        currentCount: 120,
        tokenId: 't',
        tokenName: 'ci-main',
        tokenPrefix: 'abc',
        notify: true,
        retryTargets: null,
        suppressedCount: 0,
        suppressedRefs: [],
      },
      'web'
    );
    expect(text).toContain(
      'a submission that lost 50 of the 100 components the ref had (100 → 120: others were added)'
    );
    expect(text).not.toContain('fell');
  });
});

describe('whatArrived', () => {
  const event = (over: Partial<SuspiciousEvent>): SuspiciousEvent => ({
    auditId: 'a',
    projectId: 'p',
    ref: 'main',
    kind: 'components-dropped',
    scope: 'default',
    previousCount: 100,
    currentCount: 40,
    tokenId: 't',
    tokenName: 'ci',
    tokenPrefix: 'abc',
    notify: true,
    retryTargets: null,
    suppressedCount: 0,
    suppressedRefs: [],
    ...over,
  });

  it('says the count fell, with the missing count, when it fell', () => {
    expect(whatArrived(event({ basis: 'window', missingCount: 60 }))).toBe(
      'a submission whose component count fell (100 → 40): 60 of the 100 components the ref had are missing'
    );
  });

  it('keeps the count alone for a row without a missing count', () => {
    expect(whatArrived(event({}))).toBe(
      'a submission whose component count fell (100 → 40)'
    );
  });

  it('names a new ref with its count, singular for one component', () => {
    expect(
      whatArrived(
        event({ kind: 'new-ref', previousCount: null, currentCount: 1 })
      )
    ).toBe('a submission for a ref never seen before (1 component)');
  });

  it('falls back to an earlier date for an anchor without a time', () => {
    expect(
      whatArrived(event({ basis: 'anchor', missingCount: 60, anchorAt: null }))
    ).toContain('the ref had on an earlier date (40 components now)');
  });
});
