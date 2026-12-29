/**
 * SEC-1b (CRO-1 of the third round of #277): a window drop whose count did not fall must not be told as a fall. The
 * boundary is an equal count: packages removed and as many others added.
 */
import { describe, expect, it } from 'vitest';
import {
  type SuspiciousEvent,
  whatArrived,
} from '@/app/lib/supply-chain/suspicious';

const event = (over: Partial<SuspiciousEvent>): SuspiciousEvent => ({
  auditId: 'a',
  projectId: 'p',
  ref: 'main',
  kind: 'components-dropped',
  scope: 'default',
  previousCount: 100,
  currentCount: 100,
  tokenId: 't',
  tokenName: 'ci',
  tokenPrefix: 'abc',
  notify: true,
  retryTargets: null,
  suppressedCount: 0,
  suppressedRefs: [],
  ...over,
});

describe('whatArrived at an equal count', () => {
  it('says what was lost, not that the count fell', () => {
    expect(whatArrived(event({ basis: 'window', missingCount: 30 }))).toBe(
      'a submission that lost 30 of the 100 components the ref had (100 → 100: others were added)'
    );
  });

  it('says the count fell one below the boundary', () => {
    expect(
      whatArrived(
        event({ basis: 'window', missingCount: 60, currentCount: 99 })
      )
    ).toBe(
      'a submission whose component count fell (100 → 99): 60 of the 100 components the ref had are missing'
    );
  });
});
