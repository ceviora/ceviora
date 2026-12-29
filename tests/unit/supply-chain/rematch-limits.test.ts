// @vitest-environment node
/**
 * The limits of one match in a re-match, without a database (ADR-0023 section 7, TPA-12 and CRO-11 of ADR-0032 PR-3):
 * a project with more components than a spread can pass does not overflow the call stack, and a batch of many projects
 * is planned from the advisories' weights once, so its time does not grow with the projects times the advisory rows.
 * One million components is about twice what a vitest worker's stack allows as arguments and about eight times the main
 * thread's (the same margin as osv-record-many-pairs.test.ts), so the test still catches a spread when the stack grows.
 */
import { describe, expect, it } from 'vitest';
import {
  matchWithinProjectLimits,
  type HeadRow,
} from '@/app/lib/supply-chain/rematch';
import type { AdvisoryRecord } from '@/app/lib/supply-chain/match';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

describe('a re-match batch within the limits', () => {
  it('plans a project of 1 000 000 components without overflowing the call stack (TPA-12)', () => {
    const rows: HeadRow[] = Array.from({ length: 1_000_000 }, (_, i) => ({
      projectId: 'p',
      ecosystem: 'npm',
      name: `pkg-${i % 7}`,
      version: `1.0.0-l${i}`,
    }));
    const advisory: AdvisoryRecord = {
      id: 'GHSA-x',
      isMalicious: false,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'unrelated',
          rangeType: 'SEMVER',
          introduced: '0',
          fixed: null,
        },
      ],
    };
    expect(matchWithinProjectLimits(rows, [advisory])).toEqual(new Map());
  });

  it('plans 5 000 projects against 1 000 advisories with many listed versions in a few seconds (CRO-11)', () => {
    const advisories: AdvisoryRecord[] = Array.from(
      { length: 1_000 },
      (_, i) => ({
        id: `A${i}`,
        isMalicious: i % 10 === 0,
        versions: Array.from({ length: 100 }, (_, j) => ({
          ecosystem: 'pypi',
          name: `p${i % 300}`,
          version: `9.${j}`,
        })),
        ranges: [],
      })
    );
    const rows: HeadRow[] = Array.from({ length: 5_000 * 5 }, (_, i) => ({
      projectId: `project-${Math.floor(i / 5)}`,
      ecosystem: 'pypi',
      name: `p${i % 300}`,
      version: `1.${i % 5}`,
    }));
    const started = process.threadCpuUsage();
    const result = matchWithinProjectLimits(rows, advisories);
    // Planned per project against the advisories' rows, this took 39 to 61 seconds
    expect(cpuMsSince(started)).toBeLessThan(5_000);
    expect(result.size).toBe(0);
  });
});
