// yarn.lock for a check (ADR-0033 section 3). No dependencies, like lockfile.mjs. `parseYarnLock` in lockfile.mjs is for
// ceviora-replay: it skips what it does not understand and does not look at where a package comes from. This reader does
// neither: a line it does not know is an error, and a package is sent only when it comes from the public registry.
import {
  LockfileError,
  add,
  before,
  decoded,
  emptySkipped,
  finish,
  isTarballOf,
  normalizeRegistry,
  packageFromTarballUrl,
  publicRegistries,
} from './lockfile.mjs';
import { graphOf, withOrigins } from './origins.mjs';

/** The `__metadata.version` values read: yarn 3.2 writes 6 and yarn 4.19 writes 10 (samples of 6 and 10 are in the tests). */
const BERRY_VERSIONS = { min: 6, max: 10 };

const yarnFail = message => {
  throw new LockfileError(`yarn.lock: ${message}`);
};

/** `"quoted"` or bare text to the string it stands for. No yarn.lock has a control character in one. */
function yarnScalar(text, at) {
  let value = text;
  if (text.startsWith('"'))
    try {
      value = JSON.parse(text);
    } catch {
      value = null; // the message would quote the input
    }
  if (
    typeof value !== 'string' ||
    /[\u0000-\u001f\u007f\u2028\u2029]/.test(value)
  )
    yarnFail(`line ${at} could not be read`);
  return value;
}

/** The fields an entry may have, and whether each is a block of its own. Any other field is an error. */
const CLASSIC_FIELDS = new Map([
  ...['name', 'version', 'uid', 'resolved', 'registry', 'integrity'].map(f => [
    f,
    false,
  ]),
  ...[
    'dependencies',
    'optionalDependencies',
    'permissions',
    'prebuiltVariants',
  ].map(f => [f, true]),
]);
const BERRY_FIELDS = new Map([
  ...[
    'version',
    'resolution',
    'checksum',
    'conditions',
    'languageName',
    'linkType',
  ].map(f => [f, false]),
  ...[
    'dependencies',
    'peerDependencies',
    'dependenciesMeta',
    'peerDependenciesMeta',
    'bin',
  ].map(f => [f, true]),
]);

/** The descriptors of a classic header: `a@^1, "b@npm:c@1":`, each quoted on its own. */
function classicDescriptors(line, at) {
  const out = [];
  const token = /("(?:[^"\\]|\\.)*"|[^\s",:]+)(, |:$)/y;
  while (token.lastIndex < line.length) {
    const m = token.exec(line);
    if (!m) return yarnFail(`line ${at} could not be read`);
    out.push(yarnScalar(m[1], at));
  }
  return out;
}

/** How the lines of each format look: a field of an entry, and a line of the block of a field. */
const CLASSIC = {
  known: CLASSIC_FIELDS,
  field: /^ {2}([A-Za-z]+)(?: (\S.*)|:)$/,
  inner: /^ {4}("(?:[^"\\]|\\.)*"|[^\s"]+) (\S.*)$/,
  descriptors: classicDescriptors,
};
const BERRY = {
  known: BERRY_FIELDS,
  field: /^ {2}("(?:[^"\\]|\\.)*"|[^\s":]+):(?: (\S.*))?$/,
  inner: /^ {4}("(?:[^"\\]|\\.)*"|[^\s":]+):(?: (\S.*))?$/,
  descriptors: (header, at) =>
    yarnScalar(header.slice(0, -1), at)
      .split(',')
      .map(d => d.trim()),
};

/** Reads a field line into the entry: the name of the block it opens, null when it opens none, or undefined for a line
 * that is not a field. */
function yarnField(format, entry, line, at) {
  const m = format.field.exec(line);
  if (!m) return undefined;
  const [, name, value] = m;
  const isBlock = value === undefined;
  const metadata = entry.descriptors[0] === '__metadata';
  if (
    entry.fields.has(name) ||
    (metadata ? isBlock : format.known.get(name) !== isBlock)
  )
    yarnFail(`line ${at} could not be read`);
  entry.fields.set(name, isBlock ? '' : yarnScalar(value, at));
  return isBlock ? name : null;
}

