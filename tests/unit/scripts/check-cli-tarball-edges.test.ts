/**
 * Edge cases of scripts/check-cli-tarball.mjs and scripts/check-cli-build-deps.mjs: a path that climbs out of package/,
 * a "files" entry that is the package itself, shapes outside the allowed list, and version strings that are not a plain
 * x.y.z.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkFilesEntries,
  checkManifest,
  checkShapes,
  listEntries,
} from '../../../scripts/check-cli-tarball.mjs';
import { npmVersionOk } from '../../../scripts/check-cli-build-deps.mjs';

const BUILD_DEPS = join(
  __dirname,
  '..',
  '..',
  '..',
  'scripts',
  'check-cli-build-deps.mjs'
);

/** One ustar entry (a regular file): a 512-byte header and the content padded to 512 bytes. */
function tarEntry(name: string, content: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(content.length.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148); // the checksum is counted with spaces here
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
  body.write(content);
  return Buffer.concat([header, body]);
}

describe('check-cli-tarball.mjs (edges)', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cli-edges-'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('listEntries: a tarball with package/../x is an unexpected path (the tarball is written here, without relying on GNU tar)', () => {
    const tgz = join(base, 'cli.tgz');
    writeFileSync(
      tgz,
      gzipSync(
        Buffer.concat([
          tarEntry('package/a.txt', 'a'),
          tarEntry('package/../x', 'x'),
          Buffer.alloc(1024),
        ])
      )
    );
    const r = listEntries(tgz);
    expect(r.problems).toEqual([
      'unexpected path in the tarball: package/../x',
    ]);
  });

  it('files: ["."] is not a path inside the package', () => {
    mkdirSync(join(base, 'package'));
    writeFileSync(
      join(base, 'package', 'package.json'),
      JSON.stringify({ files: ['.'] })
    );
    expect(checkManifest(join(base, 'package')).problems).toContain(
      'files entry . is not a path inside the package'
    );
    expect(checkFilesEntries(join(base, 'package'), ['.'])).toEqual([
      'files entry . is not a path inside the package',
    ]);
  });

  it('checkShapes: a nested file, a .js file, another dist file and an upper-case name are all unexpected', () => {
    const files = ['lib/sub/a.mjs', 'lib/a.js', 'dist/other.mjs', 'bin/A.mjs'];
    expect(checkShapes(files)).toEqual(files.map(f => `unexpected file: ${f}`));
  });
});

describe('check-cli-build-deps.mjs (edges)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cli-edges-deps-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, v: unknown) => {
    const p = join(dir, name);
    writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v));
    return p;
  };

  it('an empty "packages" in package-lock.json fails (RC 1)', () => {
    const r = spawnSync(
      'node',
      [
        BUILD_DEPS,
        write('package.json', {
          devDependencies: { esbuild: '0.28.2' },
          dependencies: { yaml: '2.9.1' },
        }),
        write('pnpm-lock.yaml', 'packages:\n'),
        write('package-lock.json', { packages: {} }),
      ],
      { encoding: 'utf8' }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/lists no package/);
  });

  it('npm 11.5.1-pre.0 fails (RC 1); a plain 11.5.1 passes', () => {
    const run = (v: string) =>
      spawnSync('node', [BUILD_DEPS, '--check-npm', v], { encoding: 'utf8' });
    expect(run('11.5.1-pre.0').status).toBe(1);
    expect(run('11.5.1').status).toBe(0);
    expect(npmVersionOk('11.5.1-pre.0')).toBe(false);
    expect(npmVersionOk('11.5.1\n')).toBe(true);
  });
});
