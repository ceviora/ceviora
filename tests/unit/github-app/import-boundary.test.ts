/**
 * The web process must not import the worker's code (ADR-0026 section 5): `app/lib/github-app/**` holds the App's JWT
 * signing and the sync, and the web would pull the key reading into its bundle. The only things the web side may take
 * from it are two pure modules.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ALLOWED = new Set(['sync-status', 'eligibility']);
const WEB_ROOTS = [
  'app/api',
  'app/lib/github',
  'app/dashboard',
  'app/components',
];
// supply-chain/metrics.ts is imported by /api/metrics (the queue gauges are derived from the database there)
const WEB_FILES = ['server.ts', 'proxy.ts', 'app/lib/supply-chain/metrics.ts'];

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\./.test(name))
      out.push(path);
  }
  return out;
}

const IMPORT =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;

/** The part of github-app that an import names (`sync-status`, `client`, ...), or null for another module. */
export function githubAppTarget(specifier: string): string | null {
  const match =
    /(?:^|\/)app\/lib\/github-app(?:\/([^/]+))?$/.exec(specifier) ??
    /(?:^|\/)github-app(?:\/([^/]+))?$/.exec(specifier);
  if (!match) return null;
  return match[1] ?? '(index)';
}

describe('import boundary of the GitHub App worker code', () => {
  it('finds the web side files (the check would otherwise pass on nothing)', () => {
    const files = WEB_ROOTS.flatMap(root => walk(root));
    expect(files.some(f => f.startsWith('app/api/github'))).toBe(true);
    expect(files.some(f => f.startsWith('app/lib/github/'))).toBe(true);
  });

  it('nothing on the web side imports app/lib/github-app/** except the two pure modules', () => {
    const offenders: string[] = [];
    for (const file of [
      ...WEB_ROOTS.flatMap(root => walk(root)),
      ...WEB_FILES.filter(existsSync),
    ]) {
      const source = readFileSync(file, 'utf8');
      for (const [, specifier] of source.matchAll(IMPORT)) {
        const target = githubAppTarget(specifier);
        if (target !== null && !ALLOWED.has(target))
          offenders.push(`${file} -> ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the matcher sees alias, relative and dynamic imports', () => {
    expect(githubAppTarget('@/app/lib/github-app/client')).toBe('client');
    expect(githubAppTarget('./app/lib/github-app/app-jwt')).toBe('app-jwt');
    expect(githubAppTarget('../../lib/github-app/repo-sync')).toBe('repo-sync');
    expect(githubAppTarget('@/app/lib/github-app')).toBe('(index)');
    expect(githubAppTarget('@/app/lib/github/config')).toBeNull();
    expect(githubAppTarget('@/app/lib/github-app-ui/x')).toBeNull();
  });

  it('the two allowed modules do not import the rest of github-app (so allowing them pulls nothing else in)', () => {
    for (const name of ALLOWED) {
      const source = readFileSync(`app/lib/github-app/${name}.ts`, 'utf8');
      const local = [...source.matchAll(IMPORT)]
        .map(m => m[1])
        .filter(s => s.startsWith('.') || githubAppTarget(s) !== null);
      expect(local, name).toEqual([]);
    }
  });
});
