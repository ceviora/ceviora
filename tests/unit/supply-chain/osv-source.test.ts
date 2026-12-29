import { describe, expect, it, vi } from 'vitest';
import {
  normalizeOsvRecord,
  rangePairs,
} from '@/app/lib/supply-chain/osv-record';
import {
  OSV_BUCKET,
  createOsvSource,
  PermanentFetchError,
  parseIndex,
} from '@/app/lib/supply-chain/osv-source';
import { isDeterministicDbError } from '@/app/lib/supply-chain/osv-sync';

// Trimmed copies of real records (fields the mirror reads)
const malRecord = {
  schema_version: '1.7.5',
  id: 'MAL-2026-6582',
  published: '2026-06-29T06:12:06Z',
  modified: '2026-07-09T17:31:55.789292890Z',
  aliases: ['GHSA-3mxc-g5f6-qr8c'],
  summary: 'Malicious code in openai-agents-helpers (npm)',
  details: 'x'.repeat(10),
  affected: [
    {
      package: {
        ecosystem: 'npm',
        name: 'openai-agents-helpers',
        purl: 'pkg:npm/openai-agents-helpers',
      },
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }],
      versions: ['1.3.2', '1.3.3', '1.3.2'],
      database_specific: { source: 'https://example.invalid' },
    },
  ],
};
const ghsaRecord = {
  id: 'GHSA-pxg6-pf52-xh8x',
  modified: '2026-01-02T00:00:00Z',
  affected: [
    {
      package: { ecosystem: 'npm', name: 'cookie' },
      ranges: [
        { type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '0.7.0' }] },
      ],
    },
    { package: { ecosystem: 'PyPI', name: 'cookie' }, versions: ['1.0'] },
  ],
};

describe('rangePairs', () => {
  it('pairs introduced with fixed or last_affected, and keeps an open range', () => {
    expect(
      rangePairs([
        { introduced: '1.0.0' },
        { fixed: '1.2.0' },
        { introduced: '2.0.0' },
        { last_affected: '2.1.0' },
        { introduced: '3.0.0' },
      ])
    ).toEqual([
      { introduced: '1.0.0', fixed: '1.2.0', lastAffected: null },
      { introduced: '2.0.0', fixed: null, lastAffected: '2.1.0' },
      { introduced: '3.0.0', fixed: null, lastAffected: null },
    ]);
  });
});

describe('rangePairs: events out of order', () => {
  it('pairs events in version order, as OSV evaluates them', () => {
    expect(rangePairs([{ fixed: '1.2.0' }, { introduced: '0' }])).toEqual([
      { introduced: '0', fixed: '1.2.0', lastAffected: null },
    ]);
  });
});

describe('normalizeOsvRecord', () => {
  it('keeps the listed versions (deduplicated) and the open range of a malicious package', () => {
    const result = normalizeOsvRecord(malRecord, 'npm');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.advisory).toMatchObject({
      id: 'MAL-2026-6582',
      isMalicious: true,
      aliases: ['GHSA-3mxc-g5f6-qr8c'],
    });
    expect(result.value.versions.map(v => v.version)).toEqual([
      '1.3.2',
      '1.3.3',
    ]);
    expect(result.value.ranges).toEqual([
      {
        ecosystem: 'npm',
        name: 'openai-agents-helpers',
        rangeType: 'SEMVER',
        introduced: '0',
        fixed: null,
        lastAffected: null,
      },
    ]);
  });

  it('keeps only the packages of the mirrored ecosystem', () => {
    const result = normalizeOsvRecord(ghsaRecord, 'npm');

    expect(result.ok && result.value.versions).toEqual([]);
    expect(result.ok && result.value.ranges).toEqual([
      {
        ecosystem: 'npm',
        name: 'cookie',
        rangeType: 'SEMVER',
        introduced: '0',
        fixed: '0.7.0',
        lastAffected: null,
      },
    ]);
  });

  it.each([
    ['null', null],
    ['missing', undefined],
  ])(
    'skips an affected entry whose package is %s (a GIT-only entry) and keeps the others',
    (_label, pkg) => {
      // Trimmed from npm/EEF-CVE-2026-56812.json, which has `"package": null` next to the npm entry
      const result = normalizeOsvRecord(
        {
          ...ghsaRecord,
          affected: [
            ...ghsaRecord.affected,
            {
              package: pkg,
              ranges: [
                {
                  type: 'GIT',
                  repo: 'https://github.com/phoenixframework/phoenix',
                  events: [{ introduced: '2270aaf2' }, { fixed: '7f7b971c' }],
                },
              ],
              versions: ['v1.7.23'],
            },
          ],
        },
        'npm'
      );

      expect(result.ok).toBe(true);
      expect(result.ok && result.value.ranges).toEqual([
        expect.objectContaining({ name: 'cookie', fixed: '0.7.0' }),
      ]);
      expect(result.ok && result.value.versions).toEqual([]);
      expect(result.ok && result.value.packagelessRanges).toBe(0);
    }
  );

  it('counts the non-GIT ranges of an entry without a package (ignored, but observed)', () => {
    const result = normalizeOsvRecord(
      {
        ...ghsaRecord,
        affected: [
          ...ghsaRecord.affected,
          {
            package: null,
            ranges: [
              { type: 'SEMVER', events: [{ introduced: '0' }] },
              { type: 'ECOSYSTEM', events: [{ introduced: '0' }] },
              { type: 'GIT', events: [{ introduced: '2270aaf2' }] },
            ],
          },
        ],
      },
      'npm'
    );

    expect(result.ok && result.value.ranges).toHaveLength(1);
    expect(result.ok && result.value.packagelessRanges).toBe(2);
  });

  it('turns lone surrogates in aliases and summary into U+FFFD (PostgreSQL cannot store them)', () => {
    const result = normalizeOsvRecord(
      {
        ...ghsaRecord,
        aliases: ['CVE-2026-1\uD800', '\uDC00CVE-2026-2'],
        summary: 'a\uDC00b\u0000',
      },
      'npm'
    );

    expect(result.ok && result.value.advisory.aliases).toEqual([
      'CVE-2026-1�',
      '�CVE-2026-2',
    ]);
    expect(result.ok && result.value.advisory.summary).toBe('a�b');
  });

  it('does not leave half of a surrogate pair when the summary is cut', () => {
    const result = normalizeOsvRecord(
      { ...ghsaRecord, summary: `${'a'.repeat(4095)}\u{1F600}` },
      'npm'
    );
    const summary = (result.ok && result.value.advisory.summary) || '';

    expect(summary).toBe(`${'a'.repeat(4095)}�`);
  });

  it.each([
    ['an id with a path', { ...malRecord, id: '../../etc/passwd' }],
    ['an id with a slash', { ...malRecord, id: 'MAL-2026/1' }],
    ['a missing modified time', { ...malRecord, modified: undefined }],
    [
      'an oversized version',
      {
        ...malRecord,
        affected: [{ ...malRecord.affected[0], versions: ['1'.repeat(300)] }],
      },
    ],
    ['not an object', 'MAL-2026-1'],
  ])('rejects %s', (_label, input) => {
    expect(normalizeOsvRecord(input, 'npm').ok).toBe(false);
  });
});

