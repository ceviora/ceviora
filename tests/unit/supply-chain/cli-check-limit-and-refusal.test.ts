/**
 * ADR-0032 PR-4a: the CLI and the limits of one match (ADR-0023 section 7), the PyPI range reason, and the server's
 * reason for a refusal (the 422 of a lockfile of another ecosystem than the ref's head; ADR-0032 section 4).
 *
 * A verdict whose match reached its limits is not the whole list: no findings file is written from it (so that
 * `ceviora-issues` closes nothing), and without a malicious finding it decides nothing (exit 2).
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exitCodeFor,
  main,
  report,
  serverError,
} from '../../../cli/ceviora-check.mjs';
import {
  isConclusiveVerdict,
  isLimitedVerdict,
} from '../../../cli/lib/findings.mjs';
import { CheckResponseSchema } from '@/app/lib/supply-chain/contract';

// Built at run time: not a credential, and keeps the pre-commit secret check quiet
const FAKE_TOKEN = ['cvr', 'test', 'x'].join('_');

const finding = (over: Record<string, unknown> = {}) => ({
  advisoryId: 'PYSEC-2026-1',
  isMalicious: false,
  summary: null,
  aliases: [],
  ecosystem: 'pypi',
  name: 'requests',
  version: '2.0.0',
  direct: true,
  dev: false,
  reason: 'ecosystem-range',
  ...over,
});

const verdict = (over: Record<string, unknown> = {}) => ({
  contractVersion: 1,
  status: 'vulnerable',
  fail: false,
  malicious: 0,
  vulnerable: 1,
  unknown: 0,
  syncId: 'run-1',
  dataSyncedAt: '2026-12-07T00:00:00.000Z',
  remediation: [],
  findings: [finding()],
  ...over,
});

const malicious = finding({
  advisoryId: 'MAL-2026-1',
  isMalicious: true,
  reason: 'listed-version',
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the reasons and limits the CLI reads', () => {
  it('reads a PyPI range finding as a result (CRO-2)', () => {
    expect(isConclusiveVerdict(verdict())).toBe(true);
    expect(
      isConclusiveVerdict(verdict({ findings: [finding({ reason: 'later' })] }))
    ).toBe(false);
  });

  it('never reads a verdict that reached the limits as a result, whatever the value says', () => {
    const limited = {
      status: 'compromised',
      fail: true,
      malicious: 1,
      vulnerable: 0,
      unknown: 1,
      findings: [malicious],
    };
    for (const keys of [
      { limit: 'findings', notEvaluated: 'vulnerable' },
      { limit: 'evaluations', notEvaluated: 'all' },
      { limit: 'future' },
      { notEvaluated: 'future' },
      { limit: null },
      { limit: undefined },
    ]) {
      const v = verdict({ ...limited, ...keys });
      expect(isLimitedVerdict(v)).toBe(true);
      expect(isConclusiveVerdict(v)).toBe(false);
    }
    expect(isLimitedVerdict(verdict())).toBe(false);
    expect(isLimitedVerdict(null)).toBe(false);
    expect(isLimitedVerdict('limit')).toBe(false);
    // A key inherited from the prototype is not the server's
    expect(
      isLimitedVerdict(Object.assign(Object.create({ limit: 'x' }), verdict()))
    ).toBe(false);
  });

  it('fails on a malicious finding of a limited verdict, and decides nothing without one', () => {
    const limited = { limit: 'findings', notEvaluated: 'vulnerable' };
    expect(
      exitCodeFor(
        verdict({ status: 'compromised', findings: [malicious], ...limited }),
        'fail'
      )
    ).toBe(1);
    // A limited clean or vulnerable verdict contradicts itself: not a pass
    expect(exitCodeFor(verdict({ status: 'clean', ...limited }), 'fail')).toBe(
      2
    );
    expect(exitCodeFor(verdict({ ...limited }), 'fail')).toBe(2);
    expect(
      exitCodeFor(
        verdict({ status: 'unknown', fail: true, ...limited }),
        'warn'
      )
    ).toBe(0);
    // Unchanged without the keys
    expect(exitCodeFor(verdict(), 'fail')).toBe(0);
  });

  it('says in the report that the list is not complete', () => {
    const lines: string[] = [];
    report(
      verdict({ limit: 'evaluations\u001b[31m', notEvaluated: 'all\n::x' }),
      { components: [], skipped: {} },
      (line: string) => lines.push(line)
    );
    const said = lines.join('\n');
    expect(said).toContain('reached the limits of one match');
    expect(said).toContain('not complete');
    expect(said).not.toContain('\u001b');
    expect(said).not.toContain('\n::');
    const plain: string[] = [];
    report(verdict(), { components: [], skipped: {} }, (line: string) =>
      plain.push(line)
    );
    expect(plain.join('\n')).not.toContain('limits of one match');
  });

  it('matches the server schema: both keys or neither', () => {
    const base = verdict();
    expect(CheckResponseSchema.safeParse(base).success).toBe(true);
    expect(
      CheckResponseSchema.safeParse({
        ...base,
        limit: 'findings',
        notEvaluated: 'vulnerable',
      }).success
    ).toBe(true);
    expect(
      CheckResponseSchema.safeParse({ ...base, limit: 'findings' }).success
    ).toBe(false);
    expect(
      CheckResponseSchema.safeParse({ ...base, notEvaluated: 'all' }).success
    ).toBe(false);
    expect(
      CheckResponseSchema.safeParse({
        ...base,
        limit: 'work',
        notEvaluated: 'all',
      }).success
    ).toBe(false);
    expect(
      CheckResponseSchema.safeParse({
        ...base,
        limit: 'findings',
        notEvaluated: 'none',
      }).success
    ).toBe(false);
  });
});

describe('the server reason of a refusal', () => {
  const reply = (body: BodyInit | null, status = 422) =>
    new Response(body, { status });

  it('gives the error text of the 422 of another ecosystem, on one line', async () => {
    const error =
      'the lockfile is of another ecosystem than the head of this ref: send it as another project or ref';
    expect(await serverError(reply(JSON.stringify({ error })))).toBe(
      `: ${error}`
    );
  });

  it('cleans what would act in a CI log, and keeps 200 characters', async () => {
    const said = await serverError(
      reply(
        JSON.stringify({
          error: '\n::add-mask::x \u001b[31mred\r\n' + 'y'.repeat(500),
        })
      )
    );
    expect(said.startsWith(': ')).toBe(true);
    expect(said).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(said.slice(2).startsWith('::')).toBe(false);
    expect(said.length).toBeLessThanOrEqual(202);
  });

  it('says nothing for a body that is not a JSON error string', async () => {
    for (const body of [
      'not json',
      JSON.stringify({ error: { text: 'x' } }),
      JSON.stringify({ message: 'x' }),
      JSON.stringify(['x']),
      JSON.stringify({ error: '  \n ' }),
      '',
      null,
    ])
      expect(await serverError(reply(body))).toBe('');
  });

  it('reads at most 4 KiB of the body', async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) return controller.close();
        controller.enqueue(new Uint8Array(1024).fill(0x78));
      },
    });
    // An error string past 4 KiB is cut, so it is no JSON: nothing is said
    expect(await serverError(reply(big))).toBe('');
    expect(pulled).toBeLessThan(10);
    const long = JSON.stringify({ error: 'z'.repeat(5_000) });
    expect(await serverError(reply(long))).toBe('');
  });

  it('says nothing when the body cannot be read', async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('reset');
      },
    });
    expect(await serverError(reply(broken))).toBe('');
  });
});

describe('main with a limited verdict and a refusal', () => {
  const lock = `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      keyv:
        specifier: ^5.5.0
        version: 5.5.1

packages:

  keyv@5.5.1:
    resolution: {integrity: sha512-x}
`;
  const env = {
    CEVIORA_URL: 'https://ceviora.example',
    CEVIORA_TOKEN: FAKE_TOKEN,
    GITHUB_REF_NAME: 'main',
  };
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-cli-limit-'));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), lock);
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    return { dir, stderr };
  };

  it('writes no findings file from a limited verdict, and removes the old one', async () => {
    const { dir } = setup();
    const out = join(dir, 'findings.json');
    writeFileSync(out, '[]\n');
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify(
          verdict({
            status: 'compromised',
            fail: true,
            malicious: 1,
            vulnerable: 0,
            unknown: 1,
            findings: [malicious],
            limit: 'findings',
            notEvaluated: 'vulnerable',
          })
        ),
        { status: 200 }
      )
    );
    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml'), '--findings-out', out],
      env,
      fetchImpl
    );
    expect(code).toBe(1);
    expect(existsSync(out)).toBe(false);
  });

  it('prints the reason of a 422 and stays unchecked', async () => {
    const { dir, stderr } = setup();
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'another ecosystem' }), {
        status: 422,
      })
    );
    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml')],
      env,
      fetchImpl
    );
    expect(code).toBe(2);
    expect(stderr.mock.calls.map(c => String(c[0])).join('')).toContain(
      'the server answered 422: another ecosystem'
    );
  });
});
