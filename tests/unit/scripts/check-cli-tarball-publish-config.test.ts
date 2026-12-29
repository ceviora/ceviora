/**
 * scripts/check-cli-tarball.mjs: publishConfig may only carry access and provenance. A registry there would send the
 * publish somewhere else.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BINS,
  checkManifest,
  checkPublishConfig,
  checkTarball,
} from '../../../scripts/check-cli-tarball.mjs';

describe('check-cli-tarball.mjs (publishConfig)', () => {
  let base: string;
  let pkg: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'cli-publish-config-'));
    pkg = join(base, 'package');
    mkdirSync(join(pkg, 'bin'), { recursive: true });
    mkdirSync(join(pkg, 'dist'));
    writeFileSync(join(pkg, 'README.md'), '# x\n');
    writeFileSync(join(pkg, 'LICENSE'), 'MIT\n');
    writeFileSync(join(pkg, 'dist', 'LICENSE.yaml'), 'ISC\n');
    for (const n of BINS)
      writeFileSync(
        join(pkg, 'bin', `${n}.mjs`),
        n === 'ceviora-check' || n === 'ceviora-issues'
          ? 'process.exitCode = 2;\n'
          : "console.log('usage');\n"
      );
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const manifest = (publishConfig?: unknown) =>
    writeFileSync(
      join(pkg, 'package.json'),
      JSON.stringify({
        name: 'x',
        bin: Object.fromEntries(BINS.map(n => [n, `bin/${n}.mjs`])),
        files: ['bin'],
        ...(publishConfig === undefined ? {} : { publishConfig }),
      })
    );
  const pack = () => {
    const tgz = join(base, 'cli.tgz');
    execFileSync('tar', ['-czf', tgz, '-C', base, 'package']);
    return tgz;
  };

  it('passes access and provenance, and no publishConfig at all', () => {
    manifest({ access: 'public', provenance: true });
    expect(checkTarball(pack())).toEqual([]);
    manifest();
    expect(checkTarball(pack())).toEqual([]);
  });

  it.each(['registry', '@ceviora:registry', 'tag'])(
    'a tarball whose publishConfig has %s is a problem',
    key => {
      manifest({ access: 'public', [key]: 'http://127.0.0.1:9/' });
      const problems = checkTarball(pack());
      expect(problems).toEqual([
        `publishConfig.${key} is not allowed (only access and provenance)`,
      ]);
    }
  );

  it('checkPublishConfig: a value that is not an object is a problem', () => {
    expect(checkPublishConfig(undefined)).toEqual([]);
    expect(checkPublishConfig('http://x')).toEqual([
      'publishConfig is not an object',
    ]);
    expect(checkPublishConfig(null)).toEqual([
      'publishConfig is not an object',
    ]);
    manifest({ registry: 'x' });
    expect(checkManifest(pkg).problems).toHaveLength(1);
  });
});