describe('isDeterministicDbError', () => {
  it('treats a JSON error of Prisma (no code) as one that will repeat', () => {
    // What Prisma throws (PrismaClientUnknownRequestError, no code) for a text[] value with a lone surrogate
    const error = Object.assign(
      new Error(
        'Invalid `tx.osvAdvisory.upsert()` invocation: JSON Error: unexpected end of hex escape at line 1 column 15'
      ),
      { name: 'PrismaClientUnknownRequestError' }
    );

    expect(isDeterministicDbError(error)).toBe(true);
    expect(isDeterministicDbError(new Error('Connection terminated'))).toBe(
      false
    );
  });
});

describe('parseIndex', () => {
  const now = new Date('2026-11-12T00:00:00Z');
  const lines = [
    '2026-11-11T16:32:17.847809761Z,MAL-2026-19132',
    '2026-11-11T16:31:46.065845769Z,MAL-2026-19141',
    '2019-12-20T02:08:50Z,GHSA-6r5x-hmgg-7h53',
  ];

  it('returns the entries oldest first', () => {
    expect(parseIndex(lines.join('\n'), now).map(e => e.id)).toEqual([
      'GHSA-6r5x-hmgg-7h53',
      'MAL-2026-19141',
      'MAL-2026-19132',
    ]);
  });

  it('drops a future-dated line instead of trusting it', () => {
    const many = [
      ...lines,
      ...Array.from(
        { length: 200 },
        (_, i) =>
          `2026-01-01T00:00:00Z,GHSA-aaaa-bbbb-${String(i).padStart(4, '0')}`
      ),
    ];
    expect(
      parseIndex(
        [...many, '2205-01-01T00:00:00Z,GHSA-xxxx-yyyy-zzzz'].join('\n'),
        now
      ).map(e => e.id)
    ).not.toContain('GHSA-xxxx-yyyy-zzzz');
  });

  it.each([
    [
      'swapped columns',
      lines.map(l => l.split(',').reverse().join(',')).join('\n'),
    ],
    ['a header only', 'modified,id\n'],
    ['an empty body', ''],
    ['a lenient time format', '99999,MAL-2026-1\n11/11/2026,MAL-2026-2'],
    [
      'too many unreadable lines',
      [...lines, 'garbage', 'more garbage'].join('\n'),
    ],
  ])('fails on %s instead of reporting nothing new', (_label, csv) => {
    expect(() => parseIndex(csv, now)).toThrow();
  });
});

describe('createOsvSource', () => {
  const ok = (body: string, headers: Record<string, string> = {}) =>
    new Response(body, { status: 200, headers });

  it('fetches from the fixed bucket without following redirects', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(ok(JSON.stringify(malRecord)));

    await createOsvSource(fetchImpl).fetchRecord('npm', 'MAL-2026-6582');

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${OSV_BUCKET}/npm/MAL-2026-6582.json`);
    expect(init.redirect).toBe('error');
  });

  it('refuses an id that is not an OSV id before making a request', async () => {
    const fetchImpl = vi.fn();

    await expect(
      createOsvSource(fetchImpl).fetchRecord('npm', '../index.html')
    ).rejects.toThrow('invalid OSV id');
    await expect(
      createOsvSource(fetchImpl).fetchRecord('../npm', 'MAL-2026-1')
    ).rejects.toThrow('invalid ecosystem');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns null for a record that no longer exists', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('', { status: 404 }));

    expect(
      await createOsvSource(fetchImpl).fetchRecord('npm', 'MAL-2026-1')
    ).toBeNull();
  });

  it('stops reading a response over the size limit, whatever content-length says', async () => {
    const huge = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        new Response(huge, { status: 200, headers: { 'content-length': '10' } })
      );

    await expect(
      createOsvSource(fetchImpl).fetchRecord('npm', 'MAL-2026-1')
    ).rejects.toThrow(/larger than/);
  });

  it('fails the listing on an HTTP error instead of returning an empty list', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('', { status: 503 }));

    await expect(createOsvSource(fetchImpl).listIndex('npm')).rejects.toThrow(
      'HTTP 503'
    );
  });
});
