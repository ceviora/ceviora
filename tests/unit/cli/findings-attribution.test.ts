/**
 * #387 CRO-3 / LCC-1: the CLI writes OSV summaries to the CI log and to the GitHub Issue body, so the check command adds
 * the advisory attribution to a finding whose summary is shown, and its copy of the line equals the server's. The line
 * and the helper live in `cli/ceviora-check.mjs` (not in `findings.mjs`, whose digest pins WORKFLOW_RULES_VERSION).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ADVISORY_ATTRIBUTION } from '@/app/lib/supply-chain/advisory-attribution';

const cli = readFileSync('cli/ceviora-check.mjs', 'utf8');

describe('the advisory attribution in the CLI', () => {
  it('holds the same line as the server writes', () => {
    expect(cli).toContain(`'${ADVISORY_ATTRIBUTION}'`);
  });

  it('is applied to the findings the check command writes', () => {
    expect(cli).toContain(
      'withAdvisoryAttribution(findingsFromVerdict(verdict))'
    );
  });

  it('is added only to a body that shows a summary, and only once', () => {
    const start = cli.indexOf('function withAdvisoryAttribution');
    const fn = cli.slice(start, cli.indexOf('\n}\n', start) + 2);
    const apply = new Function(
      'ADVISORY_ATTRIBUTION',
      `${fn}; return withAdvisoryAttribution;`
    )(ADVISORY_ATTRIBUTION) as (f: { body: string }[]) => { body: string }[];
    const shown = apply([{ body: 'Package: a\nSummary: x' }]);
    expect(shown[0]!.body.split('\n').at(-1)).toBe(ADVISORY_ATTRIBUTION);
    expect(apply(shown)).toEqual(shown);
    expect(apply([{ body: 'Package: a' }])[0]!.body).toBe('Package: a');
  });
});
