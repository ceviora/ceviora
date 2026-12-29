// @vitest-environment node
/**
 * The split of the two limiters (decision 01a2459d). No mock here: the checks read the source and the tables.
 * - rateLimiter.ts serves login and refresh (and rateLimiterService); nothing else calls rateLimiter();
 * - unified-rate-limiter.ts (and the helpers it shares) does not read rateLimiter.ts: that would start a second
 *   Redis client at import;
 * - the login limit is one frozen constant that both tables use.
 * Limits of the detector of the import (it reads text, not the module graph): `import(expr)` with a specifier that is
 * not a string literal, and an alias other than `@/` or a relative path (a tsconfig `paths` entry, a package name)
 * are not found, nor is a specifier with an extension after `/index` or a `.tsx` / `.jsx` one. The imports of
 * rateLimiter.ts are the ones a reviewer sees in a diff; B3 (limiter-split-import.test.ts) checks the effect at run
 * time (a second Redis client) for the unified limiter.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applicationSources, ROOT } from '../_shared/source-files';
import { LOGIN_RATE_LIMIT } from '@/app/api/_lib/middleware/rate-limit-identity';
import { SESSION_MINTING_PATHS } from '@/app/api/_lib/auth/same-origin';
import { rateLimitConfigs } from '@/app/api/_lib/middleware/rateLimiter';
import { UNIFIED_RATE_LIMIT_CONFIGS } from '@/app/api/_lib/middleware/unified-rate-limiter';
import * as plain from '@/app/api/_lib/middleware/rateLimiter';
import * as unified from '@/app/api/_lib/middleware/unified-rate-limiter';

const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

// A module specifier that ends in `/rateLimiter`, with a js / ts extension or `/index` allowed, in single, double or
// backtick quotes (`@/app/.../middleware/rateLimiter`, `./rateLimiter`, `./rateLimiter.js`, `./rateLimiter/index`)
const SPEC = String.raw`['"\x60][^'"\x60]*\/rateLimiter(?:\.[cm]?[jt]s|\/index)?['"\x60]`;
const REFS: RegExp[] = [
  new RegExp(String.raw`\bfrom\s*${SPEC}`, 'g'), // import ... from, export ... from (any binding)
  new RegExp(String.raw`\bimport\s*\(\s*${SPEC}\s*\)`, 'g'), // dynamic import
  new RegExp(String.raw`\bimport\s*${SPEC}`, 'g'), // side-effect import
  new RegExp(String.raw`\brequire\s*\(\s*${SPEC}\s*\)`, 'g'),
];

/** Does the text read rateLimiter.ts at all (any import / export-from / dynamic import of it)? */
function readsRateLimiterModule(text: string): boolean {
  return REFS.some(re => new RegExp(re.source).test(text));
}

/** Does it read rateLimiter.ts and use the function `rateLimiter` (not only `rateLimiterService`)? */
function importsRateLimiterFunction(text: string): boolean {
  if (!readsRateLimiterModule(text)) return false;
  let body = text;
  for (const re of REFS) body = body.replace(re, ' ');
  return /\brateLimiter\b/.test(body);
}

describe('the detector of the rateLimiter import', () => {
  const trueCases: Record<string, string> = {
    named: `import { rateLimiter } from '@/app/api/_lib/middleware/rateLimiter';`,
    alias: `import { rateLimiter as rl } from '@/app/api/_lib/middleware/rateLimiter'; rl(r);`,
    multiline: `import {\n  rateLimiterService,\n  rateLimiter,\n} from '@/app/api/_lib/middleware/rateLimiter';`,
    namespace: `import * as limiter from '@/app/api/_lib/middleware/rateLimiter'; limiter.rateLimiter(r);`,
    relative: `import { rateLimiter } from './rateLimiter';`,
    dynamic: `const { rateLimiter } = await import('@/app/api/_lib/middleware/rateLimiter');`,
    reexport: `export { rateLimiter } from './rateLimiter';`,
  };
  for (const [name, text] of Object.entries(trueCases))
    it(`finds ${name}`, () => {
      expect(importsRateLimiterFunction(text)).toBe(true);
    });

  it.each([
    ['.js', `import { rateLimiter } from './rateLimiter.js';`],
    ['.ts', `import { rateLimiter } from './rateLimiter.ts';`],
    ['a template literal', 'const m = await import(`./rateLimiter`);'],
    ['/index', `import { rateLimiter } from './rateLimiter/index';`],
    ['export *', `export * from './rateLimiter';`],
  ])('reads the module through a specifier with %s', (_name, text) => {
    expect(readsRateLimiterModule(text)).toBe(true);
  });

  it.each([
    [`import { rateLimiterService } from './rateLimiterService';`],
    [`import { x } from './rateLimiter-helpers';`],
  ])('does not read a module with a longer name: %s', text => {
    expect(readsRateLimiterModule(text)).toBe(false);
  });

  it('does not count rateLimiterService alone', () => {
    const text = `import { rateLimiterService } from '@/app/api/_lib/middleware/rateLimiter';`;
    expect(readsRateLimiterModule(text)).toBe(true);
    expect(importsRateLimiterFunction(text)).toBe(false);
  });
  it('does not count another module with a similar name', () => {
    expect(
      readsRateLimiterModule(`import { x } from './unified-rate-limiter';`)
    ).toBe(false);
  });
});