/** Reads a line inside the block of a field. Only the dependencies are kept. */
function yarnBlockLine(format, entry, block, line, at) {
  const m = format.inner.exec(line);
  if (!m) {
    // `optional: true` and the like, one level further in
    if (!block.endsWith('Meta') || !/^ {6}[a-z]+: \w+$/.test(line))
      yarnFail(`line ${at} could not be read`);
    return;
  }
  if (block !== 'dependencies' && block !== 'optionalDependencies') return;
  if (m[2] === undefined) yarnFail(`line ${at} could not be read`);
  entry.dependencies.set(yarnScalar(m[1], at), yarnScalar(m[2], at));
}

/**
 * The entries of a yarn.lock of either format: `{descriptors, fields, dependencies, at}`, where `dependencies` holds
 * the `name -> range` pairs of the block of that name. Every line has to be one the format uses.
 */
function yarnEntries(lines, format) {
  const entries = [];
  const seen = new Set();
  const open = (header, at) => {
    if (!header.endsWith(':')) yarnFail(`line ${at} could not be read`);
    const descriptors = format.descriptors(header, at);
    for (const descriptor of descriptors) {
      if (seen.has(descriptor)) yarnFail(`line ${at} repeats an entry`);
      seen.add(descriptor);
    }
    entries.push({
      descriptors,
      fields: new Map(),
      dependencies: new Map(),
      at,
    });
  };
  let block = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const at = i + 1;
    if (line === '' || line.startsWith('#')) continue;
    if (!line.startsWith(' ')) {
      // berry writes a header of more than 1,024 characters as `? "..."`, with the colon on a line of its own
      const long =
        format === BERRY && line.startsWith('? ') && lines[i + 1] === ':';
      if (long) i += 1;
      open(long ? `${line.slice(2)}:` : line, at);
      block = null;
      continue;
    }
    const entry = entries.at(-1);
    if (!entry) return yarnFail(`line ${at} could not be read`);
    const opened = yarnField(format, entry, line, at);
    if (opened !== undefined) block = opened;
    else if (block !== null) yarnBlockLine(format, entry, block, line, at);
    else yarnFail(`line ${at} could not be read`);
  }
  return entries;
}

/** `name@reference` where the name may start with a scope; null when there is no reference. */
function splitDescriptor(text) {
  const at = text.indexOf('@', 1);
  return at < 0 ? null : { name: text.slice(0, at), range: text.slice(at + 1) };
}

/**
 * What a tarball URL is: a package of a public registry (its name is what the URL serves), or what `skipped` counts it
 * as. A public tarball whose file is of another version than the entry says is an error: the lockfile would install
 * something else than it shows.
 */
