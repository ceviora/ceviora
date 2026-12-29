// @vitest-environment node
/**
 * The second round of fix/cli-shared-text-and-reader:
 * - SEC-1: the server's `unknown` count is a number or cleaned text in the CI log, never raw;
 * - SEC-2: `logLine` breaks the runner's `##[` / `##vso[` and leading `::` in every log helper (`clean`, `plain`,
 *   `oneLine`), not only in the dependency check;
 * - TDA-1: a missing part of a finding key reads as an empty part;
 * - TDA-5: the files the copy tests ship are exactly what the check imports;
 * - TDA-6: an answer that is not JSON, or JSON without a verdict, is unchecked and fails without `--on-error warn`.
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, report } from '../../../cli/ceviora-check.mjs';
import { findingKey } from '../../../cli/lib/finding-key.mjs';
import { logLine } from '../../../cli/lib/unsafe-chars.mjs';
import { oneLine } from '../../../cli/lib/vendor-hints.mjs';
import { plain } from '../../../cli/lib/workflow-audit.mjs';
import { checkLibFiles } from '../supply-chain/cli-check-closure';

const ROOT = join(__dirname, '..', '..', '..');
const FAKE_TOKEN = ['cvr', 'test', 'y'].join('_');

afterEach(() => {
  vi.restoreAllMocks();
});

/** No line of `text` carries a runner command, an escape or a break inside it. */
const expectNoCommand = (text: string) => {
  expect(text).not.toMatch(/##(?:vso)?\[/i);
  expect(text).not.toMatch(/^\s*::/m);
  expect(text).not.toContain('\u001b');
};

describe('the unknown count of a verdict (SEC-1)', () => {
  const lines = (unknown: unknown) => {
    const out: string[] = [];
    report(
      {
        contractVersion: 1,
        status: 'unknown',
        fail: false,
        malicious: 0,
        vulnerable: 0,
        unknown,
        findings: [],
        remediation: [],
      },
      { components: [], skipped: {} },
      (line: string) => out.push(line)
    );
    return out;
  };

  it('prints a count as a number', () => {
    expect(lines(3).join('\n')).toContain(
      '3 package version(s) could not be evaluated.'
    );
  });

  it('prints any other value cleaned, on one line', () => {
    const out = lines(
      '\u001b[2K\r::error title=x::forged\n::add-mask::y\n##[set-output name=a;]b'
    );
    const line = out.find(l => l.includes('could not be evaluated'))!;
    expect(line).toBeDefined();
    expect(line).not.toMatch(/[\n\r]/);
    expectNoCommand(line);
  });
});

describe('one log line in every helper (SEC-2)', () => {
  const inputs = [
    '##[error]job',
    'evil/##vso[task.setvariable]x@main',
    '@actions/##[error]spoofed',
    '  ::error::x',
    '　::error::x',
    '​::add-mask::x',
  ];

  it.each(inputs)('logLine, plain and oneLine break %j', input => {
    for (const out of [logLine(input), plain(input), oneLine(input)])
      expectNoCommand(out);
  });

  it('leaves ordinary text as it is', () => {
    expect(logLine('keyv@5.5.1 # pinned: ok')).toBe('keyv@5.5.1 # pinned: ok');
    expect(plain('a  b')).toBe('a b');
  });
});

describe('a missing part of a finding key (TDA-1)', () => {
  it('reads null and undefined as empty parts', () => {
    expect(findingKey(['a', null, undefined])).toBe(findingKey(['a', '', '']));
    expect(findingKey(['a', null])).not.toContain('null');
  });
});

describe('the files a copy of the check needs (TDA-5)', () => {
  it('are the modules ceviora-check.mjs imports: the shared closure the copy tests ship', () => {
    // The copy tests (cli-check.test.ts, cli-check-python.test.ts) ship checkLibFiles(): a property here, not a list,
    // so a new module of the entry needs no change to this test (CRO-2 / TDA-1 of tracked-1215, User decision).
    const files = checkLibFiles();
    expect(files).toEqual(
      expect.arrayContaining(['findings.mjs', 'lockfile.mjs'])
    );
    expect(new Set(files).size).toBe(files.length);
    for (const file of files) {
      expect(file).toMatch(/^[a-z0-9-]+\.mjs$/);
      expect(existsSync(join(ROOT, 'cli', 'lib', file))).toBe(true);
    }
  });
});

describe('an answer that is not a verdict (TDA-6)', () => {
  const env = {
    CEVIORA_URL: 'https://ceviora.example',
    CEVIORA_TOKEN: FAKE_TOKEN,
    GITHUB_REF_NAME: 'main',
  };
  const run = async (body: string, onError: 'fail' | 'warn') => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-cli-answer-'));
    writeFileSync(
      join(dir, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      keyv:\n        specifier: ^5.5.0\n        version: 5.5.1\n\npackages:\n\n  keyv@5.5.1:\n    resolution: {integrity: sha512-x}\n`
    );
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(body, { status: 200 }));
    const code = await main(
      ['--lockfile', join(dir, 'pnpm-lock.yaml'), '--on-error', onError],
      env,
      fetchImpl
    );
    return { code, said: stderr.mock.calls.join('') };
  };

  it('fails an answer that is not JSON, and passes it with --on-error warn', async () => {
    const failed = await run('<html>oops</html>', 'fail');
    expect(failed.code).toBe(2);
    expect(failed.said).toMatch(/not JSON/);
    expect((await run('<html>oops</html>', 'warn')).code).toBe(0);
  });

  it('fails JSON without a verdict', async () => {
    const failed = await run('{}', 'fail');
    expect(failed.code).toBe(2);
    expect(failed.said).toMatch(/without a verdict/);
  });
});

describe('the length limit of oneLine (TDA-8)', () => {
  it('cuts after breaking the commands, so the line keeps its limit', () => {
    const out = oneLine('##['.repeat(60), 120);
    expect(out.length).toBeLessThanOrEqual(120);
    expectNoCommand(out);
    expect(oneLine('  ::error::x', 120)).toBe(': :error::x');
  });
});
