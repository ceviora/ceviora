// @vitest-environment node
/**
 * What must hold for the exit code whatever the server answers: every combination of the conditions exitCodeFor branches
 * on, against rules written from the documents (cli/README.md, ADR-0023 section 6) and not from the code; then the real
 * verdicts of the server; then answers that contradict themselves, through the whole program.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exitCodeFor, main } from '../../../cli/ceviora-check.mjs';
import { buildVerdict } from '@/app/lib/supply-chain/match';

const finding = (isMalicious: unknown) => ({
  advisoryId: 'X-1',
  isMalicious,
  summary: null,
  aliases: [],
  ecosystem: 'npm',
  name: 'keyv',
  version: '5.5.1',
  direct: true,
  dev: false,
  reason: 'listed-version',
});
type Verdict = Record<string, unknown>;
const ABSENT = Symbol('absent');
const KNOWN = ['compromised', 'vulnerable', 'clean', 'stale', 'unknown'];

const VALUES: Record<string, unknown[]> = {
  status: [...KNOWN, 'quarantined', ABSENT],
  fail: [true, false, ABSENT, 'false'],
  findings: [
    ABSENT,
    [],
    [finding(false)],
    [finding(false), finding(true)],
    [finding('true')],
    [finding(undefined)],
    [null],
    { 0: finding(true) },
  ],
  vulnerable: [ABSENT, 0, 1, '1', [1], { valueOf: 1, toString: 1 }],
  malicious: [ABSENT, 0, 1, null],
  unknown: [ABSENT, 0, 1, 'x'],
  threshold: [ABSENT, ['high', 0], ['high', 2], ['low', 0], ['high', '1']],
  limit: [ABSENT, 'findings'],
  contractVersion: [ABSENT, 1, 2],
};

function* verdicts(keys = Object.keys(VALUES)): Generator<Verdict> {
  const [key, ...rest] = keys;
  if (key === undefined) {
    yield {};
    return;
  }
  for (const tail of verdicts(rest))
    for (const value of VALUES[key]!) {
      if (value === ABSENT) yield tail;
      else if (key === 'threshold') {
        const [failOn, severityFailures] = value as unknown[];
        yield { ...tail, failOn, severityFailures };
      } else yield { ...tail, [key]: value };
    }
}

/** Every rule the answer breaks, by name (empty: all hold). */
function broken(v: Verdict, failOnVulnerable: boolean, failOn: string | null) {
  const strict = exitCodeFor(v, 'fail', failOnVulnerable, failOn);
  const warn = exitCodeFor(v, 'warn', failOnVulnerable, failOn);
  const list = Array.isArray(v.findings) ? (v.findings as Verdict[]) : null;
  const out: string[] = [];
  const rule = (name: string, holds: boolean) => holds || out.push(name);

  rule('0, 1 or 2', [0, 1, 2].includes(strict));
  rule('warn only turns 2 into 0', warn === (strict === 2 ? 0 : strict));
  if (
    v.status === 'compromised' ||
    v.malicious === 1 ||
    list?.some(f => f?.isMalicious)
  )
    rule('any sign of a malicious version is 1', strict === 1);
  const vulnerableFound =
    (v.vulnerable !== undefined && v.vulnerable !== 0) ||
    (list?.length ?? 0) > 0;
  const vulnerable = v.status === 'vulnerable' || vulnerableFound;
  if (failOnVulnerable && vulnerable)
    rule('--fail-on-vulnerable is 1', strict === 1);
  const applied = v.failOn === failOn && v.severityFailures !== '1';
  if (failOn && applied && v.severityFailures === 2)
    rule('a threshold that failed is 1', strict === 1);
  if (v.fail === true) rule('fail: true never passes', strict !== 0);
  if (
    v.fail === true &&
    /^(clean|vuln)/.test(`${v.status}`) &&
    !failOn &&
    !('limit' in v)
  )
    rule('fail: true is 1, contradiction or not', strict === 1);
  if (strict === 0) {
    rule('pass: a known, decided status', /^(clean|vuln)/.test(`${v.status}`));
    rule('pass: fail is false', v.fail === false);
    rule('pass: no limit', !('limit' in v));
    rule('pass: the threshold was applied', !failOn || applied);
    rule('pass: a list of findings', list !== null);
    rule(
      'pass: findings that say what they are',
      list?.every(f => typeof f?.isMalicious === 'boolean') ?? false
    );
    rule('pass: nothing left unevaluated', v.unknown !== 1);
    rule(
      'pass: counts are counts',
      [v.vulnerable, v.malicious, v.unknown].every(
        c => c === undefined || typeof c === 'number'
      )
    );
    rule('pass: a contract it knows', v.contractVersion !== 2);
    if (v.status === 'vulnerable')
      rule('pass: vulnerable names or counts one', vulnerableFound);
    if (v.status === 'clean')
      rule('pass: clean has nothing', !v.vulnerable && list?.length === 0);
  }
  return out;
}

