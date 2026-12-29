import { describe, expect, it } from 'vitest';
import {
  advisorySeverity,
  cvssEntriesOf,
  rankOf,
  rankOfScore,
  readAdvisorySeverity,
  scoreOf,
} from '@/app/lib/supply-chain/cvss';

const V31_CRITICAL = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'; // 9.8
const V31_MEDIUM = 'CVSS:3.1/AV:N/AC:L/PR:L/UI:R/S:U/C:L/I:L/A:N'; // 4.6
const V40_HIGH =
  'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:P/VC:H/VI:L/VA:N/SC:N/SI:N/SA:N';
const V2_HIGH = 'AV:N/AC:L/Au:N/C:P/I:P/A:P'; // 7.5

describe('scoreOf', () => {
  it('gives the known base scores', () => {
    expect(scoreOf('3.1', V31_CRITICAL)).toBe(9.8);
    expect(scoreOf('3.1', V31_MEDIUM)).toBe(4.6);
    expect(scoreOf('2.0', V2_HIGH)).toBe(7.5);
    expect(
      scoreOf(
        '4.0',
        'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N'
      )
    ).toBe(9.3);
  });

  it('scores the base metrics only, and accepts the other metrics of the grammar', () => {
    expect(scoreOf('3.1', `${V31_CRITICAL}/E:U/RL:O/RC:C/CR:L`)).toBe(9.8);
    expect(
      scoreOf(
        '4.0',
        'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/E:U/CR:L/MAV:P/S:P/U:Red'
      )
    ).toBe(9.3);
  });

  it.each([
    ['3.1', '=HYPERLINK("http://example.test")'],
    ['3.1', '=1+1'],
    ['3.1', 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/XX:Y'],
    ['3.1', 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H'], // a base metric missing
    ['3.1', 'CVSS:3.1/AC:L/AV:N/PR:N/UI:N/S:U/C:H/I:H/A:H'], // out of order
    ['3.1', `${V31_CRITICAL}/E:U/E:H`], // twice
    ['3.1', V31_CRITICAL.replace('3.1', '3.0')], // the prefix of another version
    ['3.1', `${V31_CRITICAL} `],
    ['3.1', `${V31_CRITICAL}/`],
    ['3.0', V31_CRITICAL],
    ['2.0', `(${V2_HIGH})`],
    ['2.0', `CVSS:2.0/${V2_HIGH}`],
    ['2.0', `${V2_HIGH}/E:F`],
    ['4.0', 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N'], // SA missing
    [
      '4.0',
      'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/E:U/E:A',
    ],
    [
      '4.0',
      'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/CR:L/E:U',
    ], // out of order
    ['4.0', 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:S/SA:N'], // S is environmental only
    ['4.0', 'CVSS:4.0/AV:X/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N'],
    [
      '4.0',
      `CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/${'S:X/'.repeat(80)}`,
    ],
  ] as const)('rejects %s %s', (version, vector) => {
    expect(scoreOf(version, vector)).toBeNull();
  });

  it('rejects a vector longer than 256 characters even when its grammar would pass', () => {
    const long = `${V31_CRITICAL}/E:U/RL:O/RC:C/CR:L/IR:L/AR:L/MAV:N/MAC:L/MPR:N/MUI:N/MS:U/MC:H/MI:H/MA:H`;
    expect(scoreOf('3.1', long)).not.toBeNull();
    expect(scoreOf('3.1', long + 'x'.repeat(300))).toBeNull();
    expect(scoreOf('3.1', 'x'.repeat(5000))).toBeNull();
  });
});

describe('rankOfScore', () => {
  it('uses the v3 and v4 scale, where 0.0 is None and has no rank', () => {
    expect(rankOfScore('3.1', 0)).toBeNull();
    expect(rankOfScore('4.0', 0)).toBeNull();
    expect(rankOfScore('3.1', 0.1)).toBe(1);
    expect(rankOfScore('3.1', 3.9)).toBe(1);
    expect(rankOfScore('3.1', 4.0)).toBe(2);
    expect(rankOfScore('3.1', 6.9)).toBe(2);
    expect(rankOfScore('3.1', 7.0)).toBe(3);
    expect(rankOfScore('4.0', 8.9)).toBe(3);
    expect(rankOfScore('4.0', 9.0)).toBe(4);
    expect(rankOfScore('3.0', 10)).toBe(4);
  });

  it('uses the v2 scale, which has no Critical', () => {
    expect(rankOfScore('2.0', 0)).toBe(1);
    expect(rankOfScore('2.0', 3.9)).toBe(1);
    expect(rankOfScore('2.0', 4)).toBe(2);
    expect(rankOfScore('2.0', 7)).toBe(3);
    expect(rankOfScore('2.0', 10)).toBe(3);
  });
});

describe('advisorySeverity', () => {
  it('takes the GHSA label of a GHSA record, and keeps the vectors with the computed score', () => {
    expect(
      advisorySeverity({
        id: 'GHSA-aaaa-bbbb-cccc',
        database_specific: { severity: 'MODERATE' },
        severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }],
      })
    ).toEqual({
      severity: 2,
      severitySource: 'ghsa',
      cvss: [{ version: '3.1', vector: V31_CRITICAL, baseScore: 9.8 }],
    });
  });

  it.each([
    'critical',
    'critical ',
    'URGENT',
    'Moderate',
    'MEDIUM',
    '',
    4,
    null,
  ])('does not take the label %j: it falls back to the CVSS score', label => {
    expect(
      advisorySeverity({
        id: 'GHSA-aaaa-bbbb-cccc',
        database_specific: { severity: label },
        severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }],
      })
    ).toMatchObject({ severity: 2, severitySource: 'cvss' });
  });

  it('is unknown with an unusable label and no vector', () => {
    expect(
      advisorySeverity({
        id: 'GHSA-aaaa-bbbb-cccc',
        database_specific: { severity: 'URGENT' },
      })
    ).toEqual({
      severity: null,
      severitySource: null,
      cvss: [],
    });
  });

  it('does not take a GHSA-style label from a record whose id is not a GHSA one', () => {
    expect(
      advisorySeverity({
        id: 'PYSEC-2024-1',
        database_specific: { severity: 'CRITICAL' },
        severity: [{ type: 'CVSS_V3', score: V31_MEDIUM }],
      })
    ).toMatchObject({ severity: 2, severitySource: 'cvss' });
  });

  it('ranks by the newest CVSS version present, and lists the versions newest first', () => {
    const result = advisorySeverity({
      id: 'CVE-2024-0001',
      severity: [
        { type: 'CVSS_V2', score: V2_HIGH },
        { type: 'CVSS_V3', score: V31_MEDIUM },
        { type: 'CVSS_V4', score: V40_HIGH },
      ],
    });
    expect(result.cvss.map(e => e.version)).toEqual(['4.0', '3.1', '2.0']);
    expect(result.severitySource).toBe('cvss');
    expect(result.severity).toBe(rankOfScore('4.0', result.cvss[0].baseScore));
  });

  it('keeps the first valid vector of a version, and skips the ones that do not follow its grammar', () => {
    const result = advisorySeverity({
      id: 'CVE-2024-0002',
      severity: [
        { type: 'CVSS_V3', score: '=1+1' },
        { type: 'CVSS_V3', score: V31_MEDIUM },
        { type: 'CVSS_V3', score: V31_CRITICAL },
        { type: 'CVSS_V3', score: 'x'.repeat(5000) },
        { type: 'Ubuntu', score: 'high' },
        { type: 'CVSS_V3' },
        'CVSS_V3',
      ],
    });
    expect(result.cvss).toEqual([
      { version: '3.1', vector: V31_MEDIUM, baseScore: 4.6 },
    ]);
    expect(result.severity).toBe(2);
  });

  it('gives no rank for a base score of 0.0, and keeps the vector', () => {
    const none = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N';
    expect(
      advisorySeverity({
        id: 'CVE-2024-0003',
        severity: [{ type: 'CVSS_V3', score: none }],
      })
    ).toEqual({
      severity: null,
      severitySource: null,
      cvss: [{ version: '3.1', vector: none, baseScore: 0 }],
    });
  });

  it('gives a malicious record no severity, whatever it carries', () => {
    expect(
      advisorySeverity({
        id: 'MAL-2025-1',
        database_specific: { severity: 'CRITICAL' },
        severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }],
      })
    ).toEqual({ severity: null, severitySource: null, cvss: [] });
  });

  it.each([
    null,
    undefined,
    'GHSA',
    42,
    [],
    { id: 7 },
    { id: 'GHSA-x', severity: 'HIGH' },
  ])('is unknown for the malformed record %j', record => {
    expect(advisorySeverity(record)).toEqual({
      severity: null,
      severitySource: null,
      cvss: [],
    });
  });

  it('is deterministic', () => {
    const record = {
      id: 'GHSA-aaaa-bbbb-cccc',
      database_specific: { severity: 'HIGH' },
      severity: [
        { type: 'CVSS_V4', score: V40_HIGH },
        { type: 'CVSS_V3', score: V31_CRITICAL },
      ],
    };
    expect(advisorySeverity(record)).toEqual(
      advisorySeverity(structuredClone(record))
    );
  });
});

