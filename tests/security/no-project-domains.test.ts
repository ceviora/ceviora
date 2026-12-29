// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The project does not own a public domain. Sample hosts and sender addresses in the tracked tree must be
 * `example.invalid`, a placeholder such as `<your-host>`, or a variable. A failure names the files only.
 * `.claude/` is skipped: it is project tooling and notes, not part of the published tree.
 */
const ROOT = resolve(__dirname, '..', '..');
const TLDS = ['com', 'io', 'dev', 'net', 'jp', 'ai', 'app'];
// Built from parts so that this file does not contain what it forbids
const PROJECT_DOMAIN = new RegExp(`ceviora\\.(${TLDS.join('|')})\\b`, 'i');

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    maxBuffer: 64 * 1024 * 1024,
  })
    .toString('utf8')
    .split('\0')
    .filter(f => f !== '' && !f.startsWith('.claude/'));
}

describe('project domains in the tracked tree', () => {
  it('the pattern matches what it should (it is not vacuous)', () => {
    expect(PROJECT_DOMAIN.test(`https://x.${'ceviora'}.${'com'}/a`)).toBe(true);
    expect(PROJECT_DOMAIN.test('admin@ceviora.local')).toBe(false);
    expect(PROJECT_DOMAIN.test('noreply@example.invalid')).toBe(false);
  });

  it('appear in no tracked file', () => {
    const files = trackedFiles();
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const file of files) {
      let buffer: Buffer;
      try {
        buffer = readFileSync(join(ROOT, file));
      } catch {
        continue;
      }
      if (buffer.subarray(0, 8000).includes(0)) continue;
      if (PROJECT_DOMAIN.test(buffer.toString('utf8'))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