describe('the exit code, for every combination of what it depends on', () => {
  it('keeps every rule', () => {
    const failures = new Map<string, string>();
    let checked = 0;
    for (const v of verdicts())
      for (const failOnVulnerable of [false, true])
        for (const failOn of [null, 'high']) {
          checked += 1;
          let names: string[];
          try {
            names = broken(v, failOnVulnerable, failOn);
          } catch (error) {
            names = [`never throws (${String(error)})`];
          }
          for (const name of names)
            if (!failures.has(name))
              failures.set(
                name,
                JSON.stringify({ v, failOnVulnerable, failOn })
              );
        }
    expect(checked).toBeGreaterThan(500_000);
    expect(Object.fromEntries(failures)).toEqual({});
  }, 60_000);

  it('a malicious finding fails wherever it is in the list', () => {
    const v = { status: 'vulnerable', fail: false, contractVersion: 1 };
    for (const at of [0, 1, 2]) {
      const findings = [0, 1, 2].map(i => finding(i === at));
      expect(exitCodeFor({ ...v, findings }, 'warn')).toBe(1);
    }
  });

  it.each([null, undefined, 'clean', 0, []])(
    'an answer that is not an object is not a pass: %j',
    v => {
      expect(exitCodeFor(v, 'fail', true, 'high')).toBe(2);
    }
  );
});

describe('the exit code of the verdicts the server makes', () => {
  const now = new Date('2026-12-29T00:00:00Z');
  const RANKS = { critical: 4, high: 3, moderate: 2, low: 1 } as const;
  it('is what the documents say', () => {
    const wrong: string[] = [];
    let checked = 0;
    for (const bad of [0, 2])
      for (const vulnerable of [0, 1, 3])
        for (const unknown of [0, 1])
          for (const synced of [null, now, new Date(0)])
            for (const failOnVulnerable of [false, true])
              for (const failOn of [
                undefined,
                ...(Object.keys(RANKS) as (keyof typeof RANKS)[]),
              ])
                for (const rank of [null, 1, 2, 3, 4]) {
                  checked += 1;
                  const v = {
                    contractVersion: 1,
                    ...buildVerdict(
                      [
                        ...Array.from({ length: vulnerable }, () =>
                          finding(false)
                        ),
                        ...Array.from({ length: bad }, () => finding(true)),
                      ] as never,
                      {
                        syncId: null,
                        dataSyncedAt: synced,
                        now,
                        staleAfterMs: 1_000,
                        failOnVulnerable,
                        unknown,
                        failOn,
                        rankOf: () => rank,
                      }
                    ),
                  };
                  const failed =
                    bad > 0 ||
                    (vulnerable > 0 &&
                      (failOnVulnerable ||
                        (failOn !== undefined &&
                          (rank === null || rank >= RANKS[failOn]))));
                  const undecided = synced !== now || unknown > 0;
                  const want = failed ? 1 : undecided ? 2 : 0;
                  const got = exitCodeFor(
                    v,
                    'fail',
                    failOnVulnerable,
                    failOn ?? null
                  );
                  if (got !== want)
                    wrong.push(`${got} for ${JSON.stringify(v)}`);
                }
    expect(checked).toBeGreaterThan(1_500);
    expect(wrong).toEqual([]);
  });
});

