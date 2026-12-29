import { describe, expect, it } from 'vitest';
import { report } from '../../../cli/ceviora-check.mjs';

const finding = (
  name: string,
  version: string,
  advisoryId: string,
  isMalicious: boolean,
  ecosystem = 'npm'
) => ({ ecosystem, name, version, advisoryId, isMalicious });

function lines(findings: ReturnType<typeof finding>[]): string[] {
  const out: string[] = [];
  report(
    { status: 'compromised', findings, remediation: [] },
    { components: [], skipped: {} },
    (line: string) => out.push(line)
  );
  return out;
}

describe('ceviora check headings count package versions (as the inbox does)', () => {
  it('counts a version with two advisories once', () => {
    const out = lines([
      finding('a', '1.0.0', 'MAL-1', true),
      finding('a', '1.0.0', 'MAL-2', true),
      finding('b', '2.0.0', 'GHSA-1', false),
      finding('b', '2.0.0', 'GHSA-2', false),
    ]);
    expect(out).toContain(
      'COMPROMISED: 1 malicious package version(s) in the lockfile (2 advisories)'
    );
    expect(out).toContain(
      '1 known vulnerable package version(s) (2 advisories):'
    );
    expect(out.filter(l => /GHSA-[12]/.test(l))).toHaveLength(2);
  });

  it('counts a version with malicious and vulnerable advisories as malicious only', () => {
    const out = lines([
      finding('a', '1.0.0', 'MAL-1', true),
      finding('a', '1.0.0', 'GHSA-1', false),
    ]);
    expect(out).toContain(
      'COMPROMISED: 1 malicious package version(s) in the lockfile (2 advisories)'
    );
    expect(out.join('\n')).not.toMatch(/known vulnerable package version/);
    // The vulnerable advisory of a malicious version is still listed, under COMPROMISED
    expect(
      out.filter(l => /^ {2}a@1\.0\.0 {2}(MAL-1|GHSA-1)/.test(l))
    ).toHaveLength(2);
  });

  it('keeps the same name in another ecosystem or version apart', () => {
    const out = lines([
      finding('a', '1.0.0', 'MAL-1', true, 'npm'),
      finding('a', '1.0.0', 'MAL-2', true, 'pypi'),
      finding('a', '1.0.1', 'MAL-3', true, 'npm'),
    ]);
    expect(out).toContain(
      'COMPROMISED: 3 malicious package version(s) in the lockfile (3 advisories)'
    );
  });

  it('does not fail on a finding without an ecosystem', () => {
    const out = lines([
      { name: 'a', version: '1', advisoryId: 'MAL-1', isMalicious: true },
      { name: 'b', version: '1', advisoryId: 'GHSA-1', isMalicious: false },
    ] as never);
    expect(out).toContain(
      'COMPROMISED: 1 malicious package version(s) in the lockfile (1 advisory)'
    );
    expect(out).toContain(
      '1 known vulnerable package version(s) (1 advisory):'
    );
  });

  it('says "advisory" for one and "advisories" for more', () => {
    const one = lines([finding('a', '1.0.0', 'MAL-1', true)]);
    expect(one.join('\n')).toContain('(1 advisory)');
    expect(one.join('\n')).not.toContain('1 advisories');
    const two = lines([
      finding('a', '1.0.0', 'MAL-1', true),
      finding('b', '1.0.0', 'GHSA-1', false),
      finding('b', '1.0.0', 'GHSA-2', false),
    ]);
    expect(two).toContain(
      '1 known vulnerable package version(s) (2 advisories):'
    );
    expect(two.join('\n')).toContain('(1 advisory)');
  });
});
