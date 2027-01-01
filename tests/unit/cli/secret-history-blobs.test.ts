// @vitest-environment node
/** The binary files of the history: where they stand, what is left out, and what makes the scan incomplete. */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isIncomplete,
  newStats,
  runCli,
  scanHistory,
} from '../../../cli/lib/secret-scan.mjs';

const key = () =>
  generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
    type: 'pkcs8',
    format: 'der',
  });
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ceviora-blobs-'));
  git('init', '-q');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd: dir, stdio: 'pipe' }
  );
/** Commits the files, and then their deletion: they are in the history only. */
function commit(files: [string | Buffer, Buffer][]) {
  for (const [name, data] of files) {
    if (typeof name === 'string')
      mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(
      typeof name === 'string'
        ? join(dir, name)
        : Buffer.concat([Buffer.from(`${dir}/`), name]),
      data
    );
  }
  git('add', '-A');
  git('commit', '-qm', 'a');
  git('rm', '-rq', '.');
  git('commit', '-qm', 'b');
}
async function history(limits?: { blobs: number; bytes: number }) {
  const stats = newStats();
  const paths: string[] = [];
  await scanHistory(
    dir,
    { stats, ...(limits ? { limits } : {}) },
    (found: { path: string }[]) => paths.push(...found.map(f => f.path))
  );
  return { stats, paths: paths.sort() };
}
const scan = async () => {
  let text = '';
  const write = (chunk: string) => {
    text += chunk;
  };
  const code = await runCli(['--history'], {
    cwd: dir,
    stdout: write,
    stderr: write,
  });
  return { code, text };
};

describe('where a key stands', () => {
  it('the same file in many directories is reported in each', async () => {
    const data = key();
    commit(Array.from({ length: 25 }, (_, i) => [`d${i}/a.der`, data]));
    expect((await history()).paths).toHaveLength(25);
  });
  it('names with spaces, a tab, quotes and other scripts', async () => {
    const names = ['a dir/t\tab.p', 'b "q" .p', 'c 鍵 の 控え.p', 'd鍵.p'];
    commit(names.map(name => [name, key()]));
    expect((await history()).paths).toEqual(names);
  });
  it('names that are not UTF-8 are not taken for one another', async () => {
    commit([
      [Buffer.from([0xff, 0x2e, 0x70]), key()],
      [Buffer.from([0xfe, 0x2e, 0x70]), key()],
    ]);
    expect((await history()).paths).toEqual(['%FE.p', '%FF.p']);
  });
});

describe('names that look the same when they are shown', () => {
  const name = (...bytes: (string | number)[]) =>
    Buffer.concat(
      bytes.map(b =>
        typeof b === 'string' ? Buffer.from(b) : Buffer.from([b])
      )
    );
  it('a backslash, and bytes that are not UTF-8 behind one', async () => {
    mkdirSync(join(dir, 'd'));
    commit([
      [name('a\\', 0xfe, '1'), key()],
      [name('a\\', 0xff, '1'), key()],
      ['d/x.p', key()],
      ['d\\x.p', key()],
    ]);
    expect((await history()).paths).toHaveLength(4);
  });
  it('a name with a backslash is opened as it is, and nothing outside is', async () => {
    const pem = generateKeyPairSync('ed25519').privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    const root = join(dir, 'root');
    mkdirSync(join(root, 'x\\y'), { recursive: true });
    writeFileSync(join(dir, 'outside.txt'), pem);
    writeFileSync(join(root, '..\\outside.txt'), 'nothing\n');
    writeFileSync(join(root, 'a\\b.txt'), pem);
    writeFileSync(join(root, 'x\\y', 'k.txt'), pem);
    const run = async () => {
      let text = '';
      await runCli(['--show-details'], {
        cwd: root,
        stdout: (chunk: string) => (text += chunk),
        stderr: () => {},
      });
      return [...text.matchAll(/private-key +(\S+)/g)].map(m => m[1]).sort();
    };
    git('add', '-A');
    const expected = ['a/b.txt:1', 'x/y/k.txt:1'];
    expect(await run()).toEqual(expected);
    rmSync(join(dir, '.git'), { recursive: true });
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(dir));
    expect(await run()).toEqual(expected);
  });
  it('are read in the working tree, tracked or not', async () => {
    const pem = generateKeyPairSync('ed25519').privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    const file = name('memo-', 0x83, 0x81, '.txt');
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), file]), pem);
    mkdirSync(Buffer.concat([Buffer.from(`${dir}/`), name(0x83, 'd')]));
    writeFileSync(
      Buffer.concat([Buffer.from(`${dir}/`), name(0x83, 'd/k.txt')]),
      pem
    );
    git('add', '-A');
    const run = async () => {
      let text = '';
      const code = await runCli(['--show-details'], {
        cwd: dir,
        stdout: (chunk: string) => (text += chunk),
        stderr: () => {},
      });
      return { code, text };
    };
    const tracked = await run();
    rmSync(join(dir, '.git'), { recursive: true });
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(dir));
    for (const { code, text } of [tracked, await run()]) {
      expect(code).toBe(1);
      expect(text).toContain('memo-%83%81.txt');
      expect(text).toContain('%83d/k.txt');
    }
  });
});

describe('what is not read', () => {
  it('more files, or more bytes, than the limits: incomplete', async () => {
    commit([1, 2, 3].map(i => [`${i}.der`, key()]));
    const all = await history({ blobs: 3, bytes: 10_000 });
    expect(all.paths).toHaveLength(3);
    expect(isIncomplete(all.stats)).toBe(false);
    for (const limits of [
      { blobs: 2, bytes: 10_000 },
      { blobs: 3, bytes: key().length * 2 + 10 },
    ]) {
      const { stats, paths } = await history(limits);
      expect(paths).toHaveLength(2);
      expect(stats.unreadBlobs).toBe(1);
      expect(isIncomplete(stats)).toBe(true);
    }
  });
  it('a file over the size limit is counted, and the scan is complete', async () => {
    commit([['big.p', Buffer.concat([Buffer.alloc(8), randomBytes(1 << 20)])]]);
    const { stats } = await history();
    expect(stats.skippedLargeHistory).toBe(1);
    expect(isIncomplete(stats)).toBe(false);
    const { code, text } = await scan();
    expect(code).toBe(0);
    expect(text).toMatch(/skipped 1 binary, 1 over 1024 KiB/);
  });
  it.each([
    ['ends early', 'exit 0'],
    ['fails', '"$REAL" "$@"; exit 3'],
    [
      'does not know the object',
      'while read -r id; do echo "$id missing"; done',
    ],
  ])('git cat-file %s: exit code 2', async (_name, body) => {
    commit([['a.der', key()]]);
    expect((await scan()).code).toBe(1);
    const real = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nREAL='${real}'\ncase " $* " in *" cat-file "*) ${body} ;; *) exec "$REAL" "$@" ;; esac\n`
    );
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
    expect((await scan()).code).toBe(2);
  });
});

it('UTF-16 with either byte order is read in the working tree', async () => {
  const pem = generateKeyPairSync('ed25519').privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  });
  const little = Buffer.from(`\ufeff${pem}`, 'utf16le');
  writeFileSync(join(dir, 'le.txt'), little);
  writeFileSync(join(dir, 'be.txt'), Buffer.from(little).swap16());
  git('add', '-A');
  let text = '';
  const code = await runCli(['--show-details'], {
    cwd: dir,
    stdout: (chunk: string) => (text += chunk),
    stderr: () => {},
  });
  expect(code).toBe(1);
  expect(text).toMatch(/be\.txt/);
  expect(text).toMatch(/le\.txt/);
});
