/**
 * The two modules the web side shares with the worker (ADR-0026 section 11): their bodies live in app/lib/github/**
 * (the web may import that), and the old paths under app/lib/github-app/** stay as one-statement re-exports for the
 * worker. The web side must stay inside the import boundary, so the bodies may import only the names listed here.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as oldDetail from '@/app/lib/github-app/sync-detail';
import * as newDetail from '@/app/lib/github/lockfile-detail';
import * as oldNames from '@/app/lib/github-app/lockfile-names';
import * as newNames from '@/app/lib/github/known-lockfiles';

const IMPORT = /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/g;
const importsOf = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(IMPORT)].map(m => m[1]).sort();

describe('the shared lockfile modules', () => {
  it('lockfile-detail imports only zod, the names table and the allowed sync-status', () => {
    expect(importsOf('app/lib/github/lockfile-detail.ts')).toEqual([
      './known-lockfiles',
      '@/app/lib/github-app/sync-status',
      'zod',
    ]);
  });

  it('known-lockfiles imports only a type from the supply-chain contract', () => {
    expect(importsOf('app/lib/github/known-lockfiles.ts')).toEqual([
      '@/app/lib/supply-chain/contract',
    ]);
    expect(readFileSync('app/lib/github/known-lockfiles.ts', 'utf8')).toMatch(
      /import type \{ CheckRequest \} from '@\/app\/lib\/supply-chain\/contract';/
    );
  });

  it('the old and the new paths export the same objects', () => {
    expect(oldDetail.readLockfileDetail).toBe(newDetail.readLockfileDetail);
    expect(oldDetail.readUncheckedLockfiles).toBe(
      newDetail.readUncheckedLockfiles
    );
    expect(oldNames.KNOWN_LOCKFILE_NAMES).toBe(newNames.KNOWN_LOCKFILE_NAMES);
    expect(oldNames.CHECKED_LOCKFILE_NAMES).toBe(
      newNames.CHECKED_LOCKFILE_NAMES
    );
    expect(oldNames.READABLE_LOCKFILES).toBe(newNames.READABLE_LOCKFILES);
    expect(Object.keys(oldDetail).sort()).toEqual(
      Object.keys(newDetail).sort()
    );
    expect(Object.keys(oldNames).sort()).toEqual(Object.keys(newNames).sort());
  });

  it.each([
    ['app/lib/github-app/sync-detail.ts', '@/app/lib/github/lockfile-detail'],
    [
      'app/lib/github-app/lockfile-names.ts',
      '@/app/lib/github/known-lockfiles',
    ],
  ])('%s is only the one re-export statement', (file, target) => {
    expect(readFileSync(file, 'utf8').trim()).toBe(
      `export * from '${target}';`
    );
  });
});
