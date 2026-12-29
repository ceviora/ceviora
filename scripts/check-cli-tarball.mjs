#!/usr/bin/env node
// Checks a packed @ceviora/cli tarball before it is published.
//   usage: node scripts/check-cli-tarball.mjs [--no-fetch-count] <package.tgz>
//   --no-fetch-count leaves the fetch count out (the build job does not install typescript; the test job counts it)
// - listEntries: the tarball holds regular files and directories under package/ only (no symbolic or hard link, no path
//   that leaves package/)
// - checkShapes: every file has an allowed shape (nothing else is published) and none a forbidden one
// - checkManifest: package.json is there and valid; every "bin" target and every plain name in "files" exists and stays
//   inside the package
// - checkLicenses: LICENSE and dist/LICENSE.yaml (the license of the bundled yaml) are there
// - checkIncidents: a partial definition of incidents/ (match.partial: true) says why its list is partial in "unverified",
//   which the card prints (the card of a partial definition is always incomplete)
// - checkDistSurface: dist/*.mjs (the bundles, third-party code included) hold no child_process, no HTTP client or socket
//   module (http, https, http2, net, tls, dgram, dns, undici; the set of tests/unit/cli/network-surface.test.ts), no
//   WebSocket and no XMLHttpRequest, no process.binding, and at most one use of the name `fetch`, in ceviora-replay.mjs
//   (what cli/README.md says the CLI does not do). The name is counted in a TypeScript parse of the bundle, not by a
//   pattern: every identifier `fetch` and every string `"fetch"` counts, except a property of an object that is not
//   globalThis / global / self (`api.fetch`, `this.fetch`) and the operand of `typeof`. Only a plain name, this / super or a
//   property chain is another object; any other owner (`(a || globalThis).fetch`, `x["globalThis"].fetch`) counts. A bundle that
//   does not parse is a problem. Every occurrence of the name `createRequire` counts too, except the two lines of the build
//   banner. A reference built on purpose (`const g = globalThis; g.fetch`, `"fe" + "tch"`, the banner's `require` under another
//   name (`const q = require; q("net")`), `require("module")._load`) is a known limit
// - checkBins: each of the six bins starts with `--help`. All of them print usage and exit 0; for ceviora-check and
//   ceviora-issues, which had no --help before 0.1.0, exit 2 is still let through. A missing module or a syntax error fails
//   either way
// Prints one line per problem and exits 1 when there is one, 2 for a usage error, 0 otherwise. Nothing is sent anywhere.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// The only shapes a published file may have (the same list as tests/unit/cli/package.test.ts).
export const ALLOWED = [
  /^package\.json$/,
  /^README\.md$/,
  /^LICENSE(\.[A-Za-z]+)?$/,
  /^ceviora-check\.mjs$/,
  /^bin\/[a-z-]+\.mjs$/,
  /^lib\/[a-z-]+\.mjs$/,
  /^dist\/ceviora-workflows\.mjs$/,
  /^dist\/ceviora-replay\.mjs$/,
  /^incidents\/[a-z0-9-]+\.json$/,
  /^dist\/LICENSE\.yaml$/,
];
export const FORBIDDEN = [
  /(^|\/)\.env/,
  /\.(pem|key|p12|pfx|jks|map|log)$/i,
  /(^|\/)(id_rsa|id_ed25519|\.npmrc|\.netrc)/,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)(__tests__|tests?|fixtures?|node_modules|coverage)\//,
];
export const BINS = [
  'ceviora-check',
  'ceviora-issues',
  'ceviora-workflows',
  'ceviora-credentials',
  'ceviora-vendors',
  'ceviora-replay',
];
// Before 0.1.0 these two had no --help (exit 2). tests/unit/cli/help-of-check-and-issues.test.ts holds them to exit 0
const USAGE_ERROR_OK = new Set(['ceviora-check', 'ceviora-issues']);
export const BROKEN =
  /ERR_MODULE_NOT_FOUND|Cannot find module|SyntaxError|ERR_REQUIRE_ESM/;