describe('readAdvisorySeverity (fail-closed)', () => {
  const unknown = { severity: null, severitySource: null, cvss: [] };

  it('reads back what advisorySeverity stores', () => {
    const stored = advisorySeverity({
      id: 'GHSA-aaaa-bbbb-cccc',
      database_specific: { severity: 'HIGH' },
      severity: [{ type: 'CVSS_V3', score: V31_CRITICAL }],
    });
    expect(readAdvisorySeverity(stored)).toEqual(stored);
  });

  it('reads a row that is not computed yet (SQL NULL) as unknown', () => {
    expect(
      readAdvisorySeverity({ severity: null, severitySource: null, cvss: null })
    ).toEqual(unknown);
  });

  it.each([
    { severity: 7, severitySource: 'ghsa', cvss: [] },
    { severity: 0, severitySource: 'cvss', cvss: [] },
    { severity: 3, severitySource: 'nvd', cvss: [] },
    { severity: 3, severitySource: null, cvss: [] },
    { severity: null, severitySource: 'ghsa', cvss: [] },
    {
      severity: 4,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: V31_CRITICAL, baseScore: 1.0 }],
    },
    {
      severity: 4,
      severitySource: 'cvss',
      cvss: [{ version: '3.1', vector: '=1+1', baseScore: 9.8 }],
    },
    {
      severity: 4,
      severitySource: 'cvss',
      cvss: [
        { version: '3.1', vector: V31_CRITICAL, baseScore: 9.8, extra: 'x' },
      ],
    },
    {
      severity: 4,
      severitySource: 'cvss',
      cvss: [
        { version: '3.1', vector: V31_CRITICAL, baseScore: 9.8 },
        { version: '3.1', vector: V31_CRITICAL, baseScore: 9.8 },
      ],
    },
    { severity: 4, severitySource: 'cvss', cvss: { version: '3.1' } },
  ])('reads the out-of-range row %j as unknown', row => {
    expect(readAdvisorySeverity(row)).toEqual(unknown);
  });
});

