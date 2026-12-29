/**
 * scripts/check-cli-tarball.mjs: the check run on the packed @ceviora/cli before it is published.
 * The tarballs here are tiny fixtures built with tar.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALLOWED,
  BINS,
  FORBIDDEN,
  checkBins,
  checkIncidents,
  checkLicenses,
  checkManifest,
  checkShapes,
  checkTarball,
  listEntries,
} from '../../../scripts/check-cli-tarball.mjs';

const SCRIPT = join(
  __dirname,
  '..',
  '..',
  '..',
  'scripts',
  'check-cli-tarball.mjs'
);
const NAMES = [
  'ceviora-check',
  'ceviora-issues',
  'ceviora-workflows',
  'ceviora-credentials',
  'ceviora-vendors',
  'ceviora-replay',
];

describe('check-cli-tarball.mjs', () => {
  let base: string;
  let pkg: string;
  const put = (rel: string, content: string) => {
    mkdirSync(dirname(join(pkg, rel)), { recursive: true });
    writeFileSync(join(pkg, rel), content);
  };
  const stub = (name: string) =>
    NAMES.slice(0, 2).includes(name)
      ? 'process.exitCode = 2;\n' // no --help: an unknown option is a usage error
      : "console.log('usage: ' + process.argv[1]);\n";
  const build = () => {
    mkdirSync(pkg, { recursive: true });
    const tgz = join(base, 'cli.tgz');
    execFileSync('tar', ['-czf', tgz, '-C', base, 'package']);
    return tgz;
  };
  const run = (tgz: string) =>
    spawnSync('node', [SCRIPT, tgz], { encoding: 'utf8' });
  const good = () => {
    put(
      'package.json',
      JSON.stringify({
        name: 'x',
        version: '1.0.0',
        bin: Object.fromEntries(NAMES.map(n => [n, `bin/${n}.mjs`])),
        files: ['bin', 'README.md'],
      })
    );
    put('README.md', '# x\n');
    put('LICENSE', 'MIT\n');
    put('dist/LICENSE.yaml', 'ISC\n');
    for (const n of NAMES) put(`bin/${n}.mjs`, stub(n));
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'check-cli-tarball-'));
    pkg = join(base, 'package');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it('passes a complete package whose bins start', () => {
    good();
    const r = run(build());
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('fails when a bin file is missing from the tarball', () => {
    good();
    rmSync(join(pkg, 'bin', 'ceviora-vendors.mjs'));
    const r = run(build());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(
      /ceviora-vendors: bin\/ceviora-vendors.mjs is missing/
    );
  });

  it('fails when a bin does not start (a module it needs is not there)', () => {
    good();
    put('bin/ceviora-replay.mjs', "import './nope.mjs';\n");
    const r = run(build());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/bin ceviora-replay does not start/);
  });

  it('fails when a bin that prints usage exits non-zero, but lets ceviora-check exit 2', () => {
    good();
    put('bin/ceviora-workflows.mjs', 'process.exitCode = 2;\n');
    const r = run(build());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/bin ceviora-workflows does not start/);
    expect(r.stderr).not.toMatch(/bin ceviora-check/);
  });

  it('fails on a file that is not in the allowed shapes and on a forbidden one', () => {
    good();
    put('notes.txt', 'x\n');
    put('.env', 'A=1\n');
    const r = run(build());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/unexpected file: notes.txt/);
    expect(r.stderr).toMatch(/forbidden file: \.env/);
  });

  it('fails when a name in "files" has no file, and when a bin is not declared', () => {
    good();
    put(
      'package.json',
      JSON.stringify({
        name: 'x',
        bin: { 'ceviora-check': 'bin/ceviora-check.mjs' },
        files: ['bin', 'lib'],
      })
    );
    const r = run(build());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/files entry lib is missing/);
    expect(r.stderr).toMatch(/bin ceviora-issues is not declared/);
  });

  it('fails when an incident definition is partial, and passes a complete one', () => {
    good();
    put('incidents/a-1.json', JSON.stringify({ match: { npm: ['a@1.0.0'] } }));
    expect(run(build()).status).toBe(0);
    rmSync(join(base, 'cli.tgz'));
    put(
      'incidents/b-2.json',
      JSON.stringify({ match: { partial: true, npm: ['b@1.0.0'] } })
    );
    const r = run(build());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/incidents\/b-2.json is a partial definition/);
    expect(r.stderr).not.toMatch(/a-1.json/);
  });

  it('is a usage error (exit 2) without exactly one argument', () => {
    const r = spawnSync('node', [SCRIPT], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
  describe('the checks as functions', () => {
    const entries = (tgz: string) => listEntries(tgz);

    it('listEntries: lists regular files and directories; a missing or broken tarball is a problem', () => {
      good();
      const { entries: list, problems } = entries(build());
      expect(problems).toEqual([]);
      expect(
        list.some(e => e.path === 'bin/ceviora-check.mjs' && e.type === '-')
      ).toBe(true);
      expect(list.some(e => e.path === 'bin' && e.type === 'd')).toBe(true);
      expect(entries(join(base, 'nope.tgz')).problems[0]).toMatch(/not found/);
      writeFileSync(join(base, 'bad.tgz'), 'not a tarball');
      expect(entries(join(base, 'bad.tgz')).problems).toEqual([
        'tar could not read the tarball',
      ]);
    });

    it('listEntries: a path that leaves package/ is a problem', () => {
      good();
      writeFileSync(join(base, 'outside.txt'), 'x');
      const tgz = join(base, 'cli.tgz');
      execFileSync('tar', ['-czf', tgz, '-C', base, 'package', 'outside.txt']);
      expect(entries(tgz).problems).toEqual([
        'unexpected path in the tarball: outside.txt',
      ]);
    });

    it('listEntries: a symbolic link and a hard link are problems', () => {
      good();
      symlinkSync('/etc/passwd', join(pkg, 'link.txt'));
      linkSync(join(pkg, 'README.md'), join(pkg, 'hard.txt'));
      const r = entries(build());
      expect(r.problems.join('\n')).toMatch(
        /symbolic link in the tarball: package\/link\.txt/
      );
      expect(r.problems.join('\n')).toMatch(
        /hard link in the tarball: package\/(hard\.txt|README\.md)/
      );
      expect(checkTarball(join(base, 'cli.tgz'))).toEqual(r.problems);
    });

    it('checkShapes: allowed and forbidden shapes', () => {
      expect(checkShapes(['package.json', 'bin/ceviora-check.mjs'])).toEqual(
        []
      );
      expect(checkShapes(['x.txt', '.env', 'lib/a.test.mjs'])).toEqual([
        'unexpected file: x.txt',
        'forbidden file: .env',
        'forbidden file: lib/a.test.mjs',
      ]);
    });

    it('checkManifest: no package.json, a broken one, a bin or files path that leaves the package, an empty directory', () => {
      mkdirSync(pkg, { recursive: true });
      expect(checkManifest(pkg).problems).toEqual(['package.json is missing']);
      put('package.json', '{ not json');
      expect(checkManifest(pkg).problems).toEqual([
        'package.json is not valid JSON',
      ]);
      good();
      put(
        'package.json',
        JSON.stringify({
          bin: {
            ...Object.fromEntries(BINS.map(n => [n, `bin/${n}.mjs`])),
            'ceviora-vendors': '../x.mjs',
          },
          files: ['bin', '../up', '/etc', 'empty'],
        })
      );
      mkdirSync(join(pkg, 'empty'));
      const r = checkManifest(pkg);
      expect(r.problems).toContain(
        'bin ceviora-vendors: ../x.mjs is not a path inside the package'
      );
      expect(r.problems).toContain(
        'files entry ../up is not a path inside the package'
      );
      expect(r.problems).toContain(
        'files entry /etc is not a path inside the package'
      );
      expect(r.problems).toContain('files entry empty is an empty directory');
      expect(r.bin['ceviora-vendors']).toBeUndefined();
    });

    it('checkLicenses: LICENSE and dist/LICENSE.yaml must be there', () => {
      good();
      expect(checkLicenses(pkg)).toEqual([]);
      rmSync(join(pkg, 'LICENSE'));
      rmSync(join(pkg, 'dist', 'LICENSE.yaml'));
      expect(checkLicenses(pkg)).toHaveLength(2);
      const r = run(build());
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/LICENSE is missing/);
    });

    it('checkIncidents: a broken JSON file and a partial definition nested in match are problems', () => {
      good();
      put('incidents/bad.json', '{ nope');
      put('incidents/ok.json', JSON.stringify({ match: { npm: [] } }));
      put('incidents/part.json', JSON.stringify({ match: { partial: true } }));
      const r = checkIncidents(pkg);
      expect(r).toContainEqual('incidents/bad.json is not valid JSON');
      expect(
        r.some(p => p.startsWith('incidents/part.json is a partial'))
      ).toBe(true);
      expect(r.some(p => p.includes('ok.json'))).toBe(false);
    });

    it('checkBins: a bin that exits 2 with "Cannot find module" fails even where exit 2 is allowed', () => {
      good();
      put(
        'bin/ceviora-check.mjs',
        "console.error('Error: Cannot find module x'); process.exitCode = 2;\n"
      );
      const bin = Object.fromEntries(BINS.map(n => [n, `bin/${n}.mjs`]));
      expect(checkBins(pkg, bin, base)).toEqual([
        'bin ceviora-check fails to load a module',
      ]);
    });
  });

  describe('the allowed shapes against the real package', () => {
    it('everything npm would pack from cli/ is an allowed shape and none is forbidden', () => {
      const out = execFileSync(
        'npm',
        ['pack', '--dry-run', '--json', '--ignore-scripts'],
        {
          cwd: join(__dirname, '..', '..', '..', 'cli'),
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      const files = (JSON.parse(out)[0].files as { path: string }[]).map(
        f => f.path
      );
      expect(files.length).toBeGreaterThan(5);
      for (const f of files) {
        expect(
          ALLOWED.some(re => re.test(f)),
          f
        ).toBe(true);
        expect(
          FORBIDDEN.some(re => re.test(f)),
          f
        ).toBe(false);
      }
    });
  });
});
