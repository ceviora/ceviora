// Lockfile reading for `ceviora check` (ADR-0023, ADR-0032). No dependencies: this file runs in CI next to the secrets
// that compromised packages try to steal, so it must not pull in packages of its own.
//
// Only what the server needs is extracted: {ecosystem, name, version, direct, dev} for packages resolved from the public
// npm registry, PyPI or crates.io, and which direct ones the others come from (`paths`, for display). Git, tarball, local and private-registry packages are counted but never sent.
// uv.lock and poetry.lock are TOML: a strict reader of the subset those tools write is at the end of this file (the
// CLI runs from a copy of ceviora-check.mjs and the lib/ modules it imports, with no dependency; ADR-0032 section 6).
//
// Fail closed: a lockfile format that is not understood, or entries that cannot be read, raise an error instead of
// quietly producing fewer components (a check of nothing must never look like a clean result).

import { graphOf, withOrigins } from './origins.mjs';

/** Registries that serve the public npm packages under the same names. More can be declared with --registry-mirror. */
export const PUBLIC_REGISTRIES = [
  'https://registry.npmjs.org/',
  'https://registry.yarnpkg.com/',
];

// Same shapes as app/lib/supply-chain/contract.ts: anything else is not sent
export const NAME = /^(@[a-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/;
export const VERSION = /^[0-9A-Za-z.+_-]+$/;

export class LockfileError extends Error {}

export const normalizeRegistry = url => url.replace(/\/?$/, '/');

export function publicRegistries(options) {
  return [
    ...PUBLIC_REGISTRIES,
    ...(options.registryMirrors ?? []).map(normalizeRegistry),
  ];
}

/** What an encoded part of a URL stands for; null when the encoding is broken. */
export function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/**
 * The package a registry tarball URL really serves: `https://registry.npmjs.org/@scope/name/-/name-1.0.0.tgz` ->
 * `@scope/name`. Null when the URL is not a tarball of one of the given registries.
 */
export function packageFromTarballUrl(url, registries) {
  // Compare normalized URLs: `https://registry.npmjs.org:443/...` is the same registry
  let normalized;
  try {
    normalized = new URL(url).href;
  } catch {
    return null;
  }
  const registry = registries
    .map(r => new URL(r).href)
    .find(r => normalized.startsWith(r));
  url = normalized;
  if (!registry) return null;
  const path = url.slice(registry.length);
  const marker = path.indexOf('/-/');
  if (marker <= 0) return null;
  const name = decoded(path.slice(0, marker));
  return name !== null && NAME.test(name) ? name : null;
}

/**
 * `anyRegistry` (ceviora-replay): the package a tarball URL of ANY host serves, for a mirror or proxy the caller cannot
 * list: `https://nexus.corp/repository/npm/@scope/name/-/name-1.0.0.tgz` -> `@scope/name`. Null for anything else.
 */
export function packageFromAnyTarballUrl(url) {
  let path;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      return null;
    path = parsed.pathname;
  } catch {
    return null;
  }
  const marker = path.indexOf('/-/');
  if (marker <= 0) return null;
  const parts = path
    .slice(0, marker)
    .split('/')
    .filter(Boolean)
    .map(part => decoded(part) ?? '');
  const last = parts.at(-1);
  const scoped =
    parts.length > 1 && parts.at(-2).startsWith('@')
      ? `${parts.at(-2)}/${last}`
      : last;
  return scoped && NAME.test(scoped) ? scoped : null;
}

/** The file name of a tarball URL, without the name of the package and `.tgz`: `1.0.0`. Null when it has another form. */
function tarballVersion(url, name) {
  const file = decoded(new URL(url).pathname.split('/').at(-1)) ?? '';
  const base = name.slice(name.indexOf('/') + 1);
  return file.endsWith('.tgz') &&
    (file.startsWith(`${base}-`) || file.startsWith(`${base}@`))
    ? file.slice(base.length + 1, -'.tgz'.length)
    : null;
}

/**
 * Whether a registry tarball is the one of a version. Some old packages leave a dash out: `express-3.0.0rc3.tgz` is
 * 3.0.0-rc3 (only before a letter: 4.17.21 must not pass for 4.17.2-1). Others keep the zeros the registry drops:
 * `esprima-fb-3001.0001.0000-dev.tgz` is 3001.1.0-dev.
 */
export function isTarballOf(url, name, version) {
  const served = tarballVersion(url, name)?.replace(/^\d+\.\d+\.\d+/, numbers =>
    numbers.replace(/(^|\.)0+(?=\d)/g, '$1')
  );
  return (
    served === version ||
    served === version.replace(/^(\d+\.\d+\.\d+)-(?=[A-Za-z])/, '$1')
  );
}

/**
 * An error when a tarball URL is plainly of another version than the entry says: the lockfile would install something
 * else than it shows. A file name that has no version in it says nothing, but one that is still encoded after it is
 * decoded once hides it: a registry decodes it again (`a-%2531.0.0.tgz` is a-1.0.0.tgz).
 */
function checkTarballVersion(url, name, version) {
  if (decoded(new URL(url).pathname.split('/').at(-1))?.includes('%') !== false)
    throw new LockfileError(
      `an entry of ${name} resolves to a tarball whose name cannot be read`
    );
  if (
    /^\d+\.\d+\.\d+/.test(tarballVersion(url, name) ?? '') &&
    !isTarballOf(url, name, version)
  )
    throw new LockfileError(
      `an entry of ${name} resolves to the tarball of another version than it says`
    );
}

const servedBy = (url, registries, options) =>
  packageFromTarballUrl(url, registries) ??
  (options.anyRegistry ? packageFromAnyTarballUrl(url) : null);

/** Splits `name@version` where the name may itself start with `@scope/`, and the version be a URL with an `@` in it. */
function splitNameVersion(spec) {
  const at = spec.indexOf('@', 1);
  if (at <= 0) return null;
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

/** The text before the first `mark`, or all of it. (Not a regular expression: `/#.*$/` takes quadratic time.) */
export function before(text, mark) {
  const at = text.indexOf(mark);
  return at < 0 ? text : text.slice(0, at);
}

/** Removes pnpm's peer-dependency suffix: `2.2.10(react@19.3.1)` -> `2.2.10`. */
const stripPeers = version => before(version, '(');

const unquote = value => value.replace(/^(['"])(.*)\1$/, '$2');

function scopeOf(name) {
  return name.startsWith('@') ? name.slice(0, name.indexOf('/')) : null;
}

/**
 * Registry settings from .npmrc content: scope-to-registry lines (`@corp:registry=...`) and the default `registry=`.
 * Nothing else is read: .npmrc also holds auth tokens, which must never be parsed, logged or sent.
 */
export function registriesFromNpmrc(content) {
  const scopes = new Map();
  let defaultRegistry = null;
  for (const line of content.split(/\r?\n/)) {
    const scoped = /^\s*(@[a-z0-9][\w.-]*)\s*:\s*registry\s*=\s*(\S+)/i.exec(
      line
    );
    if (scoped) {
      scopes.set(scoped[1].toLowerCase(), normalizeRegistry(scoped[2]));
      continue;
    }
    const plain = /^\s*registry\s*=\s*(\S+)/i.exec(line);
    if (plain) defaultRegistry = normalizeRegistry(plain[1]);
  }
  return { scopes, defaultRegistry };
}

/** Scopes mapped to a registry that is not public (their packages are never sent). */
export function privateScopesFromNpmrc(content, registryMirrors = []) {
  const registries = publicRegistries({ registryMirrors });
  const { scopes } = registriesFromNpmrc(content);
  return new Set(
    [...scopes]
      .filter(([, url]) => !registries.includes(url))
      .map(([scope]) => scope)
  );
}

export function emptySkipped() {
  return {
    git: 0,
    tarball: 0,
    local: 0,
    privateRegistry: 0,
    excludedScope: 0,
    invalid: 0,
  };
}

export function finish(found, skipped, options) {
  const excludeScopes = new Set(
    [...(options.excludeScopes ?? [])].map(s => s.toLowerCase())
  );
  const components = [];
  for (const component of found.values()) {
    const scope = scopeOf(component.name);
    if (scope && excludeScopes.has(scope.toLowerCase())) {
      skipped.excludedScope += 1;
      continue;
    }
    if (
      !NAME.test(component.name) ||
      component.name.length > 214 ||
      !VERSION.test(component.version) ||
      component.version.length > 256
    ) {
      skipped.invalid += 1; // never sent: an entry that is not a registry package name and version
      continue;
    }
    components.push(component);
  }
  components.sort(compareComponents);
  return { components, skipped };
}

const compareComponents = (a, b) =>
  a.name < b.name
    ? -1
    : a.name > b.name
      ? 1
      : a.version < b.version
        ? -1
        : a.version > b.version
          ? 1
          : 0;

export function add(found, name, version, flags = {}, ecosystem = 'npm') {
  const key = `${name}@${version}`;
  const existing = found.get(key);
  if (existing) {
    existing.direct ||= flags.direct === true;
    existing.dev &&= flags.dev === true;
    return existing;
  }
  const component = {
    ecosystem,
    name,
    version,
    direct: flags.direct === true,
    dev: flags.dev === true,
  };
  found.set(key, component);
  return component;
}

/**
 * The entry a dependency of a pnpm-lock.yaml is, `name@version` with the peers it has: the value is a version, or for an
 * alias the package itself (`realname@version` in v9, `/realname@version` in v6). Null for a package of the workspace,
 * which has no entry.
 */
function pnpmEntry(depName, value) {
  if (/^(link|workspace):/.test(value)) return null;
  return /^\/?(?:@[^@/(:]+\/)?[^@/(:]+@/.test(value)
    ? value.replace(/^\//, '')
    : `${depName}@${value}`;
}

/** The most entries the graph of a pnpm-lock.yaml is worked out for: far above what a check takes. */
const PNPM_MAX_NODES = 100_000;

/**
 * The graph of a pnpm-lock.yaml for `originsOf`, read apart from the packages: v9 keeps it in `snapshots`, v6 in
 * `packages`. Copies of a version that differ in their peers are nodes of their own (they can depend on different
 * things). Null when a dependency names no entry, or a line is not as pnpm writes it: the packages are checked all the
 * same, and nothing is said about where they come from.
 */
function pnpmNodes(content, componentOf, directEntries) {
  const next = new Map();
  let inGraph = false;
  let own = null;
  let inDependencies = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inGraph = /^(?:packages|snapshots):/.test(line);
      own = null;
      continue;
    }
    if (!inGraph || line.trim() === '') continue;
    if (/^ {2}\S/.test(line)) {
      // (a key of more than 1,024 characters is written as `? key` and `: value`)
      const entry = /^ {2}([^\s?:].*):(?: \{\})?$/.exec(line);
      if (!entry || next.size > PNPM_MAX_NODES) return null;
      const key = unquote(entry[1]).replace(/^\//, '');
      own = next.get(key) ?? [];
      next.set(key, own);
      inDependencies = false;
      continue;
    }
    if (/^ {4}\S/.test(line)) {
      inDependencies = /^ {4}(?:dependencies|optionalDependencies):$/.test(
        line
      );
      continue;
    }
    if (!inDependencies) continue;
    const dependency = /^ {6}(\S+): (\S+)$/.exec(line);
    if (!own || !dependency) return null;
    const target = pnpmEntry(unquote(dependency[1]), unquote(dependency[2]));
    if (target) own.push(target);
  }
  return graphOf(
    [...next.keys()],
    key => ({
      component: componentOf.get(stripPeers(key)),
      direct: directEntries.has(key),
    }),
    key => next.get(key)
  );
}

/**
 * pnpm-lock.yaml (lockfile v6 and v9 only). Package names come from the `packages:` section, which always holds the
 * real package name, so an alias (`"lodash": "npm:evil@1.0.0"`) is reported as `evil@1.0.0`.
 */
export function parsePnpmLock(content, options = {}) {
  const versionLine = /^lockfileVersion:\s*['"]?([\d.]+)['"]?\s*$/m.exec(
    content
  );
  if (!versionLine || !/^(6|9)(\.\d+)?$/.test(versionLine[1])) {
    throw new LockfileError(
      `unsupported pnpm lockfile version ${versionLine ? versionLine[1] : '(missing)'} (6.x and 9.x are supported)`
    );
  }
  const registries = publicRegistries(options);
  const skipped = emptySkipped();
  const found = new Map();
  const componentOf = new Map(); // `name@version` as the lockfile has it -> what is sent of it
  const directDeps = new Map(); // `name@version` -> { dev }
  const directEntries = new Set(); // the same with their peers
  let unreadable = 0;
  let packageLines = 0;
  const seen = new Set(); // every package entry read, whether it is sent or not

  let section = null;
  let importerDepKind = null; // dependencies | devDependencies | optionalDependencies
  let importerDep = null;
  let depIndent = 6; // v9 importers: 6, v6 single-project top-level sections: 2
  let currentPackage = null;
  let inBlockResolution = false;

  const recordDirect = (depName, value) => {
    const entry = pnpmEntry(depName, value);
    if (entry === null) return; // packages of the workspace are never sent
    directEntries.add(entry);
    const key = stripPeers(entry);
    const dev = importerDepKind === 'devDependencies';
    const previous = directDeps.get(key);
    directDeps.set(key, { dev: previous ? previous.dev && dev : dev });
  };

  const flushPackage = () => {
    if (!currentPackage) return;
    const { name, version, own, resolution } = currentPackage;
    currentPackage = null;
    const key = `${name}@${version}`;
    seen.add(key);
    const tarball = /tarball:\s*['"]?([^,'"}\s]+)/.exec(resolution);
    if (tarball) {
      const served = servedBy(tarball[1], registries, options);
      if (served === null) {
        skipped.tarball += 1;
        return;
      }
      // A registry tarball must be the package the key names; anything else is a lockfile hiding what it installs
      if (served !== name)
        throw new LockfileError(
          `${name}@${version} resolves to a tarball of ${served}`
        );
      // One that is asked for by its URL has the URL for a version, and the version on a line of its own
      const byUrl = /^https?:/.test(version);
      const installed = byUrl ? (own ?? version) : version;
      if (!byUrl || own) checkTarballVersion(tarball[1], name, installed);
      componentOf.set(key, add(found, name, installed));
    } else if (/type:\s*git|repo:|commit:/.test(resolution)) skipped.git += 1;
    else if (/directory:/.test(resolution)) skipped.local += 1;
    else if (/integrity:/.test(resolution))
      componentOf.set(key, add(found, name, version));
    else unreadable += 1;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;

    const top = /^([A-Za-z]\w*):(.*)$/.exec(line);
    if (top) {
      // `packages: {...}` (flow style) hides entries from a line reader; pnpm never writes it
      if (top[1] === 'packages' && top[2].trim() !== '')
        throw new LockfileError(
          'the packages section is not in the format pnpm writes'
        );
      flushPackage();
      inBlockResolution = false;
      section = top[1];
      // v6 single-project lockfiles keep the root dependencies at the top level
      importerDepKind = [
        'dependencies',
        'devDependencies',
        'optionalDependencies',
      ].includes(section)
        ? section
        : null;
      depIndent = importerDepKind ? 2 : 6;
      importerDep = null;
      continue;
    }

    if (
      section === 'importers' ||
      (importerDepKind && section === importerDepKind)
    ) {
      if (section === 'importers') {
        const kind =
          /^ {4}(dependencies|devDependencies|optionalDependencies):$/.exec(
            line
          );
        if (kind) {
          importerDepKind = kind[1];
          continue;
        }
        if (/^ {2}\S/.test(line)) {
          importerDepKind = null;
          continue;
        }
      }
      const pad = ' '.repeat(depIndent);
      const dep = new RegExp(`^${pad}(\\S.*):\\s*(\\S.*)?$`).exec(line);
      if (dep && importerDepKind) {
        importerDep = unquote(dep[1]);
        if (dep[2]) recordDirect(importerDep, unquote(dep[2])); // v6 short form `name: 1.2.3`
        continue;
      }
      const version = new RegExp(`^${pad}  version:\\s*(.+)$`).exec(line);
      if (version && importerDep && importerDepKind)
        recordDirect(importerDep, unquote(version[1]));
      continue;
    }

    if (section === 'packages') {
      const entry = /^ {2}(\S.*):$/.exec(line);
      if (entry) {
        flushPackage();
        inBlockResolution = false;
        packageLines += 1;
        const spec = unquote(entry[1]).replace(/^\//, '');
        const parsed = splitNameVersion(stripPeers(spec));
        if (!parsed) unreadable += 1;
        currentPackage = parsed ? { ...parsed, resolution: '' } : null;
        continue;
      }
      if (/^ {2}\S/.test(line)) {
        unreadable += 1; // an entry not written as `  name@version:` (e.g. a one-line flow mapping) is not skipped quietly
        continue;
      }
      if (/^ {1}\S|^ {3}\S/.test(line)) {
        unreadable += 1; // indentation the format does not use
        continue;
      }
      const resolution = /^ {4}resolution:\s*(.*)$/.exec(line);
      if (resolution && currentPackage) {
        currentPackage.resolution = resolution[1];
        inBlockResolution = resolution[1] === '';
        continue;
      }
      if (inBlockResolution && currentPackage && /^ {6}\S/.test(line)) {
        currentPackage.resolution += ` ${line.trim()}`; // block style: one key per line
        continue;
      }
      if (/^ {4}\S/.test(line)) {
        inBlockResolution = false;
        const own = /^ {4}version:\s*(\S+)$/.exec(line);
        if (own && currentPackage) currentPackage.own = unquote(own[1]);
      }
    }
  }
  flushPackage();

  if (unreadable > 0)
    throw new LockfileError(
      `${unreadable} lockfile entr${unreadable === 1 ? 'y' : 'ies'} could not be read`
    );
  if (
    packageLines === 0 &&
    /^packages:/m.test(content) &&
    /^ +\S/m.test(content.slice(content.search(/^packages:/m)))
  ) {
    throw new LockfileError('the packages section could not be read');
  }

  // A direct dependency must have a package entry: one that does not was hidden from this reader (a local one is not sent)
  const missing = [...directDeps.keys()].filter(
    key => !seen.has(key) && !/^.[^@]*@file:/.test(key)
  );
  if (missing.length > 0) {
    throw new LockfileError(
      `${missing.length} direct dependenc${missing.length === 1 ? 'y has' : 'ies have'} no package entry (${missing.slice(0, 3).join(', ')})`
    );
  }

  for (const [key, flags] of directDeps) {
    const component = componentOf.get(key);
    if (component) {
      // (one version can be asked for in two ways, by its version and by the URL of its tarball)
      component.dev = flags.dev && (component.dev || !component.direct);
      component.direct = true;
    }
  }
  return withOrigins(finish(found, skipped, options), () =>
    directDeps.size > 0 ? pnpmNodes(content, componentOf, directEntries) : null
  );
}

/** Directories below each other in a path of a package-lock.json. npm nests a few packages, two or three each. */
const NPM_MAX_DEPTH = 100;

/**
 * Finds what `name` is for the package at a path of a package-lock.json, as Node does: from its own node_modules up to
 * the root's. `npmResolver(packages)(from)(name)` is the path of the entry, or undefined when there is none; only the
 * directories that have a node_modules are looked at. Null instead of the finder for a path that is nested too deep.
 */
function npmResolver(packages) {
  const modules = new Map(); // directory -> name -> path
  for (const path of Object.keys(packages)) {
    const [, dir = '', name] =
      /^(?:([^]*)\/)?node_modules\/([^]+)$/.exec(path) ?? [];
    if (name === undefined) continue;
    if (!modules.has(dir)) modules.set(dir, new Map());
    modules.get(dir).set(name, path);
  }
  return from => {
    if (from.split('/', NPM_MAX_DEPTH + 1).length > NPM_MAX_DEPTH) return null;
    const above = [];
    for (
      let dir = from;
      ;
      dir = dir.slice(0, Math.max(dir.lastIndexOf('/'), 0))
    ) {
      if (modules.has(dir)) above.push(modules.get(dir));
      if (dir === '') break;
    }
    return name => above.find(names => names.has(name))?.get(name);
  };
}

const keysOf = value =>
  value && typeof value === 'object' ? Object.keys(value) : [];

/** What a package of the project itself asks for. npm installs its peers too; an optional one may have no entry. */
const projectAsksFor = entry => [
  ...keysOf(entry?.dependencies),
  ...keysOf(entry?.optionalDependencies),
  ...keysOf(entry?.devDependencies),
  ...keysOf(entry?.peerDependencies),
];

/**
 * The entries the workspace members of a package-lock.json ask for (ADR-0033 section 1). A member is an entry outside
 * every node_modules.
 */
function workspaceDirectPaths(packages, resolver) {
  const direct = new Set();
  for (const [member, entry] of Object.entries(packages)) {
    if (member === '' || /(^|\/)node_modules\//.test(member)) continue;
    const find = resolver(member);
    if (!find)
      throw new LockfileError('a workspace package is nested too deep');
    for (const name of projectAsksFor(entry)) direct.add(find(name));
  }
  return direct;
}

/**
 * The entries a package of a package-lock.json asks for, `{target, optionalPeer}`, or null when one of them has no entry
 * and should. An optional dependency, a peer and what comes inside the tarball of the package (`bundleDependencies`) may
 * have none.
 */
function npmAsks(entry, find) {
  const optionalDependencies = keysOf(entry?.optionalDependencies);
  const peers = keysOf(entry?.peerDependencies);
  const asked = new Set([
    ...keysOf(entry?.dependencies),
    ...optionalDependencies,
  ]);
  const meta = entry?.peerDependenciesMeta;
  const isOptionalPeer = name =>
    meta && Object.hasOwn(meta, name) && meta[name]?.optional === true;
  const mayBeMissing = new Set([
    ...optionalDependencies,
    ...peers,
    ...(Array.isArray(entry?.bundleDependencies)
      ? entry.bundleDependencies
      : []),
  ]);
  const own = [];
  for (const name of new Set([...asked, ...peers])) {
    const target = find(name);
    if (target)
      own.push({
        target,
        optionalPeer: !asked.has(name) && isOptionalPeer(name),
      });
    else if (!mayBeMissing.has(name)) return null;
  }
  return own;
}

/**
 * The graph of a package-lock.json for `originsOf`, or null when a dependency has no entry (`npmAsks`). A peer that has
 * one is there because of the package that asks for it. An optional peer is so only when nothing else asks for the entry: npm
 * does not install one, but keeps one that is there, and marks it `peer` and `optional`.
 */
function npmNodes(packages, resolver, componentOf, directPaths) {
  const paths = Object.keys(packages).filter(path =>
    /(^|\/)node_modules\//.test(path)
  );
  const asks = new Map(); // path -> what it depends on
  for (const path of paths) {
    const find = resolver(path);
    const own = find && npmAsks(packages[path], find);
    if (!own) return null;
    asks.set(path, own);
  }
  // What is there without any optional peer. One that is kept for a peer can be asked for by what it brought itself
  const askedFor = new Set();
  const open = paths.filter(path => directPaths.has(path));
  while (open.length > 0)
    for (const { target, optionalPeer } of asks.get(open.pop()))
      if (!optionalPeer && !askedFor.has(target)) {
        askedFor.add(target);
        open.push(target);
      }
  const keptForPeers = path =>
    packages[path]?.peer === true &&
    packages[path].optional === true &&
    !askedFor.has(path);
  return graphOf(
    paths,
    path => ({
      component: componentOf.get(path),
      direct: directPaths.has(path),
    }),
    path =>
      asks
        .get(path)
        .filter(ask => !ask.optionalPeer || keptForPeers(ask.target))
        .map(ask => ask.target)
  );
}

/** package-lock.json (lockfileVersion 2 and 3, the `packages` map). */
export function parsePackageLock(content, options = {}) {
  let lock;
  try {
    lock = JSON.parse(content);
  } catch {
    // The parser's message quotes the input; a lockfile symlinked to another file must not leak into CI logs
    throw new LockfileError('package-lock.json is not valid JSON');
  }
  if (
    !lock ||
    typeof lock !== 'object' ||
    !lock.packages ||
    typeof lock.packages !== 'object'
  ) {
    throw new LockfileError(
      'package-lock.json without a "packages" map (lockfileVersion 1 is not supported)'
    );
  }
  const registries = publicRegistries(options);
  const skipped = emptySkipped();
  const found = new Map();

  const root = lock.packages[''] ?? {};
  const resolver = npmResolver(lock.packages);
  const directPaths = workspaceDirectPaths(lock.packages, resolver);
  for (const name of projectAsksFor(root))
    directPaths.add(`node_modules/${name}`);
  const componentOf = new Map();

  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path.startsWith('node_modules/') && !path.includes('/node_modules/'))
      continue; // root and workspaces
    if (!entry || typeof entry !== 'object') continue;
    if (entry.link === true) {
      skipped.local += 1;
      continue;
    }
    const installedAs = path.slice(
      path.lastIndexOf('node_modules/') + 'node_modules/'.length
    );
    const version = entry.version;
    if (typeof version !== 'string') {
      skipped.invalid += 1;
      continue;
    }
    const resolved = typeof entry.resolved === 'string' ? entry.resolved : '';
    let name = typeof entry.name === 'string' ? entry.name : installedAs; // `name` holds the real name of an alias
    if (resolved) {
      const served = servedBy(resolved, registries, options);
      if (served === null) {
        if (/^git(\+|:)|^github:/.test(resolved)) skipped.git += 1;
        else if (/^file:/.test(resolved)) skipped.local += 1;
        else if (!/^https?:\/\//.test(resolved)) skipped.local += 1;
        else if (/\/-\/[^/]+\.tgz$/.test(resolved))
          skipped.privateRegistry += 1;
        else skipped.tarball += 1;
        continue;
      }
      // What npm installs is what `resolved` serves; a `name` that says otherwise is not believed
      name = served;
      checkTarballVersion(resolved, name, version);
    } else if (options.privateDefaultRegistry) {
      // npm takes an entry without `resolved` from the default registry
      skipped.privateRegistry += 1;
      continue;
    }
    componentOf.set(
      path,
      add(found, name, version, {
        direct: directPaths.has(path),
        dev: entry.dev === true,
      })
    );
  }
  return withOrigins(finish(found, skipped, options), () =>
    npmNodes(lock.packages, resolver, componentOf, directPaths)
  );
}

const YARN_LOCAL = /^(?:(?:file|link|portal|exec):|\.{0,2}\/|~\/)/;
const YARN_URL = /^https?:/;
const YARN_GIT =
  /^(git|ssh:|gist:|github:|gitlab:|bitbucket:|[\w.-]+\/[\w.-]+(#|$))/;

/**
 * What an entry of a yarn.lock is, for ceviora-replay: its descriptors, except where `resolutions` of yarn 1 put something
 * else in place of the package the header names. Then the tarball says which package it is (`resolved`, which berry does
 * not write), and when it says none the entry is the directory, tarball or repository that one of its descriptors names.
 */
function yarnReplaySpecs({ specs, resolved }) {
  const name = resolved && packageFromAnyTarballUrl(resolved);
  // (one that is only asked for by a URL is counted as a tarball)
  if (name && !specs.every(s => YARN_URL.test(s.range)))
    return [{ name, range: '' }];
  const own = specs.find(s =>
    [YARN_LOCAL, YARN_GIT, YARN_URL].some(kind => kind.test(s.range))
  );
  return own ? [own] : specs;
}

/**
 * yarn.lock, classic (v1) and berry, for ceviora-replay (a check reads it with yarn-lockfile.mjs). Entries are `"name@range", name@range:` headers followed by a `version` line. An
 * alias (`foo@npm:bar@1`) is the real package; a git, tarball or local range is counted in `skipped`, never guessed.
 */
export function parseYarnLock(content, options = {}) {
  const skipped = emptySkipped();
  const found = new Map();
  let entry = null; // {specs, version, resolved}
  const flush = () => {
    if (entry?.version)
      for (const { name, range } of yarnReplaySpecs(entry)) {
        if (YARN_LOCAL.test(range)) skipped.local += 1;
        else if (YARN_GIT.test(range)) skipped.git += 1;
        else if (YARN_URL.test(range)) skipped.tarball += 1;
        else add(found, name, entry.version);
      }
    entry = null;
  };
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    // berry writes a header of more than 1,024 characters as `? "..."`, with the colon on a line of its own
    if (line.startsWith('? ') && lines[i + 1] === ':') {
      line = `${line.slice(2)}:`;
      i += 1;
    }
    if (/^[^\s#]/.test(line) && line.endsWith(':')) {
      flush();
      const specs = [];
      for (const raw of line.slice(0, -1).split(',')) {
        // berry quotes the whole multi-range header once ("a@npm:^1, a@npm:^2"), so a quote can sit on one side only
        const spec = raw.trim().replace(/^["']|["']$/g, '');
        const at = spec.indexOf('@', 1);
        if (at < 0) continue;
        const range = spec.slice(at + 1);
        if (range.startsWith('workspace:')) continue;
        const alias = /^npm:((?:@[^/@]+\/)?[^@]+)@/.exec(range);
        specs.push({ name: alias ? alias[1] : spec.slice(0, at), range });
      }
      entry = specs.length ? { specs } : null;
    } else if (entry) {
      const m = /^ {2}(version|resolved):?\s+"?([^"\s]+)"?\s*$/.exec(line);
      if (m) entry[m[1]] ??= m[2];
    }
  }
  flush();
  return finish(found, skipped, options);
}

// ---------------------------------------------------------------------------------------------------------------
// TOML: a strict subset (uv.lock and poetry.lock, ADR-0032 section "How the CLI reads them")
//
// What is accepted means what TOML 1.0 says it means; whatever a lock generator does not write is a LockfileError, and
// invalid TOML is never accepted. One recursive-descent pass builds a tree (tables are Maps, arrays are Arrays), and
// the lockfile readers check its shape afterwards. No regular expression runs over input of unbounded length except
// a character class with a sticky flag, so the time is linear. Error messages carry a line number and a fixed kind,
// never a character of the input (a lockfile symlinked to another file must not leak into CI logs).
// ---------------------------------------------------------------------------------------------------------------

const TOML_MAX_DEPTH = 16;
const TOML_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const TOML_LONE_CR = /\r(?!\n)/;
const TOML_INTEGER = /^[+-]?(?:0|[1-9][0-9]{0,14})$/;
const TOML_STRING_RUN = /[^"\\\n\r]*/y;
const TOML_LITERAL_RUN = /[^'\n\r]*/y;
const TOML_COMMENT_RUN = /[^\n]*/y;
const TOML_HEX = /^[0-9A-Fa-f]+$/;

// The characters that end a bare value: blank, line break, `,` `]` `}` and `#`
const isValueEnd = c =>
  c === 32 ||
  c === 9 ||
  c === 10 ||
  c === 13 ||
  c === 44 ||
  c === 93 ||
  c === 125 ||
  c === 35;

/**
 * Reads TOML into a tree: tables are Maps (a key such as `__proto__` is only a key), arrays are Arrays, scalars are
 * strings, integers (up to 15 digits) and booleans. Everything else raises LockfileError. `label` names the file in
 * messages.
 */
export function parseToml(text, label = 'the lockfile') {
  const n = text.length;
  let i = 0;
  const inlineTables = new WeakSet(); // closed: nothing can be added to them later
  const explicitTables = new WeakSet(); // opened by a `[header]`: a second header for it is a redefinition
  const tableArrays = new WeakSet(); // made by `[[header]]`

  const fail = kind => {
    let line = 1;
    for (
      let at = text.indexOf('\n');
      at !== -1 && at < i;
      at = text.indexOf('\n', at + 1)
    )
      line += 1;
    throw new LockfileError(
      `${label} is not TOML in the form its tool writes (line ${line}: ${kind})`
    );
  };

  if (text.charCodeAt(0) === 0xfeff) fail('byte order mark');
  i = text.search(TOML_CONTROL);
  if (i !== -1) fail('control character');
  i = text.search(TOML_LONE_CR);
  if (i !== -1) fail('carriage return without line feed');
  i = 0;

  const skipBlank = () => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c !== 32 && c !== 9) return;
      i += 1;
    }
  };
  const skipComment = () => {
    TOML_COMMENT_RUN.lastIndex = i;
    TOML_COMMENT_RUN.exec(text);
    i = TOML_COMMENT_RUN.lastIndex;
  };
  // Between the elements of an array: blanks, line breaks and comments (inside an inline table: blanks only)
  const skipFiller = inline => {
    for (;;) {
      skipBlank();
      if (inline || i >= n) return;
      const c = text.charCodeAt(i);
      if (c === 10) i += 1;
      else if (c === 13) i += 2;
      else if (c === 35) skipComment();
      else return;
    }
  };
  const endOfLine = () => {
    skipBlank();
    if (i < n && text.charCodeAt(i) === 35) skipComment();
    if (i >= n) return;
    const c = text.charCodeAt(i);
    if (c === 10) i += 1;
    else if (c === 13) i += 2;
    else fail('unexpected text after a value');
  };

  const parseEscape = () => {
    const c = text[i];
    i += 1;
    switch (c) {
      case 'b':
        return '\b';
      case 't':
        return '\t';
      case 'n':
        return '\n';
      case 'f':
        return '\f';
      case 'r':
        return '\r';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case 'u':
      case 'U': {
        const length = c === 'u' ? 4 : 8;
        const hex = text.slice(i, i + length);
        if (hex.length !== length || !TOML_HEX.test(hex)) fail('bad escape');
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
          fail('bad escape');
        i += length;
        return String.fromCodePoint(code);
      }
      default:
        i -= 1;
        return fail('bad escape');
    }
  };
  const parseBasicString = () => {
    if (text.startsWith('"""', i)) fail('multi-line string');
    i += 1;
    let out = '';
    for (;;) {
      const from = i;
      TOML_STRING_RUN.lastIndex = i;
      TOML_STRING_RUN.exec(text);
      i = TOML_STRING_RUN.lastIndex;
      out += text.slice(from, i);
      if (i >= n) fail('unterminated string');
      const c = text.charCodeAt(i);
      if (c === 34) {
        i += 1;
        return out;
      }
      if (c === 92) {
        i += 1;
        out += parseEscape();
        continue;
      }
      fail('unterminated string'); // a line break
    }
  };
  const parseLiteralString = () => {
    if (text.startsWith("'''", i)) fail('multi-line string');
    i += 1;
    const from = i;
    TOML_LITERAL_RUN.lastIndex = i;
    TOML_LITERAL_RUN.exec(text);
    i = TOML_LITERAL_RUN.lastIndex;
    if (i >= n || text.charCodeAt(i) !== 39) fail('unterminated string');
    const out = text.slice(from, i);
    i += 1;
    return out;
  };

  const isKeyChar = c =>
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 45;
  const parseKey = () => {
    const c = text.charCodeAt(i);
    if (c === 34) return parseBasicString();
    if (c === 39) return fail('literal-string key');
    const from = i;
    while (i < n && isKeyChar(text.charCodeAt(i))) i += 1;
    if (i === from) fail('bad key');
    return text.slice(from, i);
  };
  const expectEquals = () => {
    skipBlank();
    const c = text.charCodeAt(i);
    if (c === 46) fail('dotted key');
    if (c !== 61) fail('expected =');
    i += 1;
    skipBlank();
  };

  // `depth` counts the arrays and inline tables around the value
  const parseValue = (depth, inline) => {
    const c = text.charCodeAt(i);
    if (c === 34) return parseBasicString();
    if (c === 39) return parseLiteralString();
    if (c === 91 || c === 123) {
      if (depth >= TOML_MAX_DEPTH) fail('nesting too deep');
      return c === 91
        ? parseArray(depth + 1, inline)
        : parseInlineTable(depth + 1);
    }
    const from = i;
    while (i < n && !isValueEnd(text.charCodeAt(i))) i += 1;
    const token = text.slice(from, i);
    if (token === 'true') return true;
    if (token === 'false') return false;
    i = from;
    if (!TOML_INTEGER.test(token)) fail('unsupported value');
    i += token.length;
    return Number(token) || 0; // `-0` is 0
  };
  const parseArray = (depth, inline) => {
    i += 1;
    const items = [];
    for (;;) {
      skipFiller(inline);
      if (i >= n) fail('unterminated array');
      if (text.charCodeAt(i) === 93) {
        i += 1;
        return items;
      }
      items.push(parseValue(depth, inline));
      skipFiller(inline);
      const c = text.charCodeAt(i);
      if (c === 44) i += 1;
      else if (c === 93) {
        i += 1;
        return items;
      } else fail(i >= n ? 'unterminated array' : 'unexpected character');
    }
  };
  const parseInlineTable = depth => {
    i += 1;
    const table = new Map();
    inlineTables.add(table);
    skipBlank();
    if (text.charCodeAt(i) === 125) {
      i += 1;
      return table;
    }
    for (;;) {
      skipBlank();
      const key = parseKey();
      expectEquals();
      if (table.has(key)) fail('duplicate key');
      table.set(key, parseValue(depth, true));
      skipBlank();
      const c = text.charCodeAt(i);
      if (c === 44) i += 1;
      else if (c === 125) {
        i += 1;
        return table;
      } else
        fail(i >= n ? 'unterminated inline table' : 'unexpected character');
    }
  };

  const root = new Map();
  let current = root;

  // `[a.b]` / `[[a.b]]` up to and including the closing bracket(s): the keys, and whether it opens an array element
  const readHeaderKeys = () => {
    const isArray = text.charCodeAt(i + 1) === 91;
    i += isArray ? 2 : 1;
    const keys = [];
    for (;;) {
      skipBlank();
      keys.push(parseKey());
      skipBlank();
      const c = text.charCodeAt(i);
      if (c === 46) i += 1;
      else if (c === 93) break;
      else fail('bad table header');
    }
    if (keys.length > TOML_MAX_DEPTH) fail('nesting too deep');
    if (isArray) {
      if (text.charCodeAt(i + 1) !== 93) fail('bad table header');
      i += 2;
    } else i += 1;
    return { keys, isArray };
  };

  // The table a header names, made or reopened: the table the following key/value lines belong to
  const openTable = ({ keys, isArray }) => {
    let table = root;
    for (let k = 0; k < keys.length - 1; k++) {
      const next = table.get(keys[k]);
      if (next === undefined) {
        const made = new Map(); // implicit: a later `[header]` may still open it
        table.set(keys[k], made);
        table = made;
      } else if (next instanceof Map && !inlineTables.has(next)) table = next;
      else if (Array.isArray(next) && tableArrays.has(next) && next.length > 0)
        table = next[next.length - 1]; // a header below `[[a]]` belongs to its last element
      else fail('key used twice');
    }
    const last = keys[keys.length - 1];
    const existing = table.get(last);
    if (isArray) {
      const element = new Map();
      if (existing === undefined) {
        const made = [element];
        tableArrays.add(made);
        table.set(last, made);
      } else if (Array.isArray(existing) && tableArrays.has(existing))
        existing.push(element);
      else fail('key used twice');
      return element;
    }
    if (existing === undefined) {
      const made = new Map();
      explicitTables.add(made);
      table.set(last, made);
      return made;
    }
    if (
      existing instanceof Map &&
      !inlineTables.has(existing) &&
      !explicitTables.has(existing)
    ) {
      explicitTables.add(existing);
      return existing;
    }
    return fail('table redefined');
  };

  while (i < n) {
    skipBlank();
    if (i >= n) break;
    const c = text.charCodeAt(i);
    if (c === 10) i += 1;
    else if (c === 13) i += 2;
    else if (c === 35) skipComment();
    else if (c === 91) {
      current = openTable(readHeaderKeys());
      endOfLine();
    } else {
      const key = parseKey();
      expectEquals();
      if (current.has(key)) fail('duplicate key');
      current.set(key, parseValue(0, false));
      endOfLine();
    }
  }
  return root;
}

// ---------------------------------------------------------------------------------------------------------------
// PyPI: names, versions, indexes (uv.lock and poetry.lock)
// ---------------------------------------------------------------------------------------------------------------

// Same shapes as app/lib/supply-chain/ecosystems/pep503.ts and contract.ts (the CLI cannot import them; a test keeps
// the copies equal). The name is checked as written, BEFORE it is normalized: toLowerCase turns U+212A (Kelvin sign)
// into an ASCII `k`, which would let a name that is not a PEP 508 name pass as one.
const PEP508_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const PYPI_VERSION = /^[0-9A-Za-z.+_!-]+$/;
const MAX_PYPI_NAME = 512;
const MAX_PYPI_VERSION = 256;

/** PEP 503 form of a PEP 508 name; null for anything else (including a name that only looks like one). */
export function pypiName(raw) {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_PYPI_NAME ||
    !PEP508_NAME.test(raw)
  )
    return null;
  return raw.toLowerCase().replace(/[-_.]+/g, '-');
}

export const PYPI_INDEX = 'https://pypi.org/simple';
const PYPI_FILES_ORIGIN = 'https://files.pythonhosted.org';
const MAX_INDEX_URL = 2048; // longer is not an index of ours: counted as private, never parsed

/**
 * An index URL in the form two spellings of one index share: http(s) only, no credentials, query or fragment, host
 * and port normalized, no trailing slash, at most 2048 characters. Null when the URL is none of that.
 */
export function normalizeIndexUrl(url) {
  if (typeof url !== 'string' || url.length > MAX_INDEX_URL) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    return null;
  // Trailing slashes are cut by a loop: a regular expression for them is quadratic on a URL full of slashes
  let end = parsed.href.length;
  while (end > 0 && parsed.href.charCodeAt(end - 1) === 47) end -= 1;
  return parsed.href.slice(0, end);
}

/** Declared mirrors of PyPI (`--index-mirror`): normalized URL -> origin. */
function indexMirrors(options) {
  const mirrors = new Map();
  for (const raw of options.indexMirrors ?? []) {
    const normalized = normalizeIndexUrl(raw);
    if (normalized === null)
      throw new LockfileError(
        '--index-mirror must be an http(s) URL without credentials, query or fragment'
      );
    mirrors.set(normalized, new URL(normalized).origin);
  }
  return mirrors;
}

/** `{origins}` for a package index that serves PyPI under the same names (public or declared); else null. */
function servedIndex(url, mirrors) {
  const normalized = normalizeIndexUrl(url);
  if (normalized === PYPI_INDEX) return { origins: [PYPI_FILES_ORIGIN] };
  const mirror = normalized === null ? undefined : mirrors.get(normalized);
  return mirror === undefined ? null : { origins: [PYPI_FILES_ORIGIN, mirror] };
}

/**
 * Where the version starts in a distribution file name (`name_x-1.0-py3-none-any.whl`, `name-x-1.0.tar.gz`) whose
 * project name is `name`, or -1 when the file is not a file of that project.
 */
function fileVersionStart(file, name) {
  let p = 0;
  const parts = name.split('-');
  for (let k = 0; k < parts.length; k++) {
    if (k > 0) {
      const from = p;
      while (p < file.length && '-_.'.includes(file[p])) p += 1;
      if (p === from) return -1;
    }
    const part = parts[k];
    if (p + part.length > file.length) return -1;
    for (let q = 0; q < part.length; q++) {
      let c = file.charCodeAt(p + q);
      if (c >= 65 && c <= 90) c += 32; // ASCII only: no Unicode case folding
      if (c !== part.charCodeAt(q)) return -1;
    }
    p += part.length;
  }
  const digit = file.charCodeAt(p + 1);
  return file[p] === '-' && digit >= 48 && digit <= 57 ? p + 1 : -1;
}

// The PEP 440 version expression, copied from VERSION_RE in app/lib/supply-chain/ecosystems/pep440.ts (a test checks
// that the two are the same). Every quantifier is over a disjoint class, so the match is linear.
const PEP440_VERSION =
  /^v?(?:(?:([0-9]+)!)?([0-9]+(?:\.[0-9]+)*)([-_.]?(alpha|a|beta|b|preview|pre|c|rc)[-_.]?([0-9]+)?)?((?:-([0-9]+))|(?:[-_.]?(post|rev|r)[-_.]?([0-9]+)?))?([-_.]?(dev)[-_.]?([0-9]+)?)?)(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i;
const PRE_SPELLINGS = {
  alpha: 'a',
  a: 'a',
  beta: 'b',
  b: 'b',
  c: 'rc',
  pre: 'rc',
  preview: 'rc',
  rc: 'rc',
};
const pep440Number = digits => (digits ?? '0').replace(/^0+(?=\d)/, '');

/**
 * The public part of a PEP 440 version in one spelling (`v1.00.0-RC.1` and `1rc1` are both `1rc1`), or null when the
 * text is not a version. The epoch, the release without its trailing zero parts, pre, post and dev are compared; the
 * local part (`+cpu`) is not, as the server matches a version by its public part.
 */
function publicVersion(text) {
  const m = text.length > 256 ? null : PEP440_VERSION.exec(text);
  if (m === null) return null;
  const release = m[2].split('.').map(pep440Number);
  while (release.length > 1 && release[release.length - 1] === '0')
    release.pop();
  let out = `${pep440Number(m[1])}!${release.join('.')}`;
  if (m[3] !== undefined)
    out += `${PRE_SPELLINGS[m[4].toLowerCase()]}${pep440Number(m[5])}`;
  if (m[6] !== undefined) out += `.post${pep440Number(m[7] ?? m[9])}`;
  if (m[10] !== undefined) out += `.dev${pep440Number(m[12])}`;
  return out;
}

const DISTRIBUTION_FILE_NAME = /^[A-Za-z0-9._!+-]+$/;

// The source distribution extensions uv reads (its SourceDistExtension)
const SDIST_SUFFIXES = [
  '.tar.gz',
  '.zip',
  '.tar.bz2',
  '.tar.xz',
  '.tar.zst',
  '.tar.lz',
  '.tar.lzma',
  '.tgz',
  '.tbz',
  '.txz',
  '.tlz',
  '.tar',
];

/**
 * The version in a distribution file name, from where the version starts: up to the next `-` in a wheel (PEP 427
 * escapes `-` in a version), the whole rest before the extension in an sdist. Null for another kind of file, and for
 * an sdist whose rest has a `-`: the old post spelling (`1.0-1`) cannot be told from a name part or a second version.
 */
function fileVersion(rest) {
  if (rest.endsWith('.whl')) {
    const end = rest.indexOf('-');
    return end < 0 ? null : rest.slice(0, end);
  }
  const suffix = SDIST_SUFFIXES.find(ending =>
    rest.toLowerCase().endsWith(ending)
  );
  if (suffix === undefined) return null;
  const version = rest.slice(0, rest.length - suffix.length);
  return version.includes('-') ? null : version;
}

/**
 * Whether the rest of a file name, from where the version starts, is a file of the lock's version `lockVersion`,
 * whose public part is `wanted` (null when the lock's version is not a PEP 440 version: no file is then its file).
 */
function isFileOfVersion(rest, lockVersion, wanted) {
  if (wanted === null) return false;
  const version = fileVersion(rest);
  if (version === null) return false;
  // The same text is the same version (uv names the lock's version after the file); only another spelling is parsed
  return version === lockVersion || publicVersion(version) === wanted;
}

function addPypi(found, skipped, name, version, flags) {
  if (
    name === null ||
    typeof version !== 'string' ||
    version.length > MAX_PYPI_VERSION ||
    !PYPI_VERSION.test(version)
  ) {
    skipped.invalid += 1; // never sent: not a PyPI project name and version
    return undefined;
  }
  return add(found, name, version, flags, 'pypi');
}

function finishPypi(found, skipped) {
  const components = [...found.values()];
  components.sort(compareComponents);
  return { components, skipped };
}

// ---------------------------------------------------------------------------------------------------------------
// uv.lock
// ---------------------------------------------------------------------------------------------------------------

// Where a uv package comes from -> what `skipped` counts it as (a `registry` is decided by its URL)
const UV_SKIPPED_AS = {
  git: 'git',
  url: 'tarball',
  path: 'local',
  directory: 'local',
  editable: 'local',
  virtual: 'local',
};
const UV_SOURCE_KINDS = ['registry', ...Object.keys(UV_SKIPPED_AS)];

/** The one kind and value of a package source (`{ registry = ".." }`), and what may come with it. */
function uvSourceOf(source, fail) {
  if (!(source instanceof Map)) fail('a package source is not a table');
  const kinds = [...source.keys()].filter(key => UV_SOURCE_KINDS.includes(key));
  if (kinds.length !== 1) fail('a package source must name exactly one kind');
  const kind = kinds[0];
  const where = source.get(kind);
  if (typeof where !== 'string') fail('a package source is not a string');
  const extra = source.size - 1;
  const subdirectory =
    kind === 'url' && typeof source.get('subdirectory') === 'string';
  if (extra > 0 && !(extra === 1 && subdirectory))
    fail('a package source has a key it should not');
  return { kind, where };
}

/**
 * Shape of every `[[package]]` and an index of them by PEP 503 name: `{all, byVersion}` per name. A source names one
 * kind (`registry`, `git`, `url`, `path`, `directory`, `editable`, `virtual`); a `url` source may also carry the
 * `subdirectory` uv writes with it, and nothing else may be added.
 */
function uvPackages(list, fail) {
  const packages = [];
  const byName = new Map();
  for (const entry of list) {
    if (!(entry instanceof Map)) fail('a package entry is not a table');
    const rawName = entry.get('name');
    if (typeof rawName !== 'string') fail('a package without a name');
    const version = entry.get('version');
    if (version !== undefined && typeof version !== 'string')
      fail('a package version is not a string');
    const { kind, where } = uvSourceOf(entry.get('source'), fail);
    const name = pypiName(rawName);
    if (name !== null) {
      let named = byName.get(name);
      if (!named) byName.set(name, (named = { all: [], byVersion: new Map() }));
      named.all.push(packages.length);
      if (version !== undefined) {
        const same = named.byVersion.get(version);
        if (same) same.push(packages.length);
        else named.byVersion.set(version, [packages.length]);
      }
    }
    packages.push({ entry, name, version, kind, where });
  }
  return { packages, byName };
}

/**
 * The packages a dependency list names, as groups of indexes (one shared array per name, or per name and version).
 * An entry names a package by name and, when it has one, version; every package that fits is meant. One that fits
 * none is a dependency this reader cannot see: an error, not a skip. Only with `lenient` (the manifest's dependency
 * groups, which are what the user declared) is an entry with no package left out, with or without a marker: uv leaves
 * out what its marker or `tool.uv.environments` rules out. Such an entry decides only `direct`, never what is sent.
 */
function uvRefs(entries, byName, fail, lenient = false) {
  if (!Array.isArray(entries)) fail('a dependency list is not a list');
  const refs = [];
  for (const dep of entries) {
    const group = uvRef(dep, byName, fail);
    if (group) refs.push(group);
    else if (!lenient) fail('a dependency has no package entry');
  }
  return refs;
}

/** The packages one dependency entry names (all of the name, or the one version), or undefined when none fits. */
function uvRef(dep, byName, fail) {
  if (!(dep instanceof Map) || typeof dep.get('name') !== 'string')
    fail('a dependency without a name');
  const named = byName.get(pypiName(dep.get('name')) ?? '');
  const wanted = dep.get('version');
  if (wanted !== undefined && typeof wanted !== 'string')
    fail('a dependency version is not a string');
  if (!named) return undefined;
  return wanted === undefined ? named.all : named.byVersion.get(wanted);
}

/** `[[name, [..]], ..]` tables of dependency lists (`optional-dependencies`, `dev-dependencies`, groups) -> groups */
function uvTableRefs(value, what, byName, fail, lenient = false) {
  if (value === undefined) return [];
  if (!(value instanceof Map)) fail(`${what} is not a table`);
  return [...value.values()].flatMap(list =>
    uvRefs(list, byName, fail, lenient)
  );
}

/** Every package's dependencies, each read once: `prod` (dependencies and extras) and `dev` (dependency groups). */
function uvEdges(packages, byName, fail) {
  return packages.map(({ entry }) => ({
    prod: [
      ...uvRefs(entry.get('dependencies') ?? [], byName, fail),
      ...uvTableRefs(
        entry.get('optional-dependencies'),
        'optional-dependencies',
        byName,
        fail
      ),
    ],
    dev: uvTableRefs(
      entry.get('dev-dependencies'),
      'dev-dependencies',
      byName,
      fail
    ),
  }));
}

/** The packages of the workspace members, each name once (a list that repeats a name must not repeat the work). */
function uvMemberRoots(members, byName, fail) {
  if (!Array.isArray(members)) fail('the workspace members are not a list');
  const named = new Set();
  for (const member of members) {
    const found = byName.get(pypiName(member) ?? '');
    if (!found) fail('a workspace member has no package entry');
    named.add(found);
  }
  return [...named].flatMap(found => found.all);
}

/** The package whose source is `editable = "."` or `virtual = "."` (none: the manifest's groups must say). */
function uvSoleRoot(packages, fail) {
  const roots = packages.flatMap((pkg, index) =>
    (pkg.kind === 'editable' || pkg.kind === 'virtual') && pkg.where === '.'
      ? [index]
      : []
  );
  if (roots.length > 1) fail('more than one root package');
  return roots;
}

/**
 * The root packages: the workspace members, or the one package whose source is `editable = "."` / `virtual = "."`.
 * A project that is only a workspace root has no package of its own: its dependency groups are in
 * `[manifest.dependency-groups]`, and it is accepted when that table has entries. Neither: an error.
 */
function uvRoots(tree, packages, byName, fail) {
  const manifest = tree.get('manifest');
  if (manifest !== undefined && !(manifest instanceof Map))
    fail('the manifest is not a table');
  const members = manifest?.get('members');
  const groups = manifest?.get('dependency-groups');
  const groupRefs = uvTableRefs(
    groups,
    'dependency-groups',
    byName,
    fail,
    true
  );
  const roots =
    members === undefined
      ? uvSoleRoot(packages, fail)
      : uvMemberRoots(members, byName, fail);
  if (roots.length === 0 && groupRefs.length === 0) fail('no root package');
  return { roots, groupRefs };
}

/**
 * direct: what a root and the manifest's dependency groups name. production: reachable from a root's dependencies or
 * extras (dev is the rest). Each group of indexes is expanded once, for direct and for production alike, so the time
 * stays linear however often a name is repeated.
 */
function uvReach(edges, { roots, groupRefs }) {
  const direct = new Set();
  const production = new Set();
  const queue = [];
  const expanded = new Set();
  const reach = ref => {
    if (expanded.has(ref)) return;
    expanded.add(ref);
    for (const index of ref)
      if (!production.has(index)) {
        production.add(index);
        queue.push(index);
      }
  };
  const marked = new Set();
  const mark = ref => {
    if (marked.has(ref)) return;
    marked.add(ref);
    for (const index of ref) direct.add(index);
  };
  for (const root of roots) {
    for (const ref of edges[root].prod) {
      mark(ref);
      reach(ref);
    }
    edges[root].dev.forEach(mark);
  }
  groupRefs.forEach(mark);
  for (let head = 0; head < queue.length; head++)
    edges[queue[head]].prod.forEach(reach);
  return { direct, production };
}

/**
 * uv.lock (`version = 1`; `revision` is not checked). The packages of the PyPI registry (or a declared mirror) are
 * returned; git, url, local and other-index packages are counted in `skipped`.
 *
 * direct / dev come from this one file only (they are part of the digest the server compares, so a second file would
 * make it unstable): direct is what a root (or the manifest's dependency groups) names in its dependencies, optional
 * dependencies and dev dependencies; dev is not reachable from a root's dependencies or optional dependencies.
 */
export function parseUvLock(content, options = {}) {
  const fail = message => {
    throw new LockfileError(`uv.lock: ${message}`);
  };
  const tree = parseToml(content, 'uv.lock');
  if (tree.get('version') !== 1)
    fail('unsupported lockfile version (only version = 1 is supported)');
  const list = tree.get('package') ?? [];
  if (!Array.isArray(list)) fail('no package list');
  const mirrors = indexMirrors(options);

  const { packages, byName } = uvPackages(list, fail);
  const edges = uvEdges(packages, byName, fail);
  const rootInfo = uvRoots(tree, packages, byName, fail);
  const { direct, production } = uvReach(edges, rootInfo);
  const rootSet = new Set(rootInfo.roots);

  const skipped = emptySkipped();
  const found = new Map();
  const componentOf = new Map();
  packages.forEach((pkg, index) => {
    if (pkg.kind === 'registry') {
      const served = /^https?:\/\//i.test(pkg.where)
        ? servedIndex(pkg.where, mirrors)
        : undefined; // a registry that is a path is local
      if (served === undefined) skipped.local += 1;
      else if (served === null) skipped.privateRegistry += 1;
      else {
        if (pkg.name !== null) checkFiles(pkg, served.origins, fail);
        componentOf.set(
          index,
          addPypi(found, skipped, pkg.name, pkg.version, {
            direct: direct.has(index),
            dev: !production.has(index),
          })
        );
      }
    } else if (!(UV_SKIPPED_AS[pkg.kind] === 'local' && rootSet.has(index)))
      skipped[UV_SKIPPED_AS[pkg.kind]] += 1; // the project itself and its members are not dependencies
  });
  return withOrigins(finishPypi(found, skipped), () =>
    uvNodes(edges, rootSet, direct, componentOf)
  );
}

/**
 * The graph of a uv.lock for `originsOf`. A dependency names a group of packages (every version of a name), shared by
 * all that name it: the group is a node too, so that it is expanded a few times and not once per dependency. The
 * dependency groups (dev) count for a root only, and a root is where the direct ones are, so they are not followed.
 */
function uvNodes(edges, rootSet, direct, componentOf) {
  const nodes = edges.map((_, index) => ({
    component: componentOf.get(index),
    direct: direct.has(index) && !rootSet.has(index),
    next: [],
  }));
  const groups = new Map();
  edges.forEach(({ prod }, index) => {
    nodes[index].next = prod.map(group => {
      if (!groups.has(group))
        groups.set(group, { next: group.map(member => nodes[member]) });
      return groups.get(group);
    });
  });
  return [...nodes, ...groups.values()];
}

/**
 * A registry package must be the files it names: a lockfile that says `requests` but points at the files of another
 * project, or of another host, is hiding what it installs (the same guard as an npm tarball of another package). Only
 * the name and the public part of the PEP 440 version in the file name are compared (`publicVersion`): the lock's
 * version is written by whoever wrote the lock, so a suffix it adds (`1!1.0`, `1.0.post1`) must be in the file name
 * too. The messages do not name the package.
 */
function checkFiles(pkg, origins, fail) {
  // A package without a version is not sent (addPypi counts it as invalid), so there is nothing to compare
  const lockVersion = typeof pkg.version === 'string' ? pkg.version : null;
  const wanted = lockVersion === null ? null : publicVersion(lockVersion);
  const check = file => {
    if (!(file instanceof Map) || typeof file.get('url') !== 'string')
      return fail('a package file without a URL');
    let url;
    let name;
    try {
      url = new URL(file.get('url'));
      name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    } catch {
      return fail('a package file URL cannot be read');
    }
    // A file name is letters, digits and `._!+-` (PEP 427 and PEP 625); a decoded `/`, `\` or control is not a name
    if (!DISTRIBUTION_FILE_NAME.test(name))
      return fail('a package file URL cannot be read');
    if (!origins.includes(url.origin))
      fail(
        'a package file is not served by the package index (it must be on files.pythonhosted.org, or on the origin of a declared --index-mirror)'
      );
    const at = fileVersionStart(name, pkg.name);
    if (at < 0) fail('a package file is a file of another package');
    if (
      lockVersion !== null &&
      !isFileOfVersion(name.slice(at), lockVersion, wanted)
    )
      fail('a package file is a file of another version');
  };
  const sdist = pkg.entry.get('sdist');
  if (sdist !== undefined) check(sdist);
  const wheels = pkg.entry.get('wheels');
  if (wheels !== undefined) {
    if (!Array.isArray(wheels)) fail('wheels is not a list');
    for (const wheel of wheels) check(wheel);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// poetry.lock
// ---------------------------------------------------------------------------------------------------------------

// A poetry source `type` -> what `skipped` counts it as (`legacy`, a package index, is decided by its URL)
const POETRY_SKIPPED_AS = {
  git: 'git',
  url: 'tarball',
  directory: 'local',
  file: 'local',
};

/** Is the package sent? Counts it in `skipped` when it is not. No `[package.source]` is PyPI. */
function poetrySent(entry, mirrors, skipped, fail) {
  const source = entry.get('source');
  if (source === undefined) return true;
  if (!(source instanceof Map)) fail('a package source is not a table');
  const type = source.get('type');
  if (type === 'legacy') {
    if (servedIndex(source.get('url'), mirrors) !== null) return true;
    skipped.privateRegistry += 1;
    return false;
  }
  if (typeof type !== 'string' || !Object.hasOwn(POETRY_SKIPPED_AS, type))
    fail('a package source of an unknown type');
  skipped[POETRY_SKIPPED_AS[type]] += 1;
  return false;
}

/** dev by lock-version: 2.1 a `groups` without `main`; 1.1 and 2.0 `category = "dev"` (a 2.0 without `category`: false). */
function poetryDev(lockVersion, entry, fail) {
  // Poetry 1.3 and 1.4 write 2.0 with `category`; later 1.x write 2.0 without it, and then no package is dev
  if (lockVersion !== '2.1') return entry.get('category') === 'dev';
  const groups = entry.get('groups');
  if (groups === undefined) return false;
  if (!Array.isArray(groups) || groups.some(g => typeof g !== 'string'))
    fail('a package groups is not a list of strings');
  return groups.length > 0 && !groups.includes('main');
}

/**
 * poetry.lock (`[metadata].lock-version` 1.1, 2.0 or 2.1). pyproject.toml is not read: `direct` is always false (a
 * poetry.lock does not say which packages the project asks for).
 */
export function parsePoetryLock(content, options = {}) {
  const fail = message => {
    throw new LockfileError(`poetry.lock: ${message}`);
  };
  const tree = parseToml(content, 'poetry.lock');
  const metadata = tree.get('metadata');
  const lockVersion =
    metadata instanceof Map ? metadata.get('lock-version') : undefined;
  if (!['1.1', '2.0', '2.1'].includes(lockVersion))
    fail('unsupported lock-version (1.1, 2.0 and 2.1 are supported)');
  const list = tree.get('package') ?? [];
  if (!Array.isArray(list)) fail('the package list is not a list');
  const mirrors = indexMirrors(options);
  const skipped = emptySkipped();
  const found = new Map();

  for (const entry of list) {
    if (!(entry instanceof Map)) fail('a package entry is not a table');
    const rawName = entry.get('name');
    if (typeof rawName !== 'string') fail('a package without a name');
    if (!poetrySent(entry, mirrors, skipped, fail)) continue;
    addPypi(found, skipped, pypiName(rawName), entry.get('version'), {
      direct: false,
      dev: poetryDev(lockVersion, entry, fail),
    });
  }
  return finishPypi(found, skipped);
}

// ---------------------------------------------------------------------------------------------------------------
// Cargo.lock
// ---------------------------------------------------------------------------------------------------------------

// The only two `source` values that are crates.io (the git index and the sparse one), as written by Cargo. Anything
// else, a look-alike host included, is not crates.io: its names are never sent. Pinned by
// tests/unit/cli/cargo-lock.test.ts (the CLI imports nothing from the server).
export const CRATES_IO_SOURCES = [
  'registry+https://github.com/rust-lang/crates.io-index',
  'sparse+https://index.crates.io/',
];
const CRATE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CRATE_VERSION =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_CRATE_VERSION = 256;
const CARGO_CHECKSUM = /^[0-9A-Fa-f]{64}$/;

/**
 * The entry a dependency of a Cargo.lock names, null or undefined when it is not exactly one. It is written `name`,
 * `name version` or `name version (source)`, as short as it can be without naming two packages.
 */
function cargoResolver(list) {
  // Every way a dependency can name an entry; null when two entries go by it
  const byRef = new Map();
  const put = (ref, entry) => byRef.set(ref, byRef.has(ref) ? null : entry);
  // `name version` is the package with no source when there is one: Cargo writes the source of the other
  const own = new Map();
  for (const entry of list) {
    const name = entry.get('name');
    if (typeof name !== 'string') continue; // (an entry that cannot be read is an error of its own, or not sent)
    const version = entry.get('version');
    const source = entry.get('source');
    put(name, entry);
    const ref = `${name} ${version}`;
    if (source === undefined) own.set(ref, own.has(ref) ? null : entry);
    else put(ref, entry);
    // (the commit after `#` of a git source is not repeated in the dependency)
    if (typeof source === 'string')
      put(`${name} ${version} (${before(source, '#')})`, entry);
  }
  for (const [ref, entry] of own) byRef.set(ref, entry);
  return dependency => byRef.get(dependency);
}

/**
 * What the packages with no `source` (workspace members, path dependencies) depend on (ADR-0033 section 1). When one of
 * the dependencies does not name exactly one entry the answer is no entry at all: the lockfile then reads as one that
 * does not say, never as one whose other packages are transitive.
 */
function cargoDirect(list, resolve) {
  const direct = new Set();
  for (const root of list) {
    if (root.get('source') !== undefined) continue;
    for (const dependency of root.get('dependencies') ?? []) {
      const entry = resolve(dependency);
      if (!entry) return new Set();
      direct.add(entry);
    }
  }
  return direct;
}

/** The graph of a Cargo.lock. A replaced entry leads to its replacement. */
const cargoNodes = (list, direct, componentOf, resolve) =>
  graphOf(
    list,
    entry => ({
      component: componentOf.get(entry),
      direct: direct.has(entry) && entry.get('source') !== undefined,
    }),
    entry =>
      [
        ...(entry.get('dependencies') ?? []),
        ...(entry.has('replace') ? [entry.get('replace')] : []),
      ].map(resolve)
  );

/**
 * Cargo.lock (`version = 3` or `4`; 1, 2, 5, a missing or an unknown version is an error). Only a package whose `source`
 * is exactly one of CRATES_IO_SOURCES is sent, and it must carry a 64-hex `checksum`. A package with another registry
 * or with a git source, and a package with no source (a workspace member), is counted in `skipped` and never named.
 * `direct`: what a package with no source depends on (`cargoDirect`); `dev` is always false (the file does not say). A crates.io entry
 * that `[replace]` replaces (it has a `replace` key) is not sent and is counted as `replaced`; the replacement is its
 * own entry, counted under its own source. Cargo.toml is not read, and .cargo/config.toml is read only for the presence
 * of `replace-with` by the caller (ceviora-check.mjs), never here.
 */
export function parseCargoLock(content) {
  const fail = message => {
    throw new LockfileError(`Cargo.lock: ${message}`);
  };
  const tree = parseToml(content, 'Cargo.lock');
  const lockVersion = tree.get('version');
  if (lockVersion !== 3 && lockVersion !== 4)
    fail('unsupported version (3 and 4 are supported)');
  const list = tree.get('package') ?? [];
  if (!Array.isArray(list)) fail('the package list is not a list');
  // `replaced` is Cargo's own counter: emptySkipped() keeps the shape the other lockfiles share
  const skipped = { ...emptySkipped(), replaced: 0 };
  const found = new Map();

  for (const entry of list) {
    if (!(entry instanceof Map)) fail('a package entry is not a table');
    const dependencies = entry.get('dependencies');
    if (
      dependencies !== undefined &&
      (!Array.isArray(dependencies) ||
        dependencies.some(d => typeof d !== 'string'))
    )
      fail('a package dependencies is not a list of strings');
  }
  const resolve = cargoResolver(list);
  const direct = cargoDirect(list, resolve);
  const componentOf = new Map();

  for (const entry of list) {
    const source = entry.get('source');
    if (source === undefined) {
      skipped.local += 1; // a workspace member or a path dependency
      continue;
    }
    if (typeof source !== 'string') fail('a package source is not a string');
    if (!CRATES_IO_SOURCES.includes(source)) {
      if (source.startsWith('git+')) skipped.git += 1;
      else skipped.privateRegistry += 1;
      continue;
    }
    // A crates.io entry that `[replace]` replaces: the replacement is another entry, under its own source
    const replace = entry.get('replace');
    if (replace !== undefined) {
      if (typeof replace !== 'string')
        fail('a package replace is not a string');
      skipped.replaced += 1;
      continue;
    }
    const name = entry.get('name');
    const version = entry.get('version');
    if (typeof name !== 'string') fail('a package without a name');
    if (typeof version !== 'string') fail('a package without a version');
    const checksum = entry.get('checksum');
    if (typeof checksum !== 'string' || !CARGO_CHECKSUM.test(checksum))
      fail('a registry package without a checksum');
    if (
      !CRATE_NAME.test(name) ||
      version.length > MAX_CRATE_VERSION ||
      !CRATE_VERSION.test(version)
    ) {
      skipped.invalid += 1; // never sent: not a crate name and version
      continue;
    }
    componentOf.set(
      entry,
      add(
        found,
        name,
        version,
        { direct: direct.has(entry), dev: false },
        'crates.io'
      )
    );
  }
  return withOrigins(finishPypi(found, skipped), () =>
    direct.size > 0 ? cargoNodes(list, direct, componentOf, resolve) : null
  );
}