function yarnTarball(url, version, registries, at) {
  const plain = before(url, '#')
    // The same public registry, as old lockfiles write it
    .replace(/^http:(?=\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/)/, 'https:');
  const name = packageFromTarballUrl(plain, registries);
  if (name !== null) {
    if (!isTarballOf(plain, name, version))
      yarnFail(
        `the entry of line ${at} and its tarball are different versions`
      );
    return { name };
  }
  if (
    /^(?:git[+:@]|ssh:)/.test(url) ||
    /^https?:\/\/codeload\.github\.com\//.test(url) ||
    /^https?:[^#]*\.git(?:#|$)/.test(url) ||
    /^https?:[^#]*#(?:[a-z]+=[^&]*&)*commit=/.test(url)
  )
    return { skipped: 'git' };
  if (!/^https?:\/\//.test(url)) return { skipped: 'local' };
  return {
    skipped: /\/-\/[^/]+\.tgz$/.test(plain) ? 'privateRegistry' : 'tarball',
  };
}

/** A classic entry: `resolved` says what is installed, whatever the header calls it (an alias, a `resolutions`). */
function classicPackage(entry, version, registries) {
  const resolved = entry.fields.get('resolved');
  if (resolved !== undefined)
    return yarnTarball(resolved, version, registries, entry.at);
  // Only a directory has no `resolved`. `resolutions` can put it next to a range: `b@^1.0.0, "b@file:./b":`
  if (
    entry.descriptors.some(d =>
      /^(?:file:|link:|\.{0,2}\/|~\/)/.test(splitDescriptor(d)?.range ?? '')
    )
  )
    return { skipped: 'local' };
  return yarnFail(
    `the entry of line ${entry.at} does not say where it is from`
  );
}

/**
 * A patched package is the package it patches: `patch:left-pad@npm%3A1.3.0#...`. One that patches something else than a
 * plain registry package (a patch, a tarball) is counted by the entry of what it patches, which has to be there.
 */
function berryPatched(range, version, resolutions, at) {
  const inner = decoded(before(range.slice('patch:'.length), '#'));
  const base = inner && splitDescriptor(inner);
  if (!base || !range.includes('#'))
    return yarnFail(`the entry of line ${at} could not be read`);
  const plain = before(base.range, '::');
  if (plain.startsWith('npm:') && plain !== `npm:${version}`)
    return yarnFail(`the entry of line ${at} gives two different versions`);
  if (base.range === `npm:${version}`) return { name: base.name };
  const patches = resolutions.get(before(inner, '::'));
  return patches
    ? { patches }
    : yarnFail(
        `the entry of line ${at} patches a package that is not in the lockfile`
      );
}

/** `npm:1.0.0`, or with the URL it is from when that is not the one the registry gives: `npm:1.0.0::__archiveUrl=...`. */
function berryRegistry(name, range, version, registries, at) {
  const [own, ...bound] = range.slice('npm:'.length).split('::');
  if (own !== version)
    yarnFail(`the entry of line ${at} gives two different versions`);
  if (bound.length === 0) return { name };
  const archive = /^__archiveUrl=([^&]+)$/.exec(bound.join('::'));
  const url = archive && decoded(archive[1]);
  if (!url) return yarnFail(`the entry of line ${at} could not be read`);
  return yarnTarball(url, version, registries, at);
}

/** A berry entry: `resolution` says what is installed. `resolutions`: those of the whole lockfile. */
function berryPackage(entry, version, registries, resolutions) {
  const { at } = entry;
  const locator = splitDescriptor(entry.fields.get('resolution') ?? '');
  if (locator === null)
    return yarnFail(`the entry of line ${at} does not say what it is`);
  const { name, range } = locator;
  if (range.startsWith('workspace:')) return { root: true };
  if (/^(?:file|link|portal|exec):/.test(range)) return { skipped: 'local' };
  if (range.startsWith('patch:'))
    return berryPatched(range, version, resolutions, at);
  if (range.startsWith('npm:'))
    return berryRegistry(name, range, version, registries, at);
  if (/^(?:https?:|git[+:@]|ssh:)/.test(range))
    return yarnTarball(range, version, registries, at);
  return yarnFail(
    `the entry of line ${at} is of a kind this reader does not know`
  );
}

/**
 * The entry a dependency of a berry yarn.lock names. It is looked up as it is written, with the `npm:` that version 6
 * leaves out, and else by its name when all entries of that name are one package version: `resolutions`, `yarn patch`
 * and catalogs change the range. `installed`: the package version of each entry.
 */
function yarnResolver(entries, installed) {
  const byDescriptor = new Map();
  const byName = new Map();
  for (const entry of entries)
    for (const text of entry.descriptors) {
      // A dependency of the project's own directory is bound to the workspace that asks for it: `...::locator=...`
      byDescriptor.set(before(text, '::locator='), entry);
      const name = splitDescriptor(text)?.name;
      const other = byName.get(name);
      const same =
        other === undefined ||
        other === entry ||
        (other !== null &&
          installed.has(entry) &&
          installed.get(entry) === installed.get(other));
      byName.set(name, same ? (other ?? entry) : null);
    }
  return (name, range) =>
    byDescriptor.get(`${name}@${range}`) ??
    byDescriptor.get(`${name}@npm:${range}`) ??
    byName.get(name);
}

/** What the entries of `from` depend on, or null when one of their dependencies names no entry. */
function yarnDependencies(from, resolve) {
  const named = [];
  for (const entry of from)
    for (const [name, range] of entry.dependencies) {
      const target = resolve(name, range);
      if (!target) return null;
      named.push(target);
    }
  return named;
}

/** The graph of a berry yarn.lock. */
function yarnNodes(entries, roots, direct, componentOf, resolve) {
  const own = new Set(roots);
  return graphOf(
    entries,
    entry => ({
      component: componentOf(entry),
      direct: direct.has(entry) && !own.has(entry),
    }),
    entry => yarnDependencies([entry], resolve)
  );
}

const linesOf = content => content.replace(/^\uFEFF/, '').split(/\r?\n/);

/** Whether a yarn.lock is of yarn 2 or later, which does not record the registry a package came from. */
export const isBerryLockfile = content =>
  linesOf(content).includes('__metadata:');

/** Takes `__metadata` out of the entries; an error when its version is not one that is read. */
function checkBerryVersion(entries) {
  const at = entries.findIndex(e => e.descriptors[0] === '__metadata');
  const version = entries.splice(at, 1)[0].fields.get('version') ?? '';
  const { min, max } = BERRY_VERSIONS;
  if (!/^\d{1,4}$/.test(version))
    yarnFail('the version of __metadata could not be read');
  if (Number(version) < min)
    yarnFail(
      `version ${version} is not supported (${min} to ${max} are): run "yarn install" with yarn 3.2 or later, which writes the lockfile again`
    );
  if (Number(version) > max)
    yarnFail(
      `version ${version} is not supported (${min} to ${max} are): a newer yarn needs a newer ceviora CLI`
    );
}

/**
 * yarn.lock, classic (`# yarn lockfile v1`) or berry (`__metadata.version` 6 to 10). `direct`: what the workspaces of a
 * berry lockfile depend on; a classic one does not say, so it is false for every package. `dev` is always false:
 * neither format says. Berry does not record the registry a package came from: the caller has to know that it is public
 * (ceviora-check.mjs reads .yarnrc.yml for it).
 */
export function parseYarnLockForCheck(content, options = {}) {
  const lines = linesOf(content);
  const berry = isBerryLockfile(content);
  if (berry === lines.includes('# yarn lockfile v1'))
    yarnFail(
      'not a format this reader knows (yarn 1, and yarn 3.2 or later, are supported)'
    );
  const entries = yarnEntries(lines, berry ? BERRY : CLASSIC);
  if (berry) checkBerryVersion(entries);
  const registries = publicRegistries(options);
  const resolutions = new Map(
    entries.map(e => [before(e.fields.get('resolution') ?? '', '::'), e])
  );
  const skipped = emptySkipped();
  const found = new Map();
  const roots = [];
  const packages = [];
  const installed = new Map();
  const patched = [];
  for (const entry of entries) {
    const version = entry.fields.get('version');
    if (!version) yarnFail(`the entry of line ${entry.at} has no version`);
    const read = berry
      ? berryPackage(entry, version, registries, resolutions)
      : classicPackage(entry, version, registries);
    if (read.root) roots.push(entry);
    else if (read.skipped) skipped[read.skipped] += 1;
    else if (read.name) {
      packages.push({ entry, name: read.name, version });
      installed.set(entry, `${read.name}@${version}`);
    } else patched.push([entry, read.patches]);
  }
  // A patch of a patch is the package at the end of them. The resolution of each has that of the next one in it, so the
  // shorter one is known first
  patched.sort(
    ([a], [b]) =>
      a.fields.get('resolution').length - b.fields.get('resolution').length
  );
  for (const [entry, of] of patched)
    if (installed.has(of)) installed.set(entry, installed.get(of));
  // The dev and optional dependencies of a workspace are in the same list as the others. When one names no entry the
  // answer is none at all, as for a Cargo.lock
  const resolve = yarnResolver(entries, installed);
  const direct = new Set(yarnDependencies(roots, resolve) ?? []);
  // By package version: a dependency on a patch is one on the package that is patched, which has an entry of its own
  const directPackages = new Set([...direct].map(e => installed.get(e)));
  for (const { entry, name, version } of packages)
    add(found, name, version, {
      direct: directPackages.has(installed.get(entry)),
    });
  return withOrigins(finish(found, skipped, options), () =>
    direct.size > 0
      ? yarnNodes(
          entries,
          roots,
          direct,
          entry => found.get(installed.get(entry)),
          resolve
        )
      : null
  );
}

const YARNRC_KEY =
  /^( *)(?:"([^"\\]*)"|'([^']*)'|([A-Za-z0-9@][^\s:#"'\\]*)) *:(?: +(\S.*)?)?$/;

/** The keys yarn 4 reads around a setting: `{onConflict: extend, value: ...}`. */
const YARNRC_WRAPPER = new Set(['onConflict', 'value']);

const yarnrcFail = at => {
  throw new LockfileError(
    `line ${at} could not be read. Write npmRegistryServer and npmScopes as plain "key: value" lines: they say which registry yarn uses`
  );
};

/** The URL a registry setting stands for, with the variables of the environment in it. */
function yarnrcUrl(raw, at, env, result) {
  const m =
    /^(?:"([^"\\]*)"|'([^']*)'|([^\s"'&*!|>{}[\]%@`#,?-][^\s]*))(?: +#.*)?$/.exec(
      raw.trim()
    );
  if (!m) return yarnrcFail(at);
  // yarn replaces ${NAME}, ${NAME-other} and ${NAME:-other}. One that is not in the environment is an error even with
  // an `other`: yarn also takes values from files of its own (injectEnvironmentFiles), which are not read here
  const value = (m[1] ?? m[2] ?? m[3]).replace(
    /\$\{(\w+)(?::?-[^{}]*)?\}/g,
    (_, name) => {
      result.usesVariables = true;
      if (env[name]) return env[name];
      throw new LockfileError(
        `line ${at} uses the environment variable ${name}, which is not set. Set it to what "yarn install" gets`
      );
    }
  );
  return isRegistryUrl(value) ? normalizeRegistry(value) : yarnrcFail(at);
}

