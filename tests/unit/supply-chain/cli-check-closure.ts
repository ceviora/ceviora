/**
 * The modules under cli/lib that ceviora-check.mjs imports, directly or through each other (TDA-5). The copy tests
 * ship exactly these next to the entry, so a new module needs no change to them. Reads every relative `from '...'`,
 * one-line or not (the specifier is on the `from` line either way).
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, join, normalize, relative } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');

export function checkLibFiles(): string[] {
  const seen = new Set<string>();
  const queue = ['cli/ceviora-check.mjs'];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(join(ROOT, file), 'utf8');
    for (const [, spec] of source.matchAll(/from '(\.{1,2}\/[^']+)'/g))
      queue.push(relative(ROOT, normalize(join(ROOT, dirname(file), spec))));
  }
  seen.delete('cli/ceviora-check.mjs');
  const files = [...seen].sort();
  for (const file of files)
    if (dirname(file) !== 'cli/lib')
      throw new Error(`ceviora-check imports ${file}, outside cli/lib`);
  return files.map(file => basename(file));
}
