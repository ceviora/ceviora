import { describe, expect, it } from 'vitest';
import {
  COMPROMISED_REMEDIATION,
  buildVerdict,
  matchComponents,
  type AdvisoryRecord,
  type Component,
} from '@/app/lib/supply-chain/match';

// Shapes taken from real OSV records: MAL-2026-6582 (whole package malicious: range introduced 0 + listed versions)
// and GHSA-pxg6-pf52-xh8x (cookie < 0.7.0).
const malicious: AdvisoryRecord = {
  id: 'MAL-2026-6582',
  isMalicious: true,
  summary: 'Malicious code in openai-agents-helpers (npm)',
  aliases: ['GHSA-3mxc-g5f6-qr8c'],
  versions: ['1.3.2', '1.3.3', '1.2.0'].map(version => ({
    ecosystem: 'npm',
    name: 'openai-agents-helpers',
    version,
  })),
  ranges: [
    {
      ecosystem: 'npm',
      name: 'openai-agents-helpers',
      rangeType: 'SEMVER',
      introduced: '0',
    },
  ],
};
// summary は GitHub Advisory Database（GHSA-pxg6-pf52-xh8x、CC-BY-4.0）から引用。
const cookie: AdvisoryRecord = {
  id: 'GHSA-pxg6-pf52-xh8x',
  isMalicious: false,
  summary:
    'cookie accepts cookie name, path, and domain with out of bounds characters',
  versions: [],
  ranges: [
    {
      ecosystem: 'npm',
      name: 'cookie',
      rangeType: 'SEMVER',
      introduced: '0',
      fixed: '0.7.0',
    },
  ],
};
// A worm wave that only poisoned specific releases of an otherwise healthy package (keyv-style)
const poisonedReleases: AdvisoryRecord = {
  id: 'MAL-2026-9999',
  isMalicious: true,
  versions: [
    { ecosystem: 'npm', name: 'keyv', version: '5.5.1' },
    { ecosystem: 'npm', name: '@scope/util', version: '2.0.3' },
  ],
  ranges: [],
};

const npm = (
  name: string,
  version: string,
  extra: Partial<Component> = {}
): Component => ({
  ecosystem: 'npm',
  name,
  version,
  ...extra,
});

describe('matchComponents', () => {
  it('flags any version of a package published only as malware (range from 0, no fix)', () => {
    const findings = matchComponents(
      [npm('openai-agents-helpers', '9.9.9')],
      [malicious]
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      advisoryId: 'MAL-2026-6582',
      isMalicious: true,
      reason: 'semver-range',
    });
  });

  it('reports an exactly listed version as a listed-version match', () => {
    const [finding] = matchComponents(
      [npm('openai-agents-helpers', '1.3.2', { direct: true })],
      [malicious]
    );

    expect(finding).toMatchObject({
      reason: 'listed-version',
      direct: true,
      dev: false,
    });
  });

  it('flags only the poisoned releases of a healthy package', () => {
    const findings = matchComponents(
      [
        npm('keyv', '5.5.0'),
        npm('keyv', '5.5.1'),
        npm('@scope/util', '2.0.3'),
        npm('@scope/util', '2.0.4'),
      ],
      [poisonedReleases]
    );

    expect(findings.map(f => `${f.name}@${f.version}`)).toEqual([
      '@scope/util@2.0.3',
      'keyv@5.5.1',
    ]);
  });

  it.each([
    ['0.6.0', true],
    ['0.7.0', false],
    ['0.7.0-rc.1', true],
    ['1.0.0', false],
  ])(
    'applies introduced/fixed bounds: cookie %s affected=%s',
    (version, affected) => {
      expect(
        matchComponents([npm('cookie', version)], [cookie]).length > 0
      ).toBe(affected);
    }
  );

  it('applies introduced/last_affected bounds inclusively', () => {
    const advisory: AdvisoryRecord = {
      id: 'GHSA-last',
      isMalicious: false,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'lib',
          rangeType: 'SEMVER',
          introduced: '2.0.0',
          lastAffected: '2.3.1',
        },
      ],
    };
    const affected = (version: string) =>
      matchComponents([npm('lib', version)], [advisory]).length > 0;

    expect([
      affected('1.9.9'),
      affected('2.0.0'),
      affected('2.3.1'),
      affected('2.3.2'),
    ]).toEqual([false, true, true, false]);
  });

  it('ignores withdrawn advisories', () => {
    expect(
      matchComponents(
        [npm('cookie', '0.6.0')],
        [{ ...cookie, withdrawn: new Date('2026-01-01') }]
      )
    ).toEqual([]);
  });

  it('does not match a different ecosystem or a similar name', () => {
    const findings = matchComponents(
      [
        { ecosystem: 'PyPI', name: 'cookie', version: '0.1.0' },
        npm('cookies', '0.1.0'),
        npm('Cookie', '0.1.0'),
      ],
      [cookie]
    );

    expect(findings).toEqual([]);
  });

  it('matches a non-semver version only when it is listed exactly', () => {
    const advisory: AdvisoryRecord = {
      ...poisonedReleases,
      versions: [{ ecosystem: 'npm', name: 'odd', version: 'latest-build' }],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'odd',
          rangeType: 'SEMVER',
          introduced: '1.0.0',
          fixed: '2.0.0',
        },
      ],
    };

    expect(
      matchComponents([npm('odd', 'latest-build')], [advisory])[0]?.reason
    ).toBe('listed-version');
    expect(matchComponents([npm('odd', 'not-a-version')], [advisory])).toEqual(
      []
    );
  });

  it('treats an unparseable upper bound as affected (fail-closed)', () => {
    const advisory: AdvisoryRecord = {
      id: 'GHSA-bad-bound',
      isMalicious: false,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'lib',
          rangeType: 'SEMVER',
          introduced: '0',
          fixed: 'unknown',
        },
      ],
    };

    expect(matchComponents([npm('lib', '3.0.0')], [advisory])).toHaveLength(1);
  });

  it('gives the same result whatever the input order (malicious first, then by name and version)', () => {
    const components = [
      npm('cookie', '0.6.0'),
      npm('keyv', '5.5.1'),
      npm('openai-agents-helpers', '1.3.3'),
    ];
    const advisories = [cookie, malicious, poisonedReleases];

    const a = matchComponents(components, advisories);
    const b = matchComponents(
      [...components].reverse(),
      [...advisories].reverse()
    );

    expect(a).toEqual(b);
    expect(a.map(f => f.advisoryId)).toEqual([
      'MAL-2026-9999',
      'MAL-2026-6582',
      'GHSA-pxg6-pf52-xh8x',
    ]);
  });
});