function hasPartial(value) {
  if (Array.isArray(value)) return value.some(hasPartial);
  if (value && typeof value === 'object')
    return Object.entries(value).some(
      ([k, v]) => (k === 'partial' && v === true) || hasPartial(v)
    );
  return false;
}

/** True when `target` (relative to `root`) resolves to a place inside `root`. */
function inside(root, target) {
  const rel = relative(root, resolve(root, target));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The entries of the tarball: [{ path, type }] with the path relative to package/. Only regular files ("-") and
 * directories ("d") are accepted; a link or a special file, a path outside package/, or a tar that fails is a problem.
 * @returns {{ entries: { path: string, type: string }[], problems: string[] }}
 */
export function listEntries(tgz) {
  if (!existsSync(tgz))
    return { entries: [], problems: [`tarball not found: ${tgz}`] };
  let names;
  let types;
  try {
    names = execFileSync('tar', ['-tzf', tgz], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
      .split('\n')
      .filter(Boolean);
    types = execFileSync('tar', ['-tvzf', tgz], {
      encoding: 'utf8',
      stdio: 'pipe',
    })
      .split('\n')
      .filter(Boolean)
      .map(l => l[0]);
  } catch {
    return { entries: [], problems: ['tar could not read the tarball'] };
  }
  if (names.length !== types.length)
    return {
      entries: [],
      problems: ['tar listed the tarball in two different ways'],
    };
  const entries = [];
  const problems = [];
  names.forEach((name, i) => {
    const type = types[i];
    if (!name.startsWith('package/') || name.split('/').includes('..')) {
      problems.push(`unexpected path in the tarball: ${name}`);
      return;
    }
    if (type !== '-' && type !== 'd') {
      problems.push(
        `${type === 'l' ? 'symbolic link' : type === 'h' ? 'hard link' : `special file (${type})`} in the tarball: ${name}`
      );
      return;
    }
    entries.push({
      path: name.slice('package/'.length).replace(/\/$/, ''),
      type,
    });
  });
  return { entries, problems };
}

/** @param {string[]} files paths of the regular files, relative to package/ */
export function checkShapes(files) {
  const problems = [];
  for (const f of files) {
    if (FORBIDDEN.some(re => re.test(f))) problems.push(`forbidden file: ${f}`);
    else if (!ALLOWED.some(re => re.test(f)))
      problems.push(`unexpected file: ${f}`);
  }
  return problems;
}

/** @returns {{ problems: string[], bin: Record<string, string> }} */
export function checkManifest(root) {
  const file = join(root, 'package.json');
  if (!existsSync(file))
    return { problems: ['package.json is missing'], bin: {} };
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { problems: ['package.json is not valid JSON'], bin: {} };
  }
  const publish = checkPublishConfig(pkg.publishConfig);
  const bins = checkBinTargets(
    root,
    pkg.bin && typeof pkg.bin === 'object' ? pkg.bin : {}
  );
  return {
    problems: [
      ...publish,
      ...bins.problems,
      ...checkFilesEntries(root, Array.isArray(pkg.files) ? pkg.files : []),
    ],
    bin: bins.bin,
  };
}

/** publishConfig may only carry access and provenance: a registry (or any other key) would redirect the publish. */
export function checkPublishConfig(publishConfig) {
  if (publishConfig === undefined) return [];
  if (
    !publishConfig ||
    typeof publishConfig !== 'object' ||
    Array.isArray(publishConfig)
  )
    return ['publishConfig is not an object'];
  return Object.keys(publishConfig)
    .filter(k => k !== 'access' && k !== 'provenance')
    .map(k => `publishConfig.${k} is not allowed (only access and provenance)`);
}

/** Every command is declared, and its target exists and stays inside the package. */
export function checkBinTargets(root, bin) {
  const problems = [];
  for (const name of BINS)
    if (typeof bin[name] !== 'string')
      problems.push(`bin ${name} is not declared in package.json`);
  const safeBin = {};
  for (const [name, target] of Object.entries(bin)) {
    if (typeof target !== 'string' || !inside(root, target))
      problems.push(
        `bin ${name}: ${String(target)} is not a path inside the package`
      );
    else if (!existsSync(join(root, target)))
      problems.push(`bin ${name}: ${target} is missing from the tarball`);
    else safeBin[name] = target;
  }
  return { problems, bin: safeBin };
}

/** Every plain name in "files" exists, stays inside the package and is not an empty directory. */
export function checkFilesEntries(root, files) {
  const problems = [];
  for (const entry of files) {
    if (
      typeof entry !== 'string' ||
      entry.startsWith('!') ||
      entry.includes('*')
    )
      continue;
    if (!inside(root, entry)) {
      problems.push(`files entry ${entry} is not a path inside the package`);
      continue;
    }
    const p = join(root, entry);
    if (!existsSync(p)) problems.push(`files entry ${entry} is missing`);
    else if (statSync(p).isDirectory() && readdirSync(p).length === 0)
      problems.push(`files entry ${entry} is an empty directory`);
  }
  return problems;
}

/** LICENSE and the license of the bundled yaml must ship with the package. */
export function checkLicenses(root) {
  const problems = [];
  for (const f of ['LICENSE', 'dist/LICENSE.yaml'])
    if (!existsSync(join(root, f)))
      problems.push(`${f} is missing (the license must ship with the package)`);
  return problems;
}

const saysWhyPartial = definition =>
  Array.isArray(definition?.unverified) &&
  definition.unverified.some(
    note => typeof note === 'string' && /^match\.partial is true: \S/.test(note)
  );

export function checkIncidents(root) {
  const problems = [];
  const dir = join(root, 'incidents');
  if (!existsSync(dir)) return problems;
  for (const f of readdirSync(dir).filter(n => n.endsWith('.json'))) {
    try {
      const definition = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (hasPartial(definition) && !saysWhyPartial(definition))
        problems.push(
          `incidents/${f} is a partial definition (match.partial: true) that does not say why in "unverified" ("match.partial is true: ...")`
        );
    } catch {
      problems.push(`incidents/${f} is not valid JSON`);
    }
  }
  return problems;
}

// What the bundles must not contain: the same set as tests/unit/cli/network-surface.test.ts (the CLI source).
export const FORBIDDEN_MODULES =
  'child_process|http|https|http2|net|tls|dgram|dns|undici';
// How a bundle names a module: `from "x"`, `import("x")`, `require("x")`, esbuild's `__require("x")` / `__require2("x")` /
// `require2("x")`, and `process.getBuiltinModule("x")` (also `?.(`); a subpath (`node:dns/promises`, `undici/lib/x`) is the module too
const MODULE_REFERENCE = new RegExp(
  `(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|(?<![\\w$])(?:__)?require\\d*\\s*\\(\\s*|\\bgetBuiltinModule\\s*(?:\\?\\.)?\\s*\\(\\s*)["'\`](?:node:)?(?:${FORBIDDEN_MODULES})(?:/[\\w./-]*)?["'\`]`,
  'g'
);
// createRequire hands out a require that the pattern above cannot follow (`const r = createRequire(...); r("net")`), and it can
// be named in many ways (an alias import, a member, `?.(`, `.call`, a computed key, a destructuring). So every occurrence of the
// name is forbidden, except the two adjacent lines scripts/build-cli.mjs writes in its banner (the first one is removed
// before the count; a second copy is counted).
const CREATE_REQUIRE_NAME = /[cC]reateRequire/g;
const BANNER_CREATE_REQUIRE =
  /^import \{ createRequire as __cevioraCreateRequire \} from 'node:module';\nconst require = __cevioraCreateRequire\(import\.meta\.url\);$/m;
const DIST_FORBIDDEN = [
  [
    'a forbidden module (child_process, an HTTP client or a socket module, or undici)',
    MODULE_REFERENCE,
  ],
  [
    'createRequire (other than the build banner)',
    CREATE_REQUIRE_NAME,
    source => source.replace(BANNER_CREATE_REQUIRE, ''),
  ],
  ['WebSocket', /\bWebSocket\b/g],
  ['XMLHttpRequest', /\bXMLHttpRequest\b/g],
  ['process.binding', /\bprocess\s*(?:\?\.|\.)\s*_?(?:linked)?[bB]inding\b/g],
];
export const FETCH_ALLOWED_IN = 'ceviora-replay.mjs';
export const FETCH_MAX = 1;

const GLOBAL_NAMES = new Set(['globalThis', 'global', 'self']);

/** The expression without its parentheses. */
function unparen(ts, expr) {
  let e = expr;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/**
 * Whether an owner expression counts as the global object. Only three owners are another object: a plain name that
 * is not globalThis / global / self, this / super, and a property access whose name is not one of those
 * (owners such as `api` in `api.fetch` and `api.client` in `api.client.fetch`). A comma expression is judged by its right side (`(0, api)` is another object,
 * `(0, globalThis)` is global). Every other owner (`a || globalThis`, `x[k]`, `f()`, an assignment) counts, so an
 * owner the scan cannot follow fails closed.
 */
function isGlobalOwner(ts, expr) {
  const owner = unparen(ts, expr);
  if (
    ts.isBinaryExpression(owner) &&
    owner.operatorToken.kind === ts.SyntaxKind.CommaToken
  )
    return isGlobalOwner(ts, owner.right);
  if (ts.isPropertyAccessExpression(owner))
    return GLOBAL_NAMES.has(owner.name.text);
  if (ts.isIdentifier(owner)) return GLOBAL_NAMES.has(owner.text);
  // only a plain name, this / super or a property chain can be another object: every other owner counts
  return (
    owner.kind !== ts.SyntaxKind.ThisKeyword &&
    owner.kind !== ts.SyntaxKind.SuperKeyword
  );
}

/** `obj.fetch` / `obj?.fetch` where obj is not the global object (`api.fetch`: not the global fetch). */
function isForeignProperty(ts, node, parent) {
  if (!parent || !ts.isPropertyAccessExpression(parent) || parent.name !== node)
    return false;
  return !isGlobalOwner(ts, parent.expression);
}

/** Whether this node is one use of the name `fetch`: an identifier, or a string whose value is exactly `fetch`. */
function isFetchName(ts, node, parent) {
  if (ts.isIdentifier(node))
    return (
      node.text === 'fetch' &&
      !isForeignProperty(ts, node, parent) &&
      !(parent && ts.isTypeOfExpression(parent))
    );
  return (
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
    node.text === 'fetch'
  );
}

/** The uses of the name `fetch` in a source, counted on the syntax tree (an explicit stack: a deep tree is no problem). */
function countFetchNames(ts, source) {
  const file = ts.createSourceFile(
    'bundle.mjs',
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS
  );
  const errors = file.parseDiagnostics.length;
  if (errors > 0)
    throw new Error(`does not parse as JavaScript (${errors} syntax error(s))`);
  let count = 0;
  const stack = [[file, undefined]];
  while (stack.length > 0) {
    const [node, parent] = stack.pop();
    if (isFetchName(ts, node, parent)) count += 1;
    // forEachChild stops at a truthy return: the callback returns nothing
    ts.forEachChild(node, child => {
      stack.push([child, node]);
    });
  }
  return count;
}

const requireHere = createRequire(import.meta.url);
const defaultLoadTypescript = () => requireHere('typescript');

/**
 * What one bundle contains: the forbidden things with their counts, and the number of uses of the name `fetch` (0 when
 * `countFetch` is false). Throws an Error when the fetch count is wanted and the bundle does not parse or typescript
 * cannot be loaded (`loadTypescript` can be replaced).
 */
export function distSurface(
  source,
  { countFetch = true, loadTypescript = defaultLoadTypescript } = {}
) {
  return {
    forbidden: DIST_FORBIDDEN.map(([label, re, prepare = s => s]) => [
      label,
      prepare(source).match(re)?.length ?? 0,
    ]).filter(([, n]) => n > 0),
    fetches: countFetch ? countFetchNames(loadTypescript(), source) : 0,
  };
}

/**
 * Scans `dist/*.mjs` of the extracted package at `root`: no forbidden thing, and at most FETCH_MAX fetch, in
 * FETCH_ALLOWED_IN only. A package without dist/*.mjs is not a problem of this scan (checkManifest finds a missing bin).
 */
export function checkDistSurface(root, options = {}) {
  const dir = join(root, 'dist');
  if (!existsSync(dir)) return [];
  const problems = [];
  for (const name of readdirSync(dir)
    .filter(n => n.endsWith('.mjs'))
    .sort())
    problems.push(
      ...checkBundle(name, readFileSync(join(dir, name), 'utf8'), options)
    );
  return problems;
}

/** The problems of one bundle. */
function checkBundle(name, source, options) {
  const where = `dist/${name}`;
  let surface;
  try {
    surface = distSurface(source, options);
  } catch (error) {
    return [`${where}: the fetch count could not be made: ${error.message}`];
  }
  const problems = surface.forbidden.map(
    ([label, n]) =>
      `${where}: ${label} appears ${n} time(s); the CLI must not use it`
  );
  const { fetches } = surface;
  if (name === FETCH_ALLOWED_IN) {
    if (fetches > FETCH_MAX)
      problems.push(
        `${where}: fetch appears ${fetches} time(s); at most ${FETCH_MAX} (the replay's own) is allowed`
      );
  } else if (fetches > 0) {
    problems.push(
      `${where}: fetch appears ${fetches} time(s); only ${FETCH_ALLOWED_IN} may fetch`
    );
  }
  return problems;
}

/** Starts each bin with --help in a clean environment; `bin` maps a command name to its path inside `root`. */
export function checkBins(root, bin, cwd) {
  const problems = [];
  for (const [name, target] of Object.entries(bin)) {
    const r = spawnSync(process.execPath, [join(root, target), '--help'], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      env: { PATH: process.env.PATH ?? '', HOME: cwd, LC_ALL: 'C' },
    });
    const okCodes = USAGE_ERROR_OK.has(name) ? [0, 2] : [0];
    if (r.error || !okCodes.includes(r.status ?? -1))
      problems.push(
        `bin ${name} does not start (exit ${r.status ?? r.error?.message})`
      );
    else if (BROKEN.test(`${r.stdout}${r.stderr}`))
      problems.push(`bin ${name} fails to load a module`);
  }
  return problems;
}

/** @returns {string[]} the problems found (empty when the tarball is fine) */
export function checkTarball(tgz, { run = true, ...distOptions } = {}) {
  const { entries, problems } = listEntries(tgz);
  if (problems.length > 0) return problems;
  const dir = mkdtempSync(join(tmpdir(), 'cli-tarball-'));
  try {
    execFileSync('tar', ['-xzf', tgz, '-C', dir], { stdio: 'pipe' });
    const root = join(dir, 'package');
    const out = [
      ...checkShapes(entries.filter(e => e.type === '-').map(e => e.path)),
    ];
    const manifest = checkManifest(root);
    out.push(
      ...manifest.problems,
      ...checkLicenses(root),
      ...checkIncidents(root),
      ...checkDistSurface(root, distOptions)
    );
    if (run) out.push(...checkBins(root, manifest.bin, dir));
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const countFetch = !args.includes('--no-fetch-count');
  const paths = args.filter(a => a !== '--no-fetch-count');
  if (paths.length !== 1 || paths[0].startsWith('-')) {
    console.error(
      'usage: node scripts/check-cli-tarball.mjs [--no-fetch-count] <package.tgz>'
    );
    process.exit(2);
  }
  const problems = checkTarball(paths[0], { countFetch });
  for (const p of problems) console.error(`check-cli-tarball: ${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(
    countFetch
      ? 'check-cli-tarball: ok'
      : 'check-cli-tarball: ok (the fetch count was left out: --no-fetch-count)'
  );
}
