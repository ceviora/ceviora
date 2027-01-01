// @vitest-environment node
/** The options are written in four places: the parser, `--help`, cli/README.md and its Japanese version. None lacks one. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main as check } from '../../../cli/ceviora-check.mjs';
import { main as issues } from '../../../cli/lib/github-issues.mjs';

const read = (path: string) =>
  readFileSync(join(__dirname, '../../../', path), 'utf8');

async function usage(main: typeof check) {
  const written: string[] = [];
  const out = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(s => written.push(String(s)) > 0);
  try {
    expect(await main(['--help'], {})).toBe(0);
  } finally {
    out.mockRestore();
  }
  return written.join('');
}

describe.each([
  ['ceviora-check', check, 'cli/ceviora-check.mjs', 12],
  ['ceviora-issues', issues as typeof check, 'cli/lib/github-issues.mjs', 4],
] as const)('%s', (name, main, source, count) => {
  const parsed = [...read(source).matchAll(/arg === '(--[a-z-]+)'/g)]
    .map(m => m[1]!)
    .sort();

  it('--help lists what the parser takes, no more and no less', async () => {
    const text = await usage(main);
    const listed = [...text.matchAll(/^ {2}(--[a-z-]+)/gm)].map(m => m[1]!);
    expect(parsed).toHaveLength(count);
    expect(listed.sort()).toEqual(parsed);
  });

  it.each(['cli/README.md', 'cli/docs/guide.ja.md'])(
    'its section of %s has them all',
    doc => {
      const [, ...sections] = read(doc).split(/^#{2,3} /m);
      const own = sections.filter(s => s.startsWith(`\`${name}`));
      expect(own).toHaveLength(1);
      expect(
        parsed.filter(o => !new RegExp(`${o}(?![a-z-])`).test(own[0]!))
      ).toEqual([]);
    }
  );
});

it('--help says that an unknown severity fails too, and that a failed sync ends with 0', async () => {
  expect(await usage(check)).toMatch(/--fail-on .*unknown/);
  expect(await usage(issues as typeof check)).toMatch(/0 .*sync failed/);
});

it.each([
  ['--help', 'sync'],
  ['--help', '--input', 'x'],
])('ceviora-issues %j is wrong usage', async (...args) => {
  const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    expect(await issues(args, {})).toBe(2);
  } finally {
    err.mockRestore();
  }
});

describe('the version in the guides', () => {
  // scripts/cli-released.json: each published version and the hash of its tarball, the newest last (docs/runbooks/cli-publish.md)
  const released = Object.entries(
    JSON.parse(read('scripts/cli-released.json')) as Record<string, string>
  );
  const [version, integrity] = released.at(-1)!;
  const guides = ['cli/README.md', 'cli/docs/guide.ja.md'];
  const all = (docs: string[], pattern: RegExp) =>
    docs.flatMap(doc => [...read(doc).matchAll(pattern)].map(m => m[1]!));

  // The README is a part of the package, and the integrity of a package is only known after it was published: where an
  // integrity is written next to it, the last published version is named, and elsewhere the one of the package.
  const own = JSON.parse(read('cli/package.json')).version as string;

  it('is the last published one, with its integrity, or their own', () => {
    expect(integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    const hashes = all(guides, /^\s*CEVIORA_CLI_INTEGRITY: '([^']*)'/gm);
    expect(hashes).toEqual(Array(4).fill(integrity));
    const pinned = all(guides, /^\s*CEVIORA_CLI_VERSION: '([\d.]+)/gm);
    expect(pinned).toEqual(Array(4).fill(version));
    expect(all(guides, /^\s*V=([\d.]+)/gm)).toEqual(Array(2).fill(own));
    for (const [docs, expected] of [
      [['README.md', 'README.ja.md'], version],
      [guides, own],
    ] as const)
      for (const doc of docs) {
        const named = all([doc], /@ceviora\/cli@(\d[\w.-]*)/g);
        expect(named.length, doc).toBeGreaterThan(0);
        expect(new Set(named), doc).toEqual(new Set([expected]));
      }
  });

  it('is the one of cli/package.json once that is published', () => {
    const current = JSON.parse(read('cli/package.json')).version as string;
    if (released.some(([v]) => v === current)) expect(version).toBe(current);
  });
});