describe('an answer that contradicts itself, through the whole program', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cv-verdict-'));
    writeFileSync(
      join(dir, 'package-lock.json'),
      JSON.stringify({
        name: 'x',
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { keyv: '5.5.1' } },
          'node_modules/keyv': {
            version: '5.5.1',
            resolved: 'https://registry.npmjs.org/keyv/-/keyv-5.5.1.tgz',
          },
        },
      })
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const clean = {
    contractVersion: 1,
    status: 'clean',
    fail: false,
    findings: [],
    malicious: 0,
    vulnerable: 0,
    unknown: 0,
    syncId: null,
    dataSyncedAt: '2026-12-29T00:00:00.000Z',
    remediation: [],
  };
  async function answer(body: Verdict, args: string[] = []) {
    const lines: string[] = [];
    const out = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(s => lines.push(String(s)) > 0);
    try {
      const code = await main(
        [
          '--lockfile',
          join(dir, 'package-lock.json'),
          '--ref',
          'main',
          ...args,
        ],
        { CEVIORA_URL: 'http://localhost:1', CEVIORA_TOKEN: 'x', HOME: dir },
        async () => new Response(JSON.stringify(body))
      );
      return { code, log: lines.join('') };
    } finally {
      out.mockRestore();
    }
  }
  const SAYS = 'contradicts itself or is not complete';

  it('says nothing of the kind about a good answer', async () => {
    const r = await answer(clean);
    expect(r.code).toBe(0);
    expect(r.log).not.toContain(SAYS);
  });

  const { findings: _none, ...noList } = clean;
  it.each<[string, Verdict, number, string[]]>([
    ['a malicious count without a list', { ...clean, malicious: 1 }, 1, []],
    [
      'the same with warn',
      { ...clean, malicious: 1 },
      1,
      ['--on-error', 'warn'],
    ],
    ['isMalicious as text', { ...clean, findings: [finding('true')] }, 1, []],
    ['no list', noList, 2, []],
    [
      'a list that is not one',
      { ...clean, findings: { 0: finding(true) } },
      2,
      [],
    ],
    ['a finding that is null', { ...clean, findings: [null] }, 2, []],
    ['a version left unevaluated', { ...clean, unknown: 1 }, 2, []],
    ['another contract', { ...clean, contractVersion: 2 }, 2, []],
    [
      'a count that is an object',
      {
        ...clean,
        status: 'vulnerable',
        findings: [finding(false)],
        vulnerable: { valueOf: 1, toString: 1 },
      },
      2,
      [],
    ],
  ])(
    '%s is never a pass, and the log says why',
    async (_name, body, code, args) => {
      const r = await answer(body, args);
      expect(r.code).toBe(code);
      expect(r.log).toContain(SAYS);
    }
  );

  const findingsFile = async (body: Verdict) => {
    const out = join(dir, 'findings.json');
    const { code } = await answer(body, ['--findings-out', out]);
    return { code, written: existsSync(out) };
  };
  it('writes no findings file: an empty one would close the open Issues', async () => {
    expect(await findingsFile(clean)).toEqual({ code: 0, written: true });
    expect(await findingsFile({ ...clean, malicious: 1 })).toEqual({
      code: 1,
      written: false,
    });
    for (const over of [{ unknown: 1 }, { vulnerable: 3 }])
      expect(await findingsFile({ ...clean, ...over })).toEqual({
        code: 2,
        written: false,
      });
  });

  // String() of this throws, and the report prints these fields
  const ODD = { valueOf: 1, toString: 1 };
  it.each<[string, Verdict]>([
    ['dataSyncedAt', { ...clean, dataSyncedAt: ODD }],
    ['limit', { ...clean, limit: ODD }],
    [
      'a name',
      {
        ...clean,
        status: 'vulnerable',
        findings: [{ ...finding(false), name: ODD }],
      },
    ],
  ])(
    'an answer that cannot be shown is unchecked, not a crash: %s',
    async (_n, body) => {
      expect(await findingsFile(body)).toEqual({ code: 2, written: false });
      expect((await answer(body, ['--on-error', 'warn'])).code).toBe(0);
      const bad = { ...body, malicious: 1 };
      expect((await answer(bad, ['--on-error', 'warn'])).code).toBe(1);
    }
  );

  it('a malicious finding next to a null one is still listed', async () => {
    const r = await answer({
      ...clean,
      status: 'compromised',
      fail: true,
      malicious: 1,
      findings: [null, finding(true)],
    });
    expect(r.code).toBe(1);
    expect(r.log).toContain('keyv@5.5.1');
  });

  it('writes no findings file when the list is shorter than the counts', async () => {
    const vulnerable = { ...clean, status: 'vulnerable', vulnerable: 1 };
    const list = [finding(false)];
    expect(await findingsFile({ ...vulnerable, findings: list })).toEqual({
      code: 0,
      written: true,
    });
    for (const body of [
      { ...vulnerable, vulnerable: 3 },
      { ...vulnerable, vulnerable: 3, findings: list },
    ])
      expect((await findingsFile(body)).written).toBe(false);
    const compromised = {
      ...clean,
      status: 'compromised',
      fail: true,
      malicious: 1,
    };
    expect(
      await findingsFile({ ...compromised, findings: [finding(true)] })
    ).toEqual({ code: 1, written: true });
    expect(await findingsFile({ ...compromised, findings: list })).toEqual({
      code: 1,
      written: false,
    });
  });

  it('counts the two kinds apart, takes an absent count as none, and says why there is no file', async () => {
    const both = {
      ...clean,
      status: 'compromised',
      fail: true,
      malicious: 1,
      vulnerable: 2,
      findings: [finding(true), finding(false)],
    };
    expect((await findingsFile(both)).written).toBe(false);
    const WHY = 'no findings file';
    const args = ['--findings-out', join(dir, 'findings.json')];
    expect((await answer(both, args)).log).toContain(WHY);
    expect((await answer(both)).log).not.toContain(WHY);
    const { malicious: _m, vulnerable: _v, ...noCounts } = both;
    expect((await findingsFile(noCounts)).written).toBe(true);
    expect((await answer(noCounts, args)).log).not.toContain(WHY);
  });

  it('an empty list or object as a count is a contradiction, not a sign', async () => {
    for (const malicious of [[], {}])
      expect((await answer({ ...clean, malicious })).code).toBe(2);
  });

  it('reads the names of a Cargo.lock without a crash', async () => {
    const lock = join(dir, 'Cargo.lock');
    writeFileSync(
      lock,
      `version = 4

[[package]]
name = "serde_json"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "${'a'.repeat(64)}"
`
    );
    const crate = {
      ...finding(false),
      ecosystem: 'crates.io',
      name: 'serde-json',
      version: '1.0.0',
    };
    const body = (over: object) => ({
      ...clean,
      status: 'vulnerable',
      vulnerable: 1,
      findings: [{ ...crate, ...over }],
    });
    const args = ['--lockfile', lock];
    const good = await answer(body({}), args);
    expect(good.code).toBe(0);
    expect(good.log).toContain('serde_json@1.0.0');
    for (const over of [{ name: ODD }, { version: ODD }]) {
      expect((await answer(body(over), args)).code).toBe(2);
      expect(
        (await answer(body(over), [...args, '--on-error', 'warn'])).code
      ).toBe(0);
    }
  });
});