describe('the v4.0 grammar at the entrance (TDA-1)', () => {
  it.each([
    [
      'a prefix other than CVSS:4.0',
      'cvss:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    ],
    [
      'a part without a colon',
      'CVSS:4.0/AV/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    ],
    [
      'a part with an empty name',
      'CVSS:4.0/:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    ],
    [
      'a skipped base metric (AC)',
      'CVSS:4.0/AV:N/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    ],
    [
      'base metrics out of order',
      'CVSS:4.0/AV:N/AT:N/AC:L/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    ],
    [
      'a value the metric does not allow',
      'CVSS:4.0/AV:X/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    ],
    [
      'an unknown metric',
      'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/ZZ:X',
    ],
    [
      'a metric twice',
      'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/E:A/E:A',
    ],
    [
      'a prototype key as a metric',
      'CVSS:4.0/__proto__:X/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    ],
    [
      'a constructor key as a metric',
      'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/constructor:X',
    ],
    ['only the prefix', 'CVSS:4.0'],
  ])('rejects %s', (_label, vector) => {
    expect(scoreOf('4.0', vector)).toBeNull();
  });
});

describe('cvssEntriesOf and rankOf', () => {
  it('reads only an array of objects with a string score, newest version first', () => {
    expect(cvssEntriesOf(undefined)).toEqual([]);
    expect(cvssEntriesOf({ type: 'CVSS_V3', score: V31_CRITICAL })).toEqual([]);
    expect(
      cvssEntriesOf([
        null,
        'CVSS_V3',
        { type: 'CVSS_V3', score: 98 },
        { type: 'CVSS_V2', score: V2_HIGH },
        { type: 'CVSS_V4', score: V40_HIGH },
        { type: 'CVSS_V3', score: V31_MEDIUM },
        { type: 'CVSS_V5', score: V31_CRITICAL },
      ]).map(e => e.version)
    ).toEqual(['4.0', '3.1', '2.0']);
  });

  it('takes the label only for a GHSA id and an exact label, then the newest score', () => {
    const cvss = cvssEntriesOf([{ type: 'CVSS_V3', score: V31_MEDIUM }]);
    expect(rankOf('GHSA-x', 'CRITICAL', cvss)).toEqual({
      severity: 4,
      severitySource: 'ghsa',
    });
    expect(rankOf('GHSA-x', 'critical', cvss)).toEqual({
      severity: 2,
      severitySource: 'cvss',
    });
    expect(rankOf('GHSA-x', '__proto__', cvss)).toEqual({
      severity: 2,
      severitySource: 'cvss',
    });
    expect(rankOf('CVE-x', 'CRITICAL', cvss)).toEqual({
      severity: 2,
      severitySource: 'cvss',
    });
    expect(rankOf('CVE-x', undefined, [])).toEqual({
      severity: null,
      severitySource: null,
    });
  });

  it('gives no rank when the newest version scores 0.0, even with a higher older one (ADR-0023 section 5)', () => {
    const cvss = cvssEntriesOf([
      {
        type: 'CVSS_V4',
        score:
          'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:N/VI:N/VA:N/SC:N/SI:N/SA:N',
      },
      { type: 'CVSS_V3', score: V31_CRITICAL },
    ]);
    expect(rankOf('PYSEC-1', undefined, cvss)).toEqual({
      severity: null,
      severitySource: null,
    });
  });
});

describe('readAdvisorySeverity rejects rows whose columns disagree (SEC-1)', () => {
  const unknown = { severity: null, severitySource: null, cvss: [] };
  const critical = { version: '3.1', vector: V31_CRITICAL, baseScore: 9.8 };
  const v40 = {
    version: '4.0',
    vector: V40_HIGH,
    baseScore: scoreOf('4.0', V40_HIGH),
  };

  it.each([
    [
      'a CVSS rank that is not the rank of the score',
      { severity: 1, severitySource: 'cvss', cvss: [critical] },
    ],
    [
      'a CVSS rank with no vector',
      { severity: 4, severitySource: 'cvss', cvss: [] },
    ],
    [
      'no rank while the newest score has one',
      { severity: null, severitySource: null, cvss: [critical] },
    ],
    [
      'versions oldest first',
      { severity: 4, severitySource: 'cvss', cvss: [critical, v40] },
    ],
    [
      'a NaN score',
      {
        severity: 4,
        severitySource: 'cvss',
        cvss: [{ ...critical, baseScore: NaN }],
      },
    ],
    [
      'an infinite score',
      {
        severity: 4,
        severitySource: 'cvss',
        cvss: [{ ...critical, baseScore: Infinity }],
      },
    ],
  ])('reads %s as unknown', (_label, row) => {
    expect(readAdvisorySeverity(row as never)).toEqual(unknown);
  });

  it('keeps a GHSA label next to vectors of any score', () => {
    const row = {
      severity: 1 as const,
      severitySource: 'ghsa' as const,
      cvss: [critical as never],
    };
    expect(readAdvisorySeverity(row)).toEqual(row);
  });
});
