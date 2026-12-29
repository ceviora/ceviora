import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { LockfileError, parseUvLock } from '../../../cli/lib/lockfile.mjs';
import {
  PYTHONHOSTED,
  dep,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const FILES = `${PYTHONHOSTED}/packages/aa/bb`;
const parse = (text: string) =>
  parseUvLock(text, new Map()) as {
    components: { name: string; version: string }[];
    skipped: Record<string, number>;
  };

/** One registry package `name` at `version` whose sdist and wheels are the given URLs */
const lock = (
  name: string,
  version: string,
  sdistUrl: string | null,
  wheelUrls: string[] = []
) =>
  uvLock([
    reg(name, version, undefined, { sdistUrl, wheelUrls }),
    root({ dependencies: [dep(name)] }),
  ]);

const wrongVersion = (text: string) => {
  expect(() => parse(text)).toThrow(LockfileError);
  expect(() => parse(text)).toThrow(
    'a package file is a file of another version'
  );
};

describe('uv.lock: the file name must be the version the lock names', () => {
  it('refuses a wheel of another version (the lock says 1.0.0, the wheel is 1.0.1)', () => {
    wrongVersion(
      lock('foo', '1.0.0', null, [`${FILES}/foo-1.0.1-py3-none-any.whl`])
    );
  });

  it('refuses an sdist of another version', () => {
    wrongVersion(lock('foo', '1.0.0', `${FILES}/foo-1.0.1.tar.gz`));
  });

  it('refuses one bad wheel among good ones', () => {
    wrongVersion(
      lock('foo', '2.0', null, [
        `${FILES}/foo-2.0-py3-none-any.whl`,
        `${FILES}/foo-2.1-cp312-cp312-manylinux_2_17_x86_64.whl`,
      ])
    );
  });

  it('refuses a longer or shorter release (1.0.1 is not 1.0, 1 is not 1.1)', () => {
    wrongVersion(lock('foo', '1.0', `${FILES}/foo-1.0.1.tar.gz`));
    wrongVersion(lock('foo', '1.1', `${FILES}/foo-1.tar.gz`));
  });

  it.each([
    ['2024.1.5', 'foo-2024.01.05.tar.gz'], // leading zeros, as an old sdist writes them
    ['1.0', 'foo-1.0.0.tar.gz'], // trailing zero parts
    ['1', 'foo-1.0-py3-none-any.whl'],
    ['1.0.post1', 'foo-1.0.post1.tar.gz'],
    ['2.0rc1', 'foo-2.0rc1-py3-none-any.whl'],
    ['1.0+cpu', 'foo-1.0+cpu-cp312-cp312-linux_x86_64.whl'],
    ['1!2.0', 'foo-1!2.0.tar.gz'],
    ['1.0', 'foo-1.0.zip'],
    ['3.1', 'Foo_Bar-3.1-py3-none-any.whl'],
  ])('accepts the lock version %s with the file %s', (version, file) => {
    const name = file.startsWith('Foo_Bar') ? 'foo-bar' : 'foo';
    const { components } = parse(
      lock(
        name,
        version,
        file.endsWith('.whl') ? null : `${FILES}/${file}`,
        file.endsWith('.whl') ? [`${FILES}/${file}`] : []
      )
    );
    expect(components).toEqual([expect.objectContaining({ name, version })]);
  });

  it('does not name the package or the versions in the message', () => {
    let message = '';
    try {
      parse(lock('secretpkg', '7.7.7', `${FILES}/secretpkg-7.7.8.tar.gz`));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('another version');
    expect(message).not.toMatch(/secretpkg|7\.7\.7|7\.7\.8/);
  });

  it('reads a long version in the file name in a short time', () => {
    const long = `1${'.0'.repeat(100_000)}x`;
    const started = process.threadCpuUsage();
    wrongVersion(lock('foo', '2', `${FILES}/foo-${long}.tar.gz`));
    expect(cpuMsSince(started)).toBeLessThan(1000);
  });
});

describe('uv.lock: the whole public version is compared, not only the release numbers', () => {
  it.each([
    ['1.0', 'foo-1.0.post1.tar.gz'],
    ['1.0', 'foo-1!1.0.tar.gz'],
    ['1.0', 'foo-1.0.dev5.tar.gz'],
    ['1.0', 'foo-1.0-2.tar.gz'], // the old spelling of 1.0.post2
    ['1.0', 'foo-1.0rc1-py3-none-any.whl'],
    ['1!1.0.1', 'foo-1.0.1-py3-none-any.whl'], // a suffix written into the lock only
    ['1.0.1.post1', 'foo-1.0.1-py3-none-any.whl'],
    ['1.0.1.dev0', 'foo-1.0.1-py3-none-any.whl'],
    ['1.0.1rc1', 'foo-1.0.1-py3-none-any.whl'],
    ['2', 'foo-2-1.0.tar.gz'], // an sdist of the project foo-2
    ['1.0', 'foo-1.0-2.0.tar.gz'], // an sdist of the project foo-1-0
    ['1.0', 'foo-1.0.exe'],
    ['1.0', 'foo-1.0.whl'], // a wheel name without tags
    ['1.0rc1', 'foo-1.0rc2.tar.gz'], // only a number differs
    ['1.0.post1', 'foo-1.0.post2.tar.gz'],
    ['1.0.dev1', 'foo-1.0.dev2.tar.gz'],
    ['1!1.0', 'foo-2!1.0.tar.gz'],
    ['1.0.post1', 'foo-1.0-1.tar.gz'], // a `-` in an sdist version is not read
    ['2.post1', 'foo-2-1.tar.gz'],
    ['1.0-2.0', 'foo-1.0-2.0.tar.gz'], // the same text, but not a version
    ['1.0.0abc', 'foo-1.0.0abc.tar.gz'],
    ['1.0garbage', 'foo-1.0garbage-py3-none-any.whl'],
  ])('refuses the lock version %s with the file %s', (version, file) => {
    const wheel = file.includes('-py3-') || file.endsWith('.whl');
    wrongVersion(
      lock(
        'foo',
        version,
        wheel ? null : `${FILES}/${file}`,
        wheel ? [`${FILES}/${file}`] : []
      )
    );
  });

  it.each([
    ['1.0rc1', 'foo-1.0RC1.tar.gz'],
    ['1.0c1', 'foo-1.0rc1.tar.gz'],
    ['1.0rc01', 'foo-1.0rc1.tar.gz'],
    ['1.0.dev0', 'foo-1.0.dev.tar.gz'],
    ['v1.0', 'foo-1.0.tar.gz'],
    ['1.0+cpu', 'foo-1.0.tar.gz'], // the local part is not compared
    ['1.0', 'foo-1.0.tar.bz2'],
    ['1.0', 'foo-1.0.tar.zst'],
    ['1.0', 'foo-1.0.tbz'],
    ['1.0', 'foo-1.0.tar.lzma'],
  ])('accepts the lock version %s with the file %s', (version, file) => {
    const { components } = parse(lock('foo', version, `${FILES}/${file}`));
    expect(components).toEqual([
      expect.objectContaining({ name: 'foo', version }),
    ]);
  });

  it('refuses a lock version that is not a PEP 440 version', () => {
    wrongVersion(lock('foo', 'garbage', `${FILES}/foo-1.0.tar.gz`));
  });

  it('counts a package without a version as invalid, as before, and does not refuse the lockfile', () => {
    const text = lock('foo', '7.7.1', `${FILES}/foo-7.7.1.tar.gz`).replace(
      'version = "7.7.1"\n',
      ''
    );
    expect(text).not.toContain('7.7.1"');
    const result = parse(text);
    expect(result.components).toEqual([]);
    expect(result.skipped.invalid).toBe(1);
  });

  it('uses the same PEP 440 expression as the server', () => {
    const server = readFileSync(
      'app/lib/supply-chain/ecosystems/pep440.ts',
      'utf8'
    );
    const cli = readFileSync('cli/lib/lockfile.mjs', 'utf8');
    const literal = (text: string, name: string) =>
      new RegExp(`const ${name} =\\s*(/\\^.*\\$/i);`).exec(text)?.[1];
    const expression = literal(server, 'VERSION_RE');
    expect(expression).toBeDefined();
    expect(literal(cli, 'PEP440_VERSION')).toBe(expression);
  });
});

describe('uv.lock: a file name with a character a distribution name does not have', () => {
  it.each([
    'foo-1.0.tar.gz%2F..%2Fevil-9.9.tar.gz',
    'foo-1.0-x%2F..%2Fevil-9.9-py3-none-any.whl',
    'foo-1.0-x%5C..%5Cevil-9.9-py3-none-any.whl',
    'foo-1.0-py3-none-any%0A.whl',
  ])('refuses the file %s', file => {
    const wheel = file.endsWith('.whl');
    const text = lock(
      'foo',
      '1.0',
      wheel ? null : `${FILES}/${file}`,
      wheel ? [`${FILES}/${file}`] : []
    );
    expect(() => parse(text)).toThrow('a package file URL cannot be read');
  });
});
