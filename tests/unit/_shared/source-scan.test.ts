// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { exportPattern, sourceFiles } from './source-scan';
import { ROOT } from './source-files';

describe('S1: source-scan', () => {
  it('returns a file entry itself when it matches, nothing when it does not', () => {
    expect(sourceFiles('server.ts', /\.ts$/)).toEqual(['server.ts']);
    expect(sourceFiles('server.ts', /\.mjs$/)).toEqual([]);
  });

  it('returns [] for an entry that does not exist', () => {
    expect(sourceFiles('no/such/entry', /\.ts$/)).toEqual([]);
  });

  it('walks a directory', () => {
    expect(sourceFiles('app/api/_lib/auth', /\.ts$/)).toContain(
      'app/api/_lib/auth/request-auth.ts'
    );
  });

  it('skips generated, node_modules and .next', () => {
    const paths = sourceFiles('lib', /\.tsx?$/);
    expect(paths.length).toBeGreaterThan(0);
    expect(
      paths.filter(p => /(^|\/)(generated|node_modules|\.next)\//.test(p))
    ).toEqual([]);
  });

  it('the repo root holds package.json', () => {
    expect(sourceFiles('package.json', /\.json$/)).toEqual(['package.json']);
    expect(ROOT).toMatch(/\//);
  });

  it('exportPattern keeps the regular expression the scanners used', () => {
    expect(exportPattern('NAME').source).toBe(
      'export\\s+(?:async\\s+)?(?:function\\*?|const|let|class)\\s+NAME\\b|export\\s*\\{[^}]*\\bNAME\\b[^}]*\\}'
    );
  });

  it.each([
    'export function NAME() {}',
    'export async function NAME() {}',
    'export const NAME = 1;',
    'export { a, NAME }',
  ])('exportPattern matches %s', src => {
    expect(exportPattern('NAME').test(src)).toBe(true);
  });

  it.each([
    'export function NAMEx() {}',
    "import { NAME } from 'x';",
    'function NAME() {}',
  ])('exportPattern does not match %s', src => {
    expect(exportPattern('NAME').test(src)).toBe(false);
  });
});
