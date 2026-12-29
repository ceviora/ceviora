// @vitest-environment node
/**
 * Two follow-ups of the dist scan in scripts/check-cli-tarball.mjs (#368 CRO-3 / SEC-3):
 *  - `globalThis.globalThis.fetch(u)` and `(0, globalThis).fetch(u)` are the global fetch (1), `api.fetch` is not (0);
 *  - `createRequire(...)` anywhere except the one call of the build banner is forbidden, so a renamed return value
 *    (`const r = createRequire(import.meta.url); r("net")`) does not hide a module.
 */
import { describe, expect, it } from 'vitest';
import { distSurface } from '../../../scripts/check-cli-tarball.mjs';

const fetches = (source: string) => distSurface(source).fetches;
const forbidden = (source: string) => distSurface(source).forbidden;

// The banner of scripts/build-cli.mjs, as it is written at the top of a real bundle.
const BANNER = [
  "import { createRequire as __cevioraCreateRequire } from 'node:module';",
  'const require = __cevioraCreateRequire(import.meta.url);',
].join('\n');

describe('the owner of .fetch', () => {
  it.each([
    ['a doubled globalThis', 'globalThis.globalThis.fetch(u);'],
    ['global.global', 'global.global.fetch(u);'],
    ['self.globalThis', 'self.globalThis.fetch(u);'],
    ['a comma owner', '(0, globalThis).fetch(u);'],
    ['a comma owner, optional call', '(0, globalThis)?.fetch(u);'],
    ['a comma owner with a longer list', '(a, b, globalThis).fetch(u);'],
    [
      'a comma owner and a doubled name',
      '(0, globalThis.globalThis).fetch(u);',
    ],
    ['a parenthesized doubled name', '(globalThis.globalThis).fetch(u);'],
    [
      'a global name under another object (counted, fail-closed)',
      'api.self.fetch(u);',
    ],
  ])('counts 1: %s', (_n, source) => {
    expect(fetches(source)).toBe(1);
  });

  it.each([
    ['api.fetch', 'api.fetch(u);'],
    ['this.fetch', 'this.fetch(u);'],
    ['a comma owner that is another object', '(0, api).fetch(u);'],
    ['a property of a property', 'api.client.fetch(u);'],
  ])('counts 0: %s', (_n, source) => {
    expect(fetches(source)).toBe(0);
  });
});

describe('createRequire in a bundle', () => {
  it('is not found in a bundle that has only the banner', () => {
    expect(
      forbidden(`${BANNER}\nconsole.log(require("node:path"));\n`)
    ).toEqual([]);
  });

  it('is found when its result is called directly with a forbidden module', () => {
    const source = `${BANNER}\ncreateRequire(import.meta.url)("net");\n`;
    expect(forbidden(source).map(([, n]) => n)).toEqual([1]);
  });

  it('is found when its result is kept under another name', () => {
    const source = `${BANNER}\nconst r = createRequire(import.meta.url);\nr("net");\n`;
    expect(forbidden(source).map(([, n]) => n)).toEqual([1]);
  });

  it('is found as a member of a namespace', () => {
    const source = `${BANNER}\nconst r = nodeModule.createRequire(import.meta.url);\n`;
    expect(forbidden(source).map(([, n]) => n)).toEqual([1]);
  });

  it('is found when the banner call is used in any other way', () => {
    const source = `${BANNER}\nconst r = __cevioraCreateRequire(import.meta.url);\nr("net");\n`;
    expect(forbidden(source).map(([, n]) => n)).toEqual([1]);
  });

  it('is found when the banner line continues into a second call', () => {
    const source =
      "import { createRequire as __cevioraCreateRequire } from 'node:module';\n" +
      'const require = __cevioraCreateRequire(import.meta.url)("net");\n';
    expect(forbidden(source).length).toBeGreaterThan(0);
  });
});

describe('every occurrence of the name createRequire (round 1)', () => {
  const ONE_LINE = 'const require = __cevioraCreateRequire(import.meta.url);\n';
  it.each([
    [
      'the tsc form',
      'var module_1 = __require("module"); var load = (0, module_1.createRequire)(__filename); load("net")',
    ],
    [
      'an alias import',
      'import { createRequire as cr } from "node:module"; cr(import.meta.url)("net")',
    ],
    ['a suffixed name', 'createRequire2(import.meta.url)("net")'],
    ['an optional call', 'createRequire?.(import.meta.url)'],
    [
      'call on the banner alias',
      `${BANNER}\n__cevioraCreateRequire.call(null, import.meta.url)`,
    ],
    ['a computed key', 'm["createRequire"](x)'],
    ['a destructuring', 'const { createRequire: c } = m'],
    ['the banner call line without the import line', ONE_LINE],
    [
      'the banner written twice (the second is counted)',
      `${BANNER}\n${BANNER}\n`,
    ],
  ])('is found: %s', (_n, source) => {
    expect(forbidden(source).length).toBeGreaterThanOrEqual(1);
  });

  it('is not found in the banner alone', () => {
    expect(forbidden(`${BANNER}\n`)).toEqual([]);
  });
});

describe('an owner that is not a plain name counts (round 1)', () => {
  it.each([
    ['an or', '(a || globalThis).fetch(u);'],
    ['a nullish', '(globalThis ?? a).fetch(u);'],
    ['a conditional', '(c ? globalThis : a).fetch(u);'],
    ['an assignment', '(g = globalThis).fetch(u);'],
    ['an element access', 'globalThis["globalThis"].fetch(u);'],
  ])('counts 1: %s', (_n, source) => {
    expect(fetches(source)).toBe(1);
  });

  it.each([
    ['this', 'const f = () => this.fetch(u);'],
    ['super', 'const g = { m() { return super.fetch(u); } };'],
    ['super.fetch', 'class A extends B { m() { super.fetch(u); } }'],
  ])('counts 0: %s', (_n, source) => {
    expect(fetches(source)).toBe(0);
  });
});
