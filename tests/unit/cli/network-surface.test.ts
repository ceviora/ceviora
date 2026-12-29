// @vitest-environment node
// The CLI README says what is sent where ("What is sent, and what is not"): no telemetry, no built-in address, network
// only in ceviora-check (CEVIORA_URL) and the GitHub API clients, and no program other than git (ceviora-credentials).
// These tests pin the source to that paragraph: a new network call or child process fails here until the README and
// these lists are updated together.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const cliDir = join(root, 'cli');

/** The CLI's own source files (not its build output or dependencies) */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(mjs|cjs|js)$/.test(name) ? [full] : [];
  });
}

const files = sources(cliDir).map(full => ({
  path: relative(cliDir, full),
  text: readFileSync(full, 'utf8'),
}));

const using = (pattern: RegExp) =>
  files
    .filter(f => pattern.test(f.text))
    .map(f => f.path)
    .sort();

describe('the CLI network and process surface matches its README', () => {
  it('reads some source files', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it('only ceviora-check and the GitHub API clients default to the global fetch', () => {
    expect(using(/globalThis\.fetch/)).toEqual([
      'ceviora-check.mjs',
      'lib/github-issues.mjs',
      'lib/replay-collect.mjs',
    ]);
  });

  it('no file opens a socket or an HTTP client of its own', () => {
    expect(
      using(
        /from\s+['"](node:)?(http|https|http2|net|tls|dgram|dns)['"]|require\(\s*['"](node:)?(http|https|http2|net|tls|dgram|dns)['"]|\bWebSocket\b|\bXMLHttpRequest\b|['"]undici['"]/
      )
    ).toEqual([]);
  });

  it('only the secret scan starts another program (git)', () => {
    expect(using(/['"](node:)?child_process['"]/)).toEqual([
      'lib/secret-scan.mjs',
    ]);
    const scan = files.find(f => f.path === 'lib/secret-scan.mjs')!.text;
    const programs = [
      ...scan.matchAll(/\b(?:spawn|execFile)\(\s*(['"][^'"]+['"]|\w+)/g),
    ].map(m => m[1]);
    expect(programs.length).toBeGreaterThan(0);
    for (const program of programs) expect(program).toBe("'git'");
    expect(scan).toContain("GIT_NO_LAZY_FETCH: '1'");
  });

  it('has no built-in address for the Ceviora server', () => {
    const check = files.find(f => f.path === 'ceviora-check.mjs')!.text;
    expect(check).toContain("throw new Error('CEVIORA_URL is not set')");
    expect(check).not.toMatch(/CEVIORA_URL\s*(\|\||\?\?)/);
  });

  it('the README states the same surface', () => {
    const readme = readFileSync(join(cliDir, 'README.md'), 'utf8');
    expect(readme).toContain(
      'This version has no telemetry and no built-in Ceviora server address.'
    );
    expect(readme).toContain(
      'The only other program any command starts is your local `git`'
    );
  });
});
