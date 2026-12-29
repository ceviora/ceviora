import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Redux was removed (the store was encrypted, persisted and read by nothing). This keeps it from coming back.
const root = join(__dirname, '..', '..', '..');

const trackedFiles = (): string[] =>
  execFileSync(
    'git',
    ['ls-files', '-z', '--', '*.ts', '*.tsx', '*.mjs', '*.cjs', '*.js'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }
  )
    .split('\0')
    .filter(f => f && existsSync(join(root, f)) && !f.startsWith('tests/'));

const REDUX_PACKAGES = [
  '@reduxjs/toolkit',
  'react-redux',
  'redux-persist',
  'redux',
  'crypto-js',
];

describe('Redux is not used', () => {
  it('has no source under store/', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'store'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(
      files.split('\0').filter(f => f && existsSync(join(root, f)))
    ).toEqual([]);
  });

  // The root components/ held only the Redux provider. It is not linted (package.json `lint`) and the docs place UI
  // components under app/components/, so a file added there would go unchecked: nothing may be tracked there.
  it('has no source under the root components/', () => {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'components'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(
      files.split('\0').filter(f => f && existsSync(join(root, f)))
    ).toEqual([]);
  });

  it('imports nothing from store/ or the redux packages', () => {
    const importRe = /(?:from|import|require\()\s*\(?\s*['"]([^'"]+)['"]/g;
    const offenders: string[] = [];
    for (const file of trackedFiles()) {
      const text = readFileSync(join(root, file), 'utf8');
      for (const m of text.matchAll(importRe)) {
        const spec = m[1];
        const isStore = /^(@\/|(\.\.?\/)+)store(\/|$)/.test(spec);
        const isPkg = REDUX_PACKAGES.some(
          p => spec === p || spec.startsWith(`${p}/`)
        );
        if (isStore || isPkg) offenders.push(`${file}: ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('declares no redux dependency and no REDUX_ENCRYPTION_KEY', () => {
    const pkg = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8')
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declared = Object.keys({
      ...pkg.dependencies,
      ...pkg.devDependencies,
    });
    expect(
      declared.filter(
        d => REDUX_PACKAGES.includes(d) || d === '@types/crypto-js'
      )
    ).toEqual([]);
    expect(readFileSync(join(root, '.env.example'), 'utf8')).not.toContain(
      'REDUX_ENCRYPTION_KEY'
    );
  });
});