/** Whether a setting is a URL that can be compared with those of the public registries. */
export const isRegistryUrl = value => /^https?:\/\/[^\s$]+$/.test(value);

/** A line that is not indented: true when the lines of `npmScopes` follow. */
function yarnrcTop(line, m, at, env, result, seen) {
  const key = m && (m[2] ?? m[3] ?? m[4]);
  // Any other setting may be of any form, but not a key that could be read as one of these
  if (!m) return /^(?:- |[\w@'"-]+ *$)/.test(line) ? false : yarnrcFail(at);
  if (YARNRC_WRAPPER.has(key)) yarnrcFail(at);
  if (key === 'injectEnvironmentFiles') result.injectsFiles = true;
  if (key !== 'npmRegistryServer' && key !== 'npmScopes') return false;
  if (seen.has(key)) yarnrcFail(at);
  seen.add(key);
  if (key === 'npmRegistryServer') {
    result.defaultRegistry = yarnrcUrl(yarnrcValue(m), at, env, result);
    return false;
  }
  const value = yarnrcValue(m);
  if (value !== '' && value !== '{}') yarnrcFail(at);
  return value === '';
}

const yarnrcValue = m => m[5]?.replace(/^#.*$/, '').trim() ?? '';

/** A line inside `npmScopes`. `block`: the indentation of the scopes, the scope being read, that of its settings. */
function yarnrcScopeLine(block, m, at, env, result) {
  if (!m) return yarnrcFail(at);
  const key = m[2] ?? m[3] ?? m[4];
  const value = yarnrcValue(m);
  const indent = m[1].length;
  block.indent ??= indent;
  if (indent < block.indent) return yarnrcFail(at);
  if (indent === block.indent) {
    if (value !== '' && value !== '{}') return yarnrcFail(at);
    // yarn looks a scope up without its `@`. (`value` with `onConflict` beside it is another way to write the mapping)
    if (key.startsWith('@') || YARNRC_WRAPPER.has(key)) return yarnrcFail(at);
    block.scope = `@${key}`;
    block.own = null;
    return;
  }
  block.own ??= indent;
  if (indent < block.own) return yarnrcFail(at);
  if (indent > block.own) return;
  if (YARNRC_WRAPPER.has(key)) return yarnrcFail(at);
  if (key !== 'npmRegistryServer') return;
  if (result.scopes.has(block.scope)) return yarnrcFail(at);
  result.scopes.set(block.scope, yarnrcUrl(value, at, env, result));
}

/**
 * The registries of a .yarnrc.yml: `npmRegistryServer` and the `npmRegistryServer` of each scope of `npmScopes`.
 * Nothing else is kept: the file also holds tokens. Not a YAML parser: one of these two settings written in a form this
 * does not read (a flow collection, an anchor, a block scalar, a file that is indented as a whole) is an error, never a
 * setting that is overlooked. `usesVariables`: a registry has a variable in it. `injectsFiles`: the file names files
 * yarn takes variables from.
 */
export function registriesFromYarnrc(content, env = {}) {
  const result = {
    scopes: new Map(),
    defaultRegistry: null,
    usesVariables: false,
    injectsFiles: false,
  };
  const seen = new Set();
  let started = false; // a line that is not indented was read
  let block = null; // inside npmScopes
  content
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .forEach((line, i) => {
      if (/^\s*(?:#.*)?$/.test(line)) return;
      if (/^---\s*$/.test(line)) {
        started = false;
        return;
      }
      const m = YARNRC_KEY.exec(line);
      if (!/^\s/.test(line)) {
        started = true;
        block = yarnrcTop(line, m, i + 1, env, result, seen)
          ? { indent: null, scope: null, own: null }
          : null;
      } else if (!started) yarnrcFail(i + 1);
      else if (block !== null) yarnrcScopeLine(block, m, i + 1, env, result);
      // (else: inside another setting)
    });
  return result;
}