describe('matchComponents: audit cases', () => {
  it('ignores ranges that are not SEMVER (GIT / ECOSYSTEM ranges would be compared as versions)', () => {
    const git: AdvisoryRecord = {
      id: 'GHSA-git',
      isMalicious: false,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'lib',
          rangeType: 'GIT',
          introduced: '0',
          fixed: 'a1b2c3d',
        },
      ],
    };

    expect(matchComponents([npm('lib', '1.0.0')], [git])).toEqual([]);
  });

  it('treats an unparseable lower bound as affected (fail-closed, like the upper bounds)', () => {
    const advisory: AdvisoryRecord = {
      id: 'GHSA-bad-lower',
      isMalicious: false,
      versions: [],
      ranges: [
        {
          ecosystem: 'npm',
          name: 'lib',
          rangeType: 'SEMVER',
          introduced: 'not-a-version',
          fixed: '2.0.0',
        },
      ],
    };

    expect(matchComponents([npm('lib', '1.0.0')], [advisory])).toHaveLength(1);
    expect(matchComponents([npm('lib', '2.0.0')], [advisory])).toHaveLength(0);
  });

  it('merges duplicate components: direct if any copy is direct', () => {
    const [finding] = matchComponents(
      [
        npm('keyv', '5.5.1', { direct: false, dev: true }),
        npm('keyv', '5.5.1', { direct: true, dev: false }),
      ],
      [poisonedReleases]
    );

    expect(finding).toMatchObject({ direct: true, dev: false });
  });

  it('orders by code point, not by locale', () => {
    const advisory: AdvisoryRecord = {
      id: 'MAL-order',
      isMalicious: true,
      versions: [],
      ranges: ['Zeta', 'alpha', '_under'].map(name => ({
        ecosystem: 'npm',
        name,
        rangeType: 'SEMVER',
        introduced: '0',
      })),
    };

    const names = matchComponents(
      [npm('alpha', '1.0.0'), npm('Zeta', '1.0.0'), npm('_under', '1.0.0')],
      [advisory]
    ).map(f => f.name);
    expect(names).toEqual(['Zeta', '_under', 'alpha']);
  });
});

describe('buildVerdict', () => {
  const now = new Date('2026-11-12T00:00:00Z');
  const fresh = {
    syncId: 'sync-1',
    dataSyncedAt: new Date('2026-11-11T23:50:00Z'),
    now,
    staleAfterMs: 60 * 60_000,
  };

  it('fails and returns the remediation steps when a malicious version is present', () => {
    const verdict = buildVerdict(
      matchComponents([npm('keyv', '5.5.1')], [poisonedReleases]),
      fresh
    );

    expect(verdict).toMatchObject({
      status: 'compromised',
      fail: true,
      malicious: 1,
      syncId: 'sync-1',
    });
    expect(verdict.remediation).toEqual([...COMPROMISED_REMEDIATION]);
  });

  it('passes known vulnerabilities by default and fails on them when asked', () => {
    const findings = matchComponents([npm('cookie', '0.6.0')], [cookie]);

    expect(buildVerdict(findings, fresh)).toMatchObject({
      status: 'vulnerable',
      fail: false,
      remediation: [],
    });
    expect(
      buildVerdict(findings, { ...fresh, failOnVulnerable: true }).fail
    ).toBe(true);
  });

  it('is clean when nothing matches on a fresh mirror', () => {
    expect(buildVerdict([], fresh)).toMatchObject({
      status: 'clean',
      fail: false,
      dataSyncedAt: '2026-11-11T23:50:00.000Z',
    });
  });

  it('fails as unknown when some versions could not be evaluated, and keeps compromised first', () => {
    expect(buildVerdict([], { ...fresh, unknown: 2 })).toMatchObject({
      status: 'unknown',
      fail: true,
      unknown: 2,
    });
    const malicious = matchComponents(
      [npm('keyv', '5.5.1')],
      [poisonedReleases]
    );
    expect(buildVerdict(malicious, { ...fresh, unknown: 2 }).status).toBe(
      'compromised'
    );
  });

  it("tells the user to revoke this project's Ceviora token too when compromised", () => {
    const verdict = buildVerdict(
      matchComponents([npm('keyv', '5.5.1')], [poisonedReleases]),
      fresh
    );

    expect(
      verdict.remediation.some(step => step.includes('Ceviora CI token'))
    ).toBe(true);
  });

  it.each([
    ['an old mirror', new Date('2026-11-11T20:00:00Z')],
    ['a mirror that never synced', null],
  ])(
    'fails as stale on %s: an empty result cannot be trusted',
    (_label, dataSyncedAt) => {
      expect(buildVerdict([], { ...fresh, dataSyncedAt })).toMatchObject({
        status: 'stale',
        fail: true,
      });
    }
  );
});
