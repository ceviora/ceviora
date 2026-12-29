import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Shared by the source-tree checks (client IP readers, no-console disables). Not a gate helper. */
export const ROOT = join(__dirname, '..', '..', '..');

/** Directories and root files that the `no-console` rule and the client-IP rule cover (eslint.config.mjs). */
export const APPLICATION_DIRS = ['app', 'lib', 'contexts', 'hooks'];
export const APPLICATION_FILES = [
  'proxy.ts',
  'server.ts',
  'worker.ts',
  'worker-healthcheck.ts',
];

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name === '__tests__')
      continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (
      /\.(ts|tsx|mts|js|mjs)$/.test(name) &&
      !/\.(test|spec)\./.test(name)
    )
      out.push(full);
  }
}

/** Application source files (tests excluded) as [path relative to the repository root with '/', text]. */
export function applicationSources(): Array<[string, string]> {
  const paths: string[] = [];
  for (const dir of APPLICATION_DIRS) walk(join(ROOT, dir), paths);
  for (const file of APPLICATION_FILES) paths.push(join(ROOT, file));
  return paths.map((p): [string, string] => [
    relative(ROOT, p).split('\\').join('/'),
    readFileSync(p, 'utf8'),
  ]);
}
