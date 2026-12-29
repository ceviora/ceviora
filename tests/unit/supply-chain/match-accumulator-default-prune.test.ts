// @vitest-environment node
/**
 * The default `pruneAbove` of the accumulator is 1.5 x the evaluation limit (TPA-4 follow-up): with no options at all,
 * the components it keeps never pass that + 1, however many rows are fed.
 */
import { describe, expect, it } from 'vitest';
import {
  evaluationWeights,
  MAX_MATCH_EVALUATIONS,
  type AdvisoryRecord,
} from '@/app/lib/supply-chain/match';
import { PlanAccumulator } from '@/app/lib/supply-chain/match-accumulator';

describe('default pruneAbove', () => {
  it('keeps at most 1.5 x the limit + 1 components', () => {
    const advisory: AdvisoryRecord = {
      id: 'GHSA-p',
      isMalicious: true,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'big',
          rangeType: 'SEMVER',
          introduced: '0',
          fixed: null,
        },
      ],
    };
    const accumulator = new PlanAccumulator(evaluationWeights([advisory]));
    const bound = Math.floor(1.5 * MAX_MATCH_EVALUATIONS) + 1;
    let max = 0;
    for (let i = 0; i < 600_000; i += 10_000) {
      accumulator.add(
        Array.from({ length: 10_000 }, (_, j) => ({
          ecosystem: 'npm',
          name: 'big',
          version: `1.0.${i + j}`,
        }))
      );
      max = Math.max(max, accumulator.retained);
    }
    expect(max).toBeLessThanOrEqual(bound);
    expect(max).toBeGreaterThan(MAX_MATCH_EVALUATIONS);
  });
});
