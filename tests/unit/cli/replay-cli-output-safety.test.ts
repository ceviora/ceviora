// @vitest-environment node
/**
 * The two layers that keep ceviora-replay's own messages to one line and free of a runner's command, driven through
 * `main` (SEC-4 of the tracked-1215 audit): the values put in an error message go through `logLine`, and the default
 * writers run every line through `safeLines`. A value here is an argument or a path the user (or a CI job) passed.
 */
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../../cli/lib/replay-cli.mjs';
import { collection } from './replay-fixtures';

const FORGED = '--x\n::error::forged\n  ::add-mask::y\n#\u200b#[group]z';

/** One line, no runner command (`::` at the start after spaces, `##[` / `##vso[` anywhere), no escape. */
const expectOneSafeLine = (text: string) => {
  expect(text.endsWith('\n')).toBe(true);
  expect(text.slice(0, -1)).not.toContain('\n');
  expect(text).not.toMatch(/^\s*::/m);
  expect(text).not.toMatch(/##(?:vso)?\[/i);
  expect(text).not.toContain('\u001b');
};

/** The scratch directories this file makes, removed after the file (CRO-8 / TDA-9 of #490, User decision). */
const scratch: string[] = [];

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ceviora-replay messages (SEC-4)', () => {
  it('an argument with new lines and commands stays one line in the error (logLine)', async () => {
    let err = '';
    const code = await main(
      ['card', FORGED],
      {},
      {
        stdout: () => {},
        stderr: (s: string) => (err += s),
      }
    );
    expect(code).toBe(2);
    expect(err).toMatch(/^ceviora-replay: unknown option --x/);
    expectOneSafeLine(err);
  });

  it('a path with new lines and commands stays one line in the error (logLine)', async () => {
    let err = '';
    const code = await main(
      [
        'card',
        '--incident',
        '/nonexistent/a\n::error::f\n##[group]g.json',
        '--collection',
        'c',
      ],
      {},
      { stdout: () => {}, stderr: (s: string) => (err += s) }
    );
    expect(code).toBe(2);
    expect(err).toMatch(/^ceviora-replay: /);
    expectOneSafeLine(err);
  });

  it('what the default writer puts on stderr is one safe line (logLine, with safeLines as the outer net)', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    vi.spyOn(process.stdout, 'write').mockImplementation(
      (() => true) as typeof process.stdout.write
    );
    await main(['card', FORGED], {});
    expect(written.length).toBeGreaterThan(0);
    for (const chunk of written) expectOneSafeLine(chunk);
  });
});

describe('the default stdout writer (SEC-4, safeLines)', () => {
  it('breaks a command in a value no logLine saw: the --out base in the summary line', async () => {
    // The summary names the --out base as given: only the writer's safeLines stands between it and the log
    const dir = mkdtempSync(join(tmpdir(), 'replay-out-safety-'));
    scratch.push(dir);
    writeFileSync(join(dir, 'c.json'), JSON.stringify(collection([], {})));
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(
      (() => true) as typeof process.stderr.write
    );
    await main(
      [
        'card',
        '--incident',
        'tj-actions-changed-files-2025-03',
        '--collection',
        join(dir, 'c.json'),
        '--out',
        'o\n::add-mask::z\n  ::error::e\n##[group]g\n##vso[task.setvariable]v',
      ],
      {},
      { writeFile: () => {} }
    );
    const text = written.join('');
    expect(text).toContain('wrote o');
    expect(text).not.toMatch(/^\s*::/m);
    expect(text).not.toMatch(/##(?:vso)?\[/i);
  });
});

describe('the character tests of the replay follow-ups (TDA-6)', () => {
  it('write every character as an escape: no character outside ASCII in any replay test, this one included', () => {
    const files = readdirSync(__dirname).filter(name =>
      /^replay.*\.test\.ts$/.test(name)
    );
    expect(files).toEqual(
      expect.arrayContaining([
        'replay-chars-and-import-forms.test.ts',
        'replay-cli-output-safety.test.ts',
      ])
    );
    for (const name of files)
      expect(readFileSync(join(__dirname, name), 'utf8'), name).not.toMatch(
        /[^\u0000-\u007f]/u
      );
  });
});
