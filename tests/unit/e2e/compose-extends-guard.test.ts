// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The Redis reader in login-rate-limit-compose-forms.test.ts follows `extends` only inside one file. It does
 * not resolve `extends.file`, so a service that inherits its image, ports or network_mode from another file
 * would be missed (fail-open). Instead of resolving it, this guard fails as soon as any compose file the
 * reader looks at (by name, plus what they reach through `include:`) uses `extends.file`; whoever adds one must then extend the reader first.
 */

const ROOT = join(__dirname, '..', '..', '..');
const COMPOSE_FILE = /^(?:docker-)?compose[^/]*\.ya?ml$/;
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  'test-results',
  'playwright-report',
  '.git',
  '.claude',
]);

function composeFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith('app.backup.'))
        continue;
      composeFiles(join(dir, entry.name), out);
    } else if (COMPOSE_FILE.test(entry.name)) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

/** The `include:` references of a compose text as written (a string, `path:` as a string or an array). */
function includeRefs(text: string): unknown[] {
  const doc = parse(text, { merge: true }) as { include?: unknown } | null;
  const include = doc?.include;
  const refs: unknown[] = [];
  for (const item of Array.isArray(include)
    ? include
    : include === undefined
      ? []
      : [include]) {
    if (typeof item === 'string') refs.push(item);
    else if (item !== null && typeof item === 'object') {
      const path = (item as Record<string, unknown>)['path'];
      refs.push(...(Array.isArray(path) ? path : [path]));
    }
  }
  return refs;
}

/** The files a compose text includes, resolved against its directory. */
function includedFiles(text: string, file: string): string[] {
  return includeRefs(text)
    .filter(
      (ref): ref is string =>
        typeof ref === 'string' && ref !== '' && !ref.includes('://')
    )
    .map(ref => (ref.startsWith('/') ? ref : join(dirname(file), ref)));
}

/** Include references that hold a `$` (a variable or `$$`): this guard does not resolve them, so they fail it (fail-closed). */
function unresolvedIncludes(text: string): string[] {
  return includeRefs(text).filter(
    (ref): ref is string => typeof ref === 'string' && ref.includes('$')
  );
}

/** The compose files under `root` by name, plus every file they reach through `include:` whatever its name (each read once, so a cycle ends). */
function scannedFiles(root: string): string[] {
  const queue = composeFiles(root);
  const seen = new Set<string>();
  const files: string[] = [];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    files.push(file);
    queue.push(...includedFiles(text, file));
  }
  return files;
}

/** The services of a compose text whose `extends` names another file (`extends: { file: ..., service: ... }`). */
function servicesExtendingAFile(text: string): string[] {
  const doc = parse(text, { merge: true }) as {
    services?: Record<string, { extends?: unknown } | null>;
  } | null;
  const found: string[] = [];
  for (const [name, service] of Object.entries(doc?.services ?? {})) {
    const ext = service?.extends;
    if (
      ext !== null &&
      typeof ext === 'object' &&
      (ext as Record<string, unknown>)['file'] !== undefined
    ) {
      found.push(name);
    }
  }
  return found;
}

function hitsIn(root: string): string[] {
  return scannedFiles(root).flatMap(file => {
    const text = readFileSync(file, 'utf8');
    return [
      ...unresolvedIncludes(text).map(
        ref => `${relative(root, file)}: unresolved include ${ref}`
      ),
      ...servicesExtendingAFile(text).map(
        name => `${relative(root, file)}: ${name}`
      ),
    ];
  });
}

describe('servicesExtendingAFile', () => {
  it('finds a service that extends a service of another file', () => {
    const text = [
      'services:',
      '  cache:',
      '    extends:',
      '      file: ../base/common.yml',
      '      service: redis',
      '  plain:',
      '    image: nginx',
      '  local:',
      '    extends: plain',
      '  local2:',
      '    extends:',
      '      service: plain',
    ].join('\n');
    expect(servicesExtendingAFile(text)).toEqual(['cache']);
  });

  it('finds it when the extends comes in through a merge key', () => {
    const text = [
      'x-base: &base',
      '  extends:',
      '    file: other.yml',
      '    service: redis',
      'services:',
      '  cache:',
      '    <<: *base',
    ].join('\n');
    expect(servicesExtendingAFile(text)).toEqual(['cache']);
  });

  it('finds nothing in a file without services or with null services', () => {
    expect(servicesExtendingAFile('')).toEqual([]);
    expect(servicesExtendingAFile('services:\n  a:\n')).toEqual([]);
  });

  it('fails on a compose file of a scanned directory that uses extends.file', () => {
    const root = mkdtempSync(join(tmpdir(), 'compose-extends-'));
    try {
      mkdirSync(join(root, 'deploy'));
      writeFileSync(
        join(root, 'deploy', 'compose.override.yaml'),
        'services:\n  cache:\n    extends:\n      file: base.yml\n      service: redis\n'
      );
      expect(hitsIn(root)).toEqual(['deploy/compose.override.yaml: cache']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on an include reference with a variable, which it does not resolve', () => {
    const root = mkdtempSync(join(tmpdir(), 'compose-extends-'));
    try {
      writeFileSync(
        join(root, 'compose.yaml'),
        'include:\n  - "${DIR:-parts}/x.yml"\nservices: {}\n'
      );
      expect(hitsIn(root)).toEqual([
        'compose.yaml: unresolved include ${DIR:-parts}/x.yml',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('follows include: (string, path:, path: list, a cycle) into files whose name does not match', () => {
    const root = mkdtempSync(join(tmpdir(), 'compose-extends-'));
    try {
      writeFileSync(
        join(root, 'compose.yaml'),
        'include:\n  - parts/a.txt\n  - path: parts/b.txt\n  - path:\n      - parts/c.txt\n      - compose.yaml\nservices: {}\n'
      );
      mkdirSync(join(root, 'parts'));
      writeFileSync(
        join(root, 'parts', 'a.txt'),
        'include: ../compose.yaml\nservices: {}\n'
      );
      writeFileSync(join(root, 'parts', 'b.txt'), 'services: {}\n');
      writeFileSync(
        join(root, 'parts', 'c.txt'),
        'services:\n  cache:\n    extends:\n      file: base.yml\n      service: redis\n'
      );
      expect(
        scannedFiles(root)
          .map(f => relative(root, f))
          .sort()
      ).toEqual(['compose.yaml', 'parts/a.txt', 'parts/b.txt', 'parts/c.txt']);
      expect(hitsIn(root)).toEqual(['parts/c.txt: cache']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the compose files of the repository', () => {
  const files = scannedFiles(ROOT);

  it('are found', () => {
    expect(files.map(f => relative(ROOT, f)).sort()).toEqual(
      expect.arrayContaining([
        'docker-compose.dev.yml',
        'docker-compose.pilot.yml',
        'docker-compose.yml',
      ])
    );
  });

  it('use no extends.file, which the Redis reader does not resolve', () => {
    expect(hitsIn(ROOT)).toEqual([]);
  });
});
