/**
 * `--fail-on <severity>` (ADR-0023 section 6, PR-4 of decision 01a265da): the threshold is a label, a vulnerable
 * version at or above it or of unknown severity fails the build, the check reads the rank column only, and a CLI that
 * asked for a threshold trusts only a server that repeats it (an older server drops the key and would answer pass).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  appliedFailOn,
  buildRequest,
  exitCodeFor,
  main,
  parseArgs,
  report,
} from '../../../cli/ceviora-check.mjs';
import {
  CheckRequestSchema,
  CheckResponseSchema,
  CONTRACT_VERSION,
  FAIL_ON_SEVERITIES,
} from '@/app/lib/supply-chain/contract';
import { storedRank } from '@/app/lib/supply-chain/cvss';
import {
  buildVerdict,
  severityFailures,
  type Finding,
} from '@/app/lib/supply-chain/match';

// Built at run time: not a credential
const FAKE_TOKEN = ['cvr', 'test', 'y'].join('_');

const finding = (advisoryId: string, isMalicious = false): Finding => ({
  advisoryId,
  isMalicious,
  summary: null,
  aliases: [],
  ecosystem: 'npm',
  name: `pkg-${advisoryId}`,
  version: '1.0.0',
  direct: true,
  dev: false,
  reason: 'semver-range',
});

const fresh = {
  syncId: 'sync-1',
  dataSyncedAt: new Date('2026-12-12T00:00:00Z'),
  now: new Date('2026-12-12T00:10:00Z'),
  staleAfterMs: 60 * 60_000,
};

const ranks: Record<string, number | null> = {
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
  unknown: null,
};
const rankOf = (id: string) => ranks[id] ?? null;

describe('storedRank: the rank column as the CI check reads it', () => {
  it('accepts the integers 1 to 4 only', () => {
    for (const rank of [1, 2, 3, 4]) expect(storedRank(rank)).toBe(rank);
    for (const value of [0, 5, -1, 3.5, '3', null, undefined, NaN, {}, [3]])
      expect(storedRank(value)).toBeNull();
  });
});

describe('severityFailures and buildVerdict with a threshold', () => {
  const all = Object.keys(ranks).map(id => finding(id));

  it('counts the vulnerable findings at or above the threshold, and every unknown one', () => {
    expect(severityFailures(all, 'critical', rankOf)).toBe(2); // critical, unknown
    expect(severityFailures(all, 'high', rankOf)).toBe(3);
    expect(severityFailures(all, 'moderate', rankOf)).toBe(4);
    expect(severityFailures(all, 'low', rankOf)).toBe(5);
  });

  it('treats every rank as unknown when the ranks are not given (fail-closed)', () => {
    expect(severityFailures([finding('low')], 'critical')).toBe(1);
  });

  it('leaves malicious findings out: they fail on their own', () => {
    expect(
      severityFailures(
        [finding('low', true), finding('unknown', true)],
        'high',
        rankOf
      )
    ).toBe(0);
  });

  it('fails a vulnerable verdict only when a finding reaches the threshold or is unknown', () => {
    const below = buildVerdict([finding('moderate')], {
      ...fresh,
      failOn: 'high',
      rankOf,
    });
    expect(below).toMatchObject({
      status: 'vulnerable',
      fail: false,
      failOn: 'high',
      severityFailures: 0,
    });
    for (const id of ['high', 'critical', 'unknown'])
      expect(
        buildVerdict([finding('moderate'), finding(id)], {
          ...fresh,
          failOn: 'high',
          rankOf,
        })
      ).toMatchObject({ fail: true, failOn: 'high', severityFailures: 1 });
  });

  it('fails when either flag fails it', () => {
    const verdict = buildVerdict([finding('low')], {
      ...fresh,
      failOn: 'critical',
      failOnVulnerable: true,
      rankOf,
    });
    expect(verdict).toMatchObject({ fail: true, severityFailures: 0 });
  });

  it('leaves the verdict as before without a threshold (no new keys)', () => {
    const verdict = buildVerdict([finding('critical')], { ...fresh, rankOf });
    expect(verdict.fail).toBe(false);
    expect(Object.hasOwn(verdict, 'failOn')).toBe(false);
    expect(Object.hasOwn(verdict, 'severityFailures')).toBe(false);
  });

  it('builds a response the contract accepts', () => {
    const verdict = buildVerdict([finding('unknown')], {
      ...fresh,
      failOn: 'low',
      rankOf,
    });
    expect(
      CheckResponseSchema.safeParse({
        contractVersion: CONTRACT_VERSION,
        ...verdict,
      }).success
    ).toBe(true);
  });
});

describe('the contract of --fail-on', () => {
  const request = {
    ref: 'main',
    lockfileKind: 'pnpm-lock',
    components: [],
  };

  it('accepts the labels only, never a number or another spelling', () => {
    expect(Object.keys(FAIL_ON_SEVERITIES)).toEqual([
      'critical',
      'high',
      'moderate',
      'low',
    ]);
    for (const failOn of Object.keys(FAIL_ON_SEVERITIES))
      expect(CheckRequestSchema.safeParse({ ...request, failOn }).success).toBe(
        true
      );
    for (const failOn of ['medium', 'HIGH', 'none', 7, 7.5, '7.0', ''])
      expect(CheckRequestSchema.safeParse({ ...request, failOn }).success).toBe(
        false
      );
  });

  it('keeps a request without it as before', () => {
    const parsed = CheckRequestSchema.parse(request);
    expect(Object.hasOwn(parsed, 'failOn')).toBe(false);
  });

  it('sends the threshold and its count together in a response', () => {
    const base = {
      contractVersion: CONTRACT_VERSION,
      status: 'clean',
      fail: false,
      malicious: 0,
      vulnerable: 0,
      unknown: 0,
      syncId: null,
      dataSyncedAt: null,
      remediation: [],
      findings: [],
    };
    expect(CheckResponseSchema.safeParse(base).success).toBe(true);
    expect(
      CheckResponseSchema.safeParse({
        ...base,
        failOn: 'high',
        severityFailures: 0,
      }).success
    ).toBe(true);
    expect(
      CheckResponseSchema.safeParse({ ...base, failOn: 'high' }).success
    ).toBe(false);
    expect(
      CheckResponseSchema.safeParse({ ...base, severityFailures: 0 }).success
    ).toBe(false);
  });
});

describe('ceviora check --fail-on', () => {
  const vulnerable = {
    contractVersion: 1,
    status: 'vulnerable',
    fail: false,
    malicious: 0,
    vulnerable: 1,
    unknown: 0,
    findings: [{ ...finding('x') }],
    remediation: [],
  };

  it('parses the labels and refuses anything else', () => {
    expect(parseArgs(['--fail-on', 'moderate']).failOn).toBe('moderate');
    expect(parseArgs([]).failOn).toBeNull();
    for (const bad of ['medium', '7', 'HIGH', 'none'])
      expect(() => parseArgs(['--fail-on', bad])).toThrow(
        '--fail-on must be critical, high, moderate or low'
      );
    expect(() => parseArgs(['--fail-on'])).toThrow('--fail-on needs a value');
  });

  it('sends the threshold only when it is given, in a request the server accepts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-fail-on-'));
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}
`
    );
    const withIt = buildRequest(
      parseArgs(['--ref', 'main', '--fail-on', 'high']),
      dir,
      {}
    );
    expect(withIt.failOn).toBe('high');
    expect(CheckRequestSchema.safeParse(withIt).success).toBe(true);
    const without = buildRequest(parseArgs(['--ref', 'main']), dir, {});
    expect(Object.hasOwn(without, 'failOn')).toBe(false);
  });

  it('fails on the count the server applied, passes on 0, and cannot pass when the server did not apply it', () => {
    const applied = (n: number) => ({
      ...vulnerable,
      fail: n > 0,
      failOn: 'high',
      severityFailures: n,
    });
    expect(exitCodeFor(applied(1), 'fail', false, 'high')).toBe(1);
    expect(exitCodeFor(applied(0), 'fail', false, 'high')).toBe(0);
    // An older server dropped the key: never a pass, and --on-error warn decides as for any unchecked result
    expect(exitCodeFor(vulnerable, 'fail', false, 'high')).toBe(2);
    expect(exitCodeFor(vulnerable, 'warn', false, 'high')).toBe(0);
    // A threshold that is not the one asked for, or a count that is not a count
    expect(
      exitCodeFor({ ...applied(0), failOn: 'critical' }, 'fail', false, 'high')
    ).toBe(2);
    for (const n of [-1, 0.5, '0', null, Number.NaN])
      expect(
        exitCodeFor(
          { ...vulnerable, failOn: 'high', severityFailures: n },
          'fail',
          false,
          'high'
        )
      ).toBe(2);
    // A count above 0 fails even when the server's own flag says otherwise
    expect(
      exitCodeFor({ ...applied(2), fail: false }, 'fail', false, 'high')
    ).toBe(1);
    // A clean verdict from a server that applied it passes
    expect(
      exitCodeFor(
        {
          ...vulnerable,
          status: 'clean',
          vulnerable: 0,
          findings: [],
          failOn: 'high',
          severityFailures: 0,
        },
        'fail',
        false,
        'high'
      )
    ).toBe(0);
  });

  it('a malicious finding fails, and an applied threshold that failed fails a limited match too', () => {
    expect(
      exitCodeFor(
        {
          ...vulnerable,
          status: 'compromised',
          findings: [finding('m', true)],
        },
        'fail',
        false,
        'high'
      )
    ).toBe(1);
    expect(
      exitCodeFor(
        {
          ...vulnerable,
          failOn: 'high',
          severityFailures: 1,
          limit: 'evaluations',
          notEvaluated: 'vulnerable',
        },
        'fail',
        false,
        'high'
      )
    ).toBe(1);
  });

  it('says why in the log', () => {
    const lines: string[] = [];
    report(
      { ...vulnerable, fail: true, failOn: 'high', severityFailures: 1 },
      { components: [], skipped: {}, failOn: 'high' },
      (line: string) => lines.push(line)
    );
    expect(lines.join('\n')).toContain(
      '--fail-on high: 1 advisory of the vulnerable versions above is high or higher, or of unknown severity.'
    );
    const older: string[] = [];
    report(
      vulnerable,
      { components: [], skipped: {}, failOn: 'high' },
      (line: string) => older.push(line)
    );
    expect(older.join('\n')).toContain(
      'The server did not apply --fail-on high'
    );
    const none: string[] = [];
    report(vulnerable, { components: [], skipped: {} }, (line: string) =>
      none.push(line)
    );
    expect(none.join('\n')).not.toContain('--fail-on');
  });

  it('end to end: an older server that drops the key makes the run unchecked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-fail-on-main-'));
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}
`
    );
    const answer = (body: object) =>
      vi.fn(
        async () =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
      );
    const env = {
      CEVIORA_URL: 'https://ceviora.example',
      CEVIORA_TOKEN: FAKE_TOKEN,
      GITHUB_REF_NAME: 'main',
    };
    const args = [
      '--lockfile',
      join(dir, 'pnpm-lock.yaml'),
      '--fail-on',
      'high',
    ];
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const older = answer(vulnerable);
      expect(await main(args, env, older)).toBe(2);
      expect(JSON.parse(String(older.mock.calls[0][1]?.body)).failOn).toBe(
        'high'
      );
      expect(
        await main(
          args,
          env,
          answer({
            ...vulnerable,
            fail: true,
            failOn: 'high',
            severityFailures: 1,
          })
        )
      ).toBe(1);
      expect(
        await main(
          args,
          env,
          answer({ ...vulnerable, failOn: 'high', severityFailures: 0 })
        )
      ).toBe(0);
    } finally {
      write.mockRestore();
    }
  });

  it('exports the check the CLI uses for an applied threshold', () => {
    expect(appliedFailOn({ failOn: 'low', severityFailures: 0 }, 'low')).toBe(
      true
    );
    expect(appliedFailOn({ failOn: 'low' }, 'low')).toBe(false);
    expect(appliedFailOn(null, 'low')).toBe(false);
  });
});

describe('an applied threshold that failed is never left unchecked (CRO-1)', () => {
  const failed = {
    contractVersion: 1,
    fail: true,
    malicious: 0,
    vulnerable: 1,
    unknown: 0,
    findings: [{ ...finding('x') }],
    remediation: [],
    failOn: 'critical',
    severityFailures: 1,
  };
  it.each(['stale', 'unknown'])(
    '%s with fail or warn gives 1, like --fail-on-vulnerable',
    status => {
      for (const onError of ['fail', 'warn']) {
        const verdict = { ...failed, status };
        expect(exitCodeFor(verdict, onError, false, 'critical')).toBe(1);
        expect(exitCodeFor(verdict, onError, true, null)).toBe(1);
      }
    }
  );
  it('a limited match with warn gives 1', () => {
    const verdict = {
      ...failed,
      status: 'vulnerable',
      limit: 'evaluations',
      notEvaluated: 'vulnerable',
    };
    expect(exitCodeFor(verdict, 'warn', false, 'critical')).toBe(1);
  });
  it('without the echo it stays unchecked: 2, or 0 with warn', () => {
    const { failOn: _f, severityFailures: _s, ...old } = failed;
    const verdict = { ...old, status: 'vulnerable' };
    expect(exitCodeFor(verdict, 'fail', false, 'critical')).toBe(2);
    expect(exitCodeFor(verdict, 'warn', false, 'critical')).toBe(0);
  });
});

describe('severityFailures treats any value outside 1 to 4 as unknown (CRO-2)', () => {
  it.each([0, -1, 5, 2.5, Number.NaN, undefined, '3'])(
    '%s fails --fail-on low',
    raw => {
      expect(
        severityFailures(
          [finding('x')],
          'low',
          () => raw as unknown as number | null
        )
      ).toBe(1);
    }
  );
});

describe('the CLI accepts every threshold the server knows (CRO-3)', () => {
  it.each(Object.keys(FAIL_ON_SEVERITIES))('%s', label => {
    expect(parseArgs(['--fail-on', label]).failOn).toBe(label);
  });
});
