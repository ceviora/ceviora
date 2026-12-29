import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * A server component may render a client component, but it cannot call a
 * function (or read a value) exported from a 'use client' module: Next.js
 * replaces every export of such a module with a client reference, and calling
 * one on the server throws "Attempted to call X() from the server but X is on
 * the client". The /dashboard/inbox and /dashboard/vendors pages did exactly
 * that with a small query-string helper, and both rendered the error boundary.
 *
 * The check starts from the App Router entry files, follows every server
 * (non-'use client') module they reach, and reports any binding taken from a
 * client module that is not a component.
 */

const repoRoot = resolve(__dirname, '../../..');

const ENTRY_FILE =
  /^(page|layout|template|not-found|default|loading)\.(t|j)sx?$/;

const stripComments = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');

const isClientModule = (file: string): boolean =>
  /^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*['"]use client['"]/.test(
    readFileSync(file, 'utf8')
  );

/** A component name: PascalCase, not a SCREAMING_CASE constant. */
const isComponentName = (name: string): boolean =>
  /^[A-Z][a-z0-9]/.test(name) || /^[A-Z]$/.test(name);

const walkEntries = (dir: string, out: string[] = []): string[] => {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walkEntries(path, out);
    else if (ENTRY_FILE.test(name)) out.push(path);
  }
  return out;
};

/** The `@/` aliases of tsconfig.json, most specific first. */
const aliasBases = (root: string, spec: string): string[] => {
  const rest = spec.slice(2);
  if (rest.startsWith('components/'))
    return [join(root, 'app', rest), join(root, rest)];
  if (rest.startsWith('lib/'))
    return [join(root, rest), join(root, 'app', rest)];
  return [join(root, rest)];
};

const resolveImport = (
  root: string,
  from: string,
  spec: string
): string | null => {
  let bases: string[];
  if (spec.startsWith('@/')) bases = aliasBases(root, spec);
  else if (spec.startsWith('.')) bases = [resolve(dirname(from), spec)];
  else return null; // packages are out of scope
  for (const base of bases) {
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
    ]) {
      if (existsSync(candidate) && statSync(candidate).isFile())
        return candidate;
    }
  }
  return null;
};

type Binding = { names: string[]; namespace: boolean; spec: string };

/** Value bindings taken by `import ... from` and `export ... from` (type-only forms are skipped). */
const bindings = (source: string): Binding[] => {
  const result: Binding[] = [];
  const re =
    /\b(import|export)\s+(?!type\s)([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  for (const match of stripComments(source).matchAll(re)) {
    const clause = (match[2] ?? '').trim();
    const spec = match[3] ?? '';
    const names: string[] = [];
    const namespace = /(^|,)\s*\*/.test(clause);
    const named = /\{([\s\S]*)\}/.exec(clause);
    if (named) {
      for (const part of (named[1] ?? '').split(',')) {
        const item = part.trim();
        if (!item || item.startsWith('type ')) continue;
        const local = item
          .split(/\s+as\s+/)
          .pop()
          ?.trim();
        if (local) names.push(local);
      }
    }
    if (match[1] === 'import') {
      const defaultName = /^([A-Za-z_$][\w$]*)/.exec(clause);
      if (defaultName?.[1]) names.push(defaultName[1]);
    }
    result.push({ names, namespace, spec });
  }
  return result;
};

/** Server modules reachable from the App Router entry files that take a non-component value from a client module. */
const findServerCallsIntoClientModules = (root: string): string[] => {
  const violations: string[] = [];
  const queue = walkEntries(join(root, 'app')).filter(
    file => !isClientModule(file)
  );
  const seen = new Set(queue);
  while (queue.length > 0) {
    const file = queue.shift() as string;
    for (const { names, namespace, spec } of bindings(
      readFileSync(file, 'utf8')
    )) {
      const target = resolveImport(root, file, spec);
      if (!target) continue;
      if (!isClientModule(target)) {
        if (!seen.has(target)) {
          seen.add(target);
          queue.push(target);
        }
        continue;
      }
      const where = `${relative(root, file)} -> ${relative(root, target)}`;
      if (namespace) violations.push(`${where}: namespace import`);
      for (const name of names) {
        if (!isComponentName(name)) violations.push(`${where}: ${name}`);
      }
    }
  }
  return violations.sort();
};

describe('server components and client modules', () => {
  it('server code reached from the app entry files takes only components from client modules', () => {
    expect(findServerCallsIntoClientModules(repoRoot)).toEqual([]);
  });

  describe('the check itself', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'server-client-imports-'));
    afterAll(() => rmSync(fixture, { recursive: true, force: true }));

    const write = (path: string, content: string) => {
      const full = join(fixture, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    const page = (body: string) =>
      `${body}\nexport default function P() { return null; }\n`;

    const client = `'use client';\nexport const helper = () => 1;\nexport const MAX_ITEMS = 3;\nexport default function Widget() { return null; }\n`;
    write('app/client.tsx', client);
    write('app/components/ui/Client.tsx', client);
    write(
      'app/lib/clientLib.ts',
      `// header\n\n'use client';\nexport const fromLib = 1;\n`
    );
    write('app/barrel.ts', `export { helper } from './client';\n`);
    write(
      'app/server-helper.ts',
      `import { helper } from './client';\nexport const run = () => helper();\n`
    );

    // [page directory, import line, expected violation prefix, expected violation suffix]
    const cases: [string, string, string, string][] = [
      ['a', `import { helper } from '../client';`, 'app/a/', 'helper'],
      [
        'b',
        `import { helper } from '@/components/ui/Client';`,
        'app/b/',
        'helper',
      ],
      ['c', `import * as ns from '../client';`, 'app/c/', 'namespace import'],
      ['d', `import { MAX_ITEMS } from '../client';`, 'app/d/', 'MAX_ITEMS'],
      ['e', `import { fromLib } from '@/lib/clientLib';`, 'app/e/', 'fromLib'],
      ['f', `import { helper } from '../barrel';`, 'app/barrel.ts', 'helper'],
      [
        'g',
        `import { run } from '../server-helper';`,
        'app/server-helper.ts',
        'helper',
      ],
    ];
    for (const [dir, line] of cases) write(`app/${dir}/page.tsx`, page(line));
    write('app/t/template.tsx', page(`import { helper } from '../client';`));
    write(
      'app/ok/page.tsx',
      page(
        `import Widget from '../client';\n// import { helper } from '../client';`
      )
    );

    const found = findServerCallsIntoClientModules(fixture);

    it.each(cases)('detects case %s: %s', (_dir, _line, prefix, suffix) => {
      expect(found.some(v => v.startsWith(prefix) && v.endsWith(suffix))).toBe(
        true
      );
    });

    it('detects a template.tsx entry', () => {
      expect(found.some(v => v.startsWith('app/t/template.tsx'))).toBe(true);
    });

    it('allows a component import and ignores a commented-out import', () => {
      expect(found.filter(v => v.startsWith('app/ok/'))).toEqual([]);
    });
  });
});