describe('N1: wiring', () => {
  const routeFiles = SESSION_MINTING_PATHS.map(
    path => `app${path}/route.ts`
  ).sort();

  it('exactly the session-minting routes use rateLimiter() (rateLimiterService does not count)', () => {
    expect(routeFiles.length).toBeGreaterThan(0);
    const importers = applicationSources()
      .filter(([, text]) => importsRateLimiterFunction(text))
      .map(([path]) => path)
      .sort();
    expect(importers).toEqual(routeFiles);
  });

  it('those routes use no unified limiter', () => {
    for (const file of routeFiles) {
      const text = read(file);
      expect(text, file).not.toMatch(/unified-rate-limiter/);
      expect(text, file).not.toMatch(/withUnifiedRateLimit/);
      expect(text, file).not.toContain('rateLimited(');
      expect(text, file).not.toContain('readRateLimited(');
    }
  });

  it('the unified limiter and the files it shares do not read rateLimiter.ts', () => {
    for (const file of [
      'unified-rate-limiter.ts',
      'rate-limit-identity.ts',
      'redis-window.ts',
    ]) {
      expect(
        readsRateLimiterModule(read(`app/api/_lib/middleware/${file}`)),
        file
      ).toBe(false);
    }
  });

  it('no production file re-exports rateLimiter.ts (any binding)', () => {
    const reexport = new RegExp(
      String.raw`\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*${SPEC}`
    );
    expect(
      applicationSources()
        .filter(([, text]) => reexport.test(text))
        .map(([path]) => path)
    ).toEqual([]);
    expect(reexport.test(`export * as rl from './rateLimiter';`)).toBe(true);
    expect(reexport.test(`export { rateLimiter } from './rateLimiter';`)).toBe(
      true
    );
  });

  it('rateLimiter.ts looks no user up and has only an anonymous limit outside login', () => {
    const text = read('app/api/_lib/middleware/rateLimiter.ts');
    expect(text).not.toMatch(/request-auth/);
    expect(text).not.toMatch(/resolveRequestUser/);
    expect(text).not.toMatch(/rateLimitRole/);
    const others = Object.entries(rateLimitConfigs).filter(
      ([path]) => path !== '/api/auth/login'
    );
    expect(others.length).toBeGreaterThan(0);
    for (const [path, config] of others)
      expect(Object.keys(config.maxRequests), path).toEqual(['anonymous']);
  });

  it('the dead exports are gone', () => {
    const plainText = read('app/api/_lib/middleware/rateLimiter.ts');
    expect(plainText).not.toMatch(/\bwithRateLimit\b/);
    expect(plainText).not.toMatch(/export\s+default/);
    expect(read('app/api/_lib/middleware/unified-rate-limiter.ts')).not.toMatch(
      /getRateLimiterHealth/
    );
    expect(plain).not.toHaveProperty('withRateLimit');
    expect(plain).not.toHaveProperty('default');
    expect(unified).not.toHaveProperty('getRateLimiterHealth');
  });
});

describe('N2: one login limit', () => {
  it('both tables carry the shared window, allowances and message', () => {
    const { windowMs, maxRequests, message } = LOGIN_RATE_LIMIT;
    const shared = { windowMs, maxRequests, message };
    const plainRow = rateLimitConfigs['/api/auth/login'];
    const unifiedRow = UNIFIED_RATE_LIMIT_CONFIGS['/api/auth/login']!;
    expect({
      windowMs: plainRow.windowMs,
      maxRequests: plainRow.maxRequests,
      message: plainRow.message,
    }).toEqual(shared);
    expect({
      windowMs: unifiedRow.windowMs,
      maxRequests: unifiedRow.maxRequests,
      message: unifiedRow.message,
    }).toEqual(shared);
    expect(unifiedRow.priority).toBe('high');
  });

  it('the shared constant is frozen, the allowances too', () => {
    expect(Object.isFrozen(LOGIN_RATE_LIMIT)).toBe(true);
    expect(Object.isFrozen(LOGIN_RATE_LIMIT.maxRequests)).toBe(true);
  });
});
