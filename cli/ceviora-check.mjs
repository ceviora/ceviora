#!/usr/bin/env node
// ceviora check: fails a CI job when the lockfile resolves a known malicious (compromised) package version.
//
//   CEVIORA_URL=https://ceviora.example CEVIORA_TOKEN=cvr_... node cli/ceviora-check.mjs [options]
//
// Options:
//   --lockfile <path>       pnpm-lock.yaml, package-lock.json, uv.lock, poetry.lock, Cargo.lock or yarn.lock (default: the
//                           first of these that exists in the current directory, in this order; with several, the first is checked)
//   --ref <ref>             branch or tag (default: $GITHUB_REF_NAME, $CI_COMMIT_REF_NAME)
//   --commit <sha>          commit (default: $GITHUB_SHA, $CI_COMMIT_SHA)
//   --exclude-scope <@s>    never send packages of this scope (repeatable). Scopes mapped to a private registry in
//                           .npmrc (here, next to the lockfile, in $HOME, and the file NPM_CONFIG_USERCONFIG names) or
//                           npm_config_* (yarn 2 and later: .yarnrc.yml) are excluded automatically. pnpm-workspace.yaml
//                           and pnpm's own configuration are not read: name those scopes here.
//   --registry-mirror <url> a registry that mirrors public npm under the same names (Artifactory, Verdaccio proxy...):
//                           its packages are checked like public ones (repeatable; npm lockfiles only)
//   --index-mirror <url>    the same for a package index that mirrors PyPI (uv.lock, poetry.lock; repeatable)
//   --crates-io-mirror      the source Cargo replaces crates.io with holds only crates.io crates under their own names (a
//                           mirror, or a cargo vendor directory): the names of its crates are sent (Cargo.lock only; no value)
//   --fail-on-vulnerable    also fail on known vulnerabilities (malicious versions always fail)
//   --fail-on <severity>    also fail on a known vulnerability of this severity or higher, or of unknown severity:
//                           critical|high|moderate|low (labels only; with --fail-on-vulnerable, either one fails)
//   --on-error <fail|warn>  when the check cannot be made (server unreachable, stale advisory data). Default: fail.
//                           An answer of the server larger than 32 MiB is never passed (exit 2 with warn too).
//   --findings-out <path>   write the findings (cli/lib/findings.mjs) for `ceviora-issues sync`; written when the verdict is
//                           conclusive verdicts only (also when empty); an older file at the path is removed first
//   --dry-run               print exactly what would be sent, and send nothing
//
// Exit codes: 0 pass, 1 compromised (or vulnerable with --fail-on-vulnerable or --fail-on), 2 the check could not be
// made (also when the server did not apply --fail-on).
//
// What leaves this machine: {ecosystem, name, version, direct, dev} of public-registry (npm), PyPI or crates.io packages,
// which of them the others come from (`paths`, by position in that list, so never the name of a package that is not in it),
// the ref and the commit sha, the lockfile kind, the counts of the packages that were not sent, and the fail options.
// Never sent: the lockfile itself, the names of git / tarball / local / private-registry packages (only their counts, and
// that a listed package also comes from one of them, never which), and anything in .npmrc or .yarnrc.yml (only the
// registry settings are used, on this machine). pnpm-lock.yaml, the yarn.lock of yarn 3 and 4 and an entry of
// package-lock.json without `resolved` do not say which registry a package came from: a private one that the settings read
// here do not cover is sent. No dependencies, no install scripts.

import {
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { devNull, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ignoreClosedPipe } from './lib/closed-pipe.mjs';
import {
  CONTRACT_VERSION,
  findingsFromVerdict,
  isConclusiveVerdict,
  isLimitedVerdict,
  originsText,
} from './lib/findings.mjs';
import {
  LockfileError,
  PUBLIC_REGISTRIES,
  parsePackageLock,
  parseCargoLock,
  parsePnpmLock,
  parsePoetryLock,
  parseUvLock,
  registriesFromNpmrc,
} from './lib/lockfile.mjs';
import { BodyTooLargeError, readCapped } from './lib/read-capped.mjs';
import { logLine } from './lib/unsafe-chars.mjs';
import {
  isBerryLockfile,
  isRegistryUrl,
  parseYarnLockForCheck,
  registriesFromYarnrc,
} from './lib/yarn-lockfile.mjs';

/**
 * The attribution of the OSV advisory data (ADR-0032 Legal; CC BY 4.0 section 3(a)). A dependency finding whose body
 * shows an advisory summary is written by `--findings-out` and becomes the GitHub Issue body (`ceviora-issues`; the
 * CI log shows only names, versions and advisory ids), so its body ends with this line. The CLI is its
 * own package and cannot import the server's copy (`app/lib/supply-chain/advisory-attribution.ts`); a test keeps the
 * two equal. It lives in this entry, not in `findings.mjs` (a module of the dependency findings, outside the workflow
 * rules' fingerprint since TDA-4) nor in a module of its own.
 */
const ADVISORY_ATTRIBUTION =
  'Advisory data: OSV.dev (https://osv.dev). GitHub Advisory Database, PyPI Advisory Database (PyPA), PSF Advisory Database, OSS-Fuzz, Erlang Ecosystem Foundation: CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); OpenSSF Malicious Packages: Apache-2.0 (https://www.apache.org/licenses/LICENSE-2.0); other sources: see https://google.github.io/osv.dev/data/ for each source and its licence. Summaries may be shortened.';

/**
 * The findings with the attribution added to every body that shows a summary (`findingsFromVerdict` writes it as a
 * `Summary: ` line). Other findings are returned as they are.
 *
 * @template {{body: string}} T
 * @param {T[]} findings
 * @returns {T[]}
 */
function withAdvisoryAttribution(findings) {
  return findings.map(f =>
    /(^|\n)Summary: /.test(f.body) && !f.body.endsWith(ADVISORY_ATTRIBUTION)
      ? { ...f, body: `${f.body}\n${ADVISORY_ATTRIBUTION}` }
      : f
  );
}

const EXIT_PASS = 0;
const EXIT_FAIL = 1;
/** The thresholds of --fail-on (the server's FAIL_ON_SEVERITIES in app/lib/supply-chain/contract.ts). */
const FAIL_ON_SEVERITIES = ['critical', 'high', 'moderate', 'low'];
const EXIT_UNCHECKED = 2;
const TIMEOUT_MS = 30_000;
const USAGE = `Usage: CEVIORA_URL=<url> CEVIORA_TOKEN=<token> ceviora-check [options]

Fails when the lockfile resolves a compromised package version. Exit: 0 pass, 1 found, 2 could not be checked.

  --lockfile <path>        the lockfile (default: the first one found in this directory)
  --ref <ref>              branch or tag (default: from GitHub Actions or GitLab CI)
  --commit <sha>           commit (default: from GitHub Actions or GitLab CI)
  --exclude-scope <@s>     never send packages of this scope (repeatable)
  --registry-mirror <url>  a mirror of the public npm registry (repeatable)
  --index-mirror <url>     a mirror of PyPI (repeatable)
  --crates-io-mirror       the source that replaces crates.io holds only its crates
  --fail-on-vulnerable     also fail on known vulnerabilities
  --fail-on <severity>     also fail on this severity or higher, or an unknown one: critical, high, moderate or low
  --on-error <fail|warn>   when the check cannot be made (default: fail)
  --findings-out <path>    write the findings for ceviora-issues
  --dry-run                print what would be sent, and send nothing

What is sent, and examples: https://github.com/ceviora/ceviora/blob/main/cli/README.md
`;

export function parseArgs(argv, env = {}) {
  const options = {
    lockfile: null,
    ref: env.GITHUB_REF_NAME || env.CI_COMMIT_REF_NAME || null,
    commit: env.GITHUB_SHA || env.CI_COMMIT_SHA || null,
    excludeScopes: [],
    registryMirrors: [],
    indexMirrors: [],
    cratesIoMirror: false,
    failOnVulnerable: false,
    failOn: null,
    onError: 'fail',
    dryRun: false,
    findingsOut: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--lockfile') options.lockfile = value();
    else if (arg === '--ref') options.ref = value();
    else if (arg === '--commit') options.commit = value();
    else if (arg === '--exclude-scope') options.excludeScopes.push(value());
    else if (arg === '--registry-mirror') options.registryMirrors.push(value());
    else if (arg === '--index-mirror') options.indexMirrors.push(value());
    else if (arg === '--findings-out') options.findingsOut = value();
    else if (arg === '--crates-io-mirror') options.cratesIoMirror = true;
    else if (arg === '--fail-on-vulnerable') options.failOnVulnerable = true;
    else if (arg === '--fail-on') {
      options.failOn = value();
      if (!FAIL_ON_SEVERITIES.includes(options.failOn))
        throw new Error('--fail-on must be critical, high, moderate or low');
    } else if (arg === '--on-error') {
      options.onError = value();
      if (!['fail', 'warn'].includes(options.onError))
        throw new Error('--on-error must be fail or warn');
    } else if (arg === '--dry-run') options.dryRun = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return options;
}

/** The server URL comes only from the environment (never from a file in the repository, which a PR could change). */
export function serverUrl(env) {
  const raw = env.CEVIORA_URL;
  if (!raw) throw new Error('CEVIORA_URL is not set');
  // Relative to the configured base, so a path prefix (https://host/ceviora/) is kept
  const url = new URL('api/ci/check', raw.endsWith('/') ? raw : `${raw}/`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error(
      'CEVIORA_URL must use https (http is accepted only for localhost)'
    );
  }
  return url;
}

const normalize = url => url.replace(/\/?$/, '/');

/** Whether a registry is one of the public ones, however its URL is written (`:443`, the case of the host). */
function isOneOf(registries, url) {
  const written = u => (URL.canParse(u) ? new URL(u).href : u);
  return registries.some(r => written(r) === written(url));
}

/** The largest settings file that is read. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

/** The text of a settings file; null when there is none. One that cannot be read is an error that names it. */
function readSettings(file, what) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES)
      throw new Error('not a readable file');
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw new Error(`cannot read ${logLine(file)} to see ${what}`);
  }
}

/** The files that npm_config_userconfig names (npm takes the variable in any case). `actions/setup-node` sets it. */
const userConfigs = (cwd, env) =>
  Object.entries(env)
    .filter(([key]) => /^npm_config_userconfig$/i.test(key))
    .map(([, value]) => value?.trim())
    .filter(Boolean)
    .map(value => {
      // npm puts the variable in; a file of the name as it stands is not there, and that would pass for "no settings"
      if (value.includes('${'))
        throw new Error(
          `NPM_CONFIG_USERCONFIG has a variable in it (${logLine(value)}), which this check does not fill in; set the path itself`
        );
      return /^~[/\\]/.test(value)
        ? join(homedir(), value.slice(2))
        : resolve(cwd, value);
    })
    // (the usual way to say that there is none)
    .filter(file => file !== devNull);

/**
 * Where packages come from: .npmrc in $HOME, the one npm_config_userconfig names (npm reads it in place of the one in
 * $HOME; here both are read, so that a private scope that only one of them has is kept), the one in the working directory and the one next
 * to the lockfile, and the npm_config_* variables; a later one wins. Only registry lines are read (.npmrc also holds
 * auth tokens). Not read: pnpm-workspace.yaml, the configuration of pnpm, and the global npmrc.
 */
export function registrySettings(lockfile, cwd, env) {
  const found = file => (existsSync(file) ? readFileSync(file, 'utf8') : null);
  const texts = [
    found(join(homedir(), '.npmrc')),
    ...userConfigs(cwd, env).map(file =>
      readSettings(file, 'which registry npm uses')
    ),
    ...[
      ...new Set([join(cwd, '.npmrc'), join(dirname(lockfile), '.npmrc')]),
    ].map(found),
  ];
  const scopes = new Map();
  let defaultRegistry = null;
  for (const text of texts) {
    if (text === null) continue;
    const parsed = registriesFromNpmrc(text);
    for (const [scope, url] of parsed.scopes) scopes.set(scope, url);
    if (parsed.defaultRegistry) defaultRegistry = parsed.defaultRegistry;
  }
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    const scoped = /^npm_config_(@[a-z0-9][\w.-]*):registry$/i.exec(key);
    if (scoped) scopes.set(scoped[1].toLowerCase(), normalize(value));
    else if (/^npm_config_registry$/i.test(key))
      defaultRegistry = normalize(value);
  }
  return { scopes, defaultRegistry };
}

const NPM_LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json'];
const PYTHON_LOCKFILES = ['uv.lock', 'poetry.lock'];
const CARGO_LOCKFILES = ['Cargo.lock'];
// Last: a project that was checked by another lockfile keeps being checked by it
const YARN_LOCKFILES = ['yarn.lock'];

/** `pnpm-lock` / `package-lock` / `uv-lock` / `poetry-lock` / `cargo-lock` / `yarn-lock`, from the file name (anything else is read as npm's). */
function lockfileKindOf(lockfile) {
  const name = basename(lockfile);
  if (name === 'uv.lock') return 'uv-lock';
  if (name === 'poetry.lock') return 'poetry-lock';
  if (name === 'Cargo.lock') return 'cargo-lock';
  if (name === 'yarn.lock') return 'yarn-lock';
  return lockfile.endsWith('.yaml') || lockfile.endsWith('.yml')
    ? 'pnpm-lock'
    : 'package-lock';
}

/** An option for the other ecosystem would be silently ignored, and a mirror or scope the caller believes is applied
 * would not be: a mistake of this kind is an error, not a default. */
function checkEcosystemOptions(kind, options) {
  if (kind !== 'cargo-lock' && options.cratesIoMirror)
    throw new Error('--crates-io-mirror is for Cargo.lock only');
  if (kind === 'cargo-lock') {
    if (options.registryMirrors.length > 0)
      throw new Error(
        '--registry-mirror is for npm lockfiles (not Cargo.lock)'
      );
    if (options.excludeScopes.length > 0)
      throw new Error('--exclude-scope is for npm lockfiles (not Cargo.lock)');
    if ((options.indexMirrors ?? []).length > 0)
      throw new Error(
        '--index-mirror is for uv.lock and poetry.lock (not Cargo.lock)'
      );
    return;
  }
  const python = kind === 'uv-lock' || kind === 'poetry-lock';
  if (python && options.registryMirrors.length > 0)
    throw new Error(
      '--registry-mirror is for npm lockfiles; use --index-mirror for uv.lock and poetry.lock'
    );
  if (python && options.excludeScopes.length > 0)
    throw new Error(
      '--exclude-scope is for npm lockfiles (Python has no scopes)'
    );
  if (!python && (options.indexMirrors ?? []).length > 0)
    throw new Error(
      '--index-mirror is for uv.lock and poetry.lock; use --registry-mirror for npm lockfiles'
    );
}

/** The values of the environment variables whose name, in lower case, is one that `matches` takes. */
const yarnVariable = (env, matches) => [
  ...new Set(
    Object.entries(env)
      .filter(([key, value]) => value && matches(key.toLowerCase()))
      .map(([, value]) => value)
  ),
];

/** The variable of a yarn setting. After `yarn_`, yarn takes any run of `_`, `-`, `.` and blanks between two words, and
 * leaves out one at either end: YARN_NPM__REGISTRY_SERVER is npmRegistryServer too. */
const yarnSetting = words => name =>
  name.startsWith('yarn_') &&
  name
    .slice('yarn_'.length)
    .trim()
    .split(/[_.\- ]+/)
    .filter(Boolean)
    .join('_') === words;

/**
 * The orders in which yarn may read its settings, farthest file first: from the root down to the working directory, to
 * the directory of the lockfile, and to where each of the two really is (behind symbolic links). The .yarnrc.yml of the
 * home directory is read under that name whatever YARN_RC_FILENAME says, and comes first (and again in its place when it is on the way).
 */
function yarnrcChains(lockfile, cwd, env) {
  const file = resolve(lockfile);
  const starts = [
    resolve(cwd),
    realpathSync(cwd),
    dirname(file),
    realpathSync(dirname(file)),
    dirname(realpathSync(file)),
  ];
  const names = yarnVariable(env, name => name === 'yarn_rc_filename');
  if (names.length === 0) names.push('.yarnrc.yml');
  return [...new Set(starts)].flatMap(start => {
    const folders = [];
    for (let dir = start; ; dir = dirname(dir)) {
      folders.unshift(dir);
      if (dirname(dir) === dir) break;
    }
    return names.map(name => {
      const up = folders.map(dir => join(dir, name));
      const home = ['.yarnrc.yml', name].map(n => join(homedir(), n));
      return [...home, ...up];
    });
  });
}

/** What a .yarnrc.yml says of registries; null when there is none. One that cannot be read is an error. */
function readYarnrc(file, env) {
  const text = readSettings(file, 'which registry yarn uses');
  if (text === null) return null;
  try {
    return registriesFromYarnrc(text, env);
  } catch (error) {
    if (!(error instanceof LockfileError)) throw error;
    throw new Error(`${logLine(file)}: ${error.message}`);
  }
}

/** yarn 4 takes variables from .env.yarn (or the files of injectEnvironmentFiles) before those of the environment. Those
 * files hold secrets and are not read: with a registry that has a variable in it, one of them is an error. */
function checkInjectedVariables(files, settings, env) {
  const read = [...settings.values()].filter(Boolean);
  if (!read.some(s => s.usesVariables)) return;
  const injected = files
    .map(file => join(dirname(file), '.env.yarn'))
    .find(file => existsSync(file));
  if (
    injected ||
    read.some(s => s.injectsFiles) ||
    yarnVariable(env, yarnSetting('inject_environment_files')).length > 0
  )
    throw new Error(
      `a registry in .yarnrc.yml has a variable in it, and yarn may take its value from ${injected ? logLine(injected) : 'the files of injectEnvironmentFiles'}, which this check does not read; write the URL of the registry into .yarnrc.yml`
    );
}

/**
 * Where yarn 2 and later take packages from: the nearest .yarnrc.yml that says so, then YARN_NPM_REGISTRY_SERVER.
 * .npmrc is not read by these versions. Which of the orders above yarn used when it wrote the lockfile is not known, so
 * a registry that is not public in any of them counts.
 */
function yarnRegistrySettings(lockfile, cwd, env, publicRegistries) {
  const chains = yarnrcChains(lockfile, cwd, env);
  const files = [...new Set(chains.flat())];
  const settings = new Map(files.map(file => [file, readYarnrc(file, env)]));
  checkInjectedVariables(files, settings, env);
  const isPrivate = url => !isOneOf(publicRegistries, url);
  const scopes = new Map();
  const defaults = [];
  for (const chain of chains) {
    const own = new Map();
    let defaultRegistry = null;
    for (const said of chain.map(file => settings.get(file)).filter(Boolean)) {
      for (const [scope, url] of said.scopes) own.set(scope, url);
      defaultRegistry = said.defaultRegistry ?? defaultRegistry;
    }
    for (const [scope, url] of own) if (isPrivate(url)) scopes.set(scope, url);
    if (defaultRegistry) defaults.push(defaultRegistry);
  }
  const server = yarnVariable(env, yarnSetting('npm_registry_server'));
  if (!server.every(isRegistryUrl))
    throw new Error('YARN_NPM_REGISTRY_SERVER is not the URL of a registry');
  return {
    scopes,
    defaultRegistry:
      (server.length > 0 ? server.map(normalize) : defaults).find(isPrivate) ??
      null,
  };
}

/**
 * pnpm-lock.yaml, package-lock.json and yarn.lock, with the registries of .npmrc and npm_config_* (yarn 2 and later:
 * .yarnrc.yml).
 */
function readNpm(kind, lockfile, options, cwd, env) {
  const content = readFileSync(lockfile, 'utf8');
  // Neither records where a package came from
  const isBerry = kind === 'yarn-lock' && isBerryLockfile(content);
  const withoutSource = kind === 'pnpm-lock' || isBerry;
  const publicRegistries = [
    ...PUBLIC_REGISTRIES,
    ...options.registryMirrors.map(normalize),
  ];
  const settings = isBerry
    ? yarnRegistrySettings(lockfile, cwd, env, publicRegistries)
    : registrySettings(lockfile, cwd, env);
  const excludeScopes = new Set(
    options.excludeScopes.map(s => s.toLowerCase())
  );
  for (const [scope, url] of settings.scopes)
    if (!isOneOf(publicRegistries, url)) excludeScopes.add(scope);

  // With a private default registry, unscoped internal package names would be sent as if they were public ones
  const privateDefaultRegistry =
    settings.defaultRegistry !== null &&
    !isOneOf(publicRegistries, settings.defaultRegistry);
  if (withoutSource && privateDefaultRegistry) {
    throw new Error(
      'the default registry is not the public npm registry; declare it with --registry-mirror if it mirrors public npm ' +
        '(names are then sent), otherwise this lockfile cannot be checked without sending internal package names'
    );
  }

  const parseOptions = {
    excludeScopes,
    registryMirrors: options.registryMirrors,
  };
  if (kind === 'yarn-lock') return parseYarnLockForCheck(content, parseOptions);
  return kind === 'pnpm-lock'
    ? parsePnpmLock(content, parseOptions)
    : // (its entries without a source are not sent then; the others say where they came from)
      parsePackageLock(content, { ...parseOptions, privateDefaultRegistry });
}

/** uv.lock and poetry.lock. Python has no .npmrc: nothing of it is read. */
function readPython(kind, lockfile, indexMirrors) {
  const content = readFileSync(lockfile, 'utf8');
  return kind === 'uv-lock'
    ? parseUvLock(content, { indexMirrors })
    : parsePoetryLock(content, { indexMirrors });
}

const MAX_CARGO_CONFIG_BYTES = 1024 * 1024;

/** The Cargo configuration files that can replace a source: `.cargo/config.toml` and `.cargo/config` from the lockfile's
 * directory and from the working directory up to the root, and `config.toml` and `config` in CARGO_HOME. */
function cargoConfigFiles(lockfile, cwd, env) {
  const files = [];
  for (const start of [dirname(resolve(lockfile)), resolve(cwd)])
    for (let dir = start; ; dir = dirname(dir)) {
      files.push(
        join(dir, '.cargo', 'config.toml'),
        join(dir, '.cargo', 'config')
      );
      if (dirname(dir) === dir) break;
    }
  const home = env.CARGO_HOME || join(homedir(), '.cargo');
  files.push(join(home, 'config.toml'), join(home, 'config'));
  return [...new Set(files)];
}

/**
 * The first Cargo configuration file that has a `replace-with`, or that cannot be read (null when none). Only the
 * presence of the key is looked for, in text with the comment lines dropped: the file is not parsed, and no value (a
 * URL, a registry name, a token) is ever extracted or printed. A key written with unicode escapes (`"replace\u002dwith"`)
 * is not caught. A `replace-with` for a source other than crates-io stops it as well; that is accepted. Environment
 * variables are not looked at: Cargo has none for this.
 */
function cargoSourceReplacement(lockfile, cwd, env) {
  for (const file of cargoConfigFiles(lockfile, cwd, env)) {
    let text;
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_CARGO_CONFIG_BYTES)
        return { file, unreadable: true };
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
      return { file, unreadable: true };
    }
    // A leading byte order mark would hide the first key from the line-start match below
    const code = text
      .replace(/^\uFEFF/, '')
      .split(/\r\n|\r|\n/)
      .filter(line => !line.trimStart().startsWith('#'))
      .join('\n');
    if (code.includes('replace-with')) return { file, unreadable: false };
    // `include` pulls in other files, which are not followed; stable cargo applies a replace-with that comes in this way,
    // through `include = [...]`, `include = "x"`, `[[include]]`, and the same with the key quoted. Matched as a key at the
    // start of a line, so the word inside a value does not stop it. A key written with unicode escapes is not caught.
    if (
      /^[ \t]*(?:\[\[[ \t]*)?(?:"include"|'include'|include)[ \t]*(?:=|\]\])/m.test(
        code
      )
    )
      return { file, unreadable: false, include: true };
  }
  return null;
}

/**
 * Cargo.lock. Neither .npmrc nor Cargo.toml is read. With source replacement the lock records the crates of the
 * replacing source under the crates.io source, so the Cargo configuration is looked at for a `replace-with` (unless
 * --crates-io-mirror says the replacing source holds only crates.io crates), and the check stops when there is one.
 */
function readCargo(lockfile, options, cwd, env) {
  const parsed = parseCargoLock(readFileSync(lockfile, 'utf8'));
  if (parsed.components.length === 0 || options.cratesIoMirror) return parsed;
  const found = cargoSourceReplacement(lockfile, cwd, env);
  if (found === null) return parsed;
  const file = logLine(found.file);
  if (found.include)
    throw new Error(
      `Cargo config ${file} includes other config files (include), which this check does not follow; pass --crates-io-mirror if no included file replaces crates.io with a source holding other crates (names are then sent)`
    );
  throw new Error(
    found.unreadable
      ? `cannot read ${file} to see whether Cargo replaces crates.io; pass --crates-io-mirror if it does not, or if the replacing source holds only crates.io crates (names are then sent)`
      : `Cargo replaces a source (replace-with in ${file}), and Cargo.lock records a crate of the replacing source as a crates.io crate; pass --crates-io-mirror if that source holds only crates.io crates under their own names (a mirror, or a cargo vendor directory; names are then sent), otherwise this lockfile cannot be checked without sending internal crate names`
  );
}

/** The lockfile to read: --lockfile, or the first of the known names in the directory. `present` lists all there. */
function findLockfile(options, cwd) {
  const present = [
    ...NPM_LOCKFILES,
    ...PYTHON_LOCKFILES,
    ...CARGO_LOCKFILES,
    ...YARN_LOCKFILES,
  ].filter(name => existsSync(join(cwd, name)));
  const lockfile =
    options.lockfile ??
    (present.length > 0
      ? join(cwd, present[0])
      : join(cwd, 'package-lock.json'));
  if (!existsSync(lockfile)) throw new Error(`no lockfile found (${lockfile})`);
  return { lockfile, present };
}

/** Says which lockfiles were not checked, when there is a Python or Cargo one beside the one that was. */
function noteUnchecked(lockfile, present, cwd, nonNpm, warn) {
  const others = present.filter(name => join(cwd, name) !== lockfile);
  if (
    others.length > 0 &&
    (nonNpm || others.some(name => !NPM_LOCKFILES.includes(name)))
  )
    warn(
      `ceviora: checking ${basename(lockfile)} only; not checked: ${others.join(', ')} (pass --lockfile to choose)`
    );
}

/** The largest body the server reads (MAX_BODY_BYTES of app/lib/supply-chain/contract.ts; a test keeps them equal). */
export const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

/** A check of nothing must not look clean: nothing to send but something skipped is an error. */
function requireCheckable(parsed, python, cargo) {
  const skippedTotal = Object.values(parsed.skipped).reduce(
    (sum, n) => sum + n,
    0
  );
  if (parsed.components.length > 0 || skippedTotal === 0) return;
  const hint =
    parsed.skipped.privateRegistry === 0 || cargo
      ? ''
      : python
        ? '; if a private index mirrors PyPI under the same names, declare it with --index-mirror (the names of its packages are then sent)'
        : '; if a private registry mirrors public npm under the same names, declare it with --registry-mirror (the names of its packages are then sent)';
  throw new Error(
    `no package of the lockfile can be checked (${describeSkipped(parsed.skipped)})${hint}`
  );
}

export function buildRequest(
  options,
  cwd = '.',
  env = {},
  warn = line => process.stderr.write(`${line}\n`)
) {
  const { lockfile, present } = findLockfile(options, cwd);
  if (!options.ref)
    throw new Error('--ref is required outside GitHub Actions / GitLab CI');

  const kind = lockfileKindOf(lockfile);
  const python = kind === 'uv-lock' || kind === 'poetry-lock';
  const cargo = kind === 'cargo-lock';
  checkEcosystemOptions(kind, options);
  if (options.lockfile === null)
    noteUnchecked(lockfile, present, cwd, python || cargo, warn);

  const parsed = cargo
    ? readCargo(lockfile, options, cwd, env)
    : python
      ? readPython(kind, lockfile, options.indexMirrors ?? [])
      : readNpm(kind, lockfile, options, cwd, env);

  requireCheckable(parsed, python, cargo);
  if (parsed.originsFailed)
    warn(
      'ceviora: could not work out which direct dependency each package comes from; the packages are checked as usual'
    );

  const request = {
    ref: options.ref,
    ...(options.commit ? { commitSha: options.commit } : {}),
    lockfileKind: kind,
    components: parsed.components,
    skipped: parsed.skipped,
    ...(parsed.paths ? { paths: parsed.paths } : {}),
    failOnVulnerable: options.failOnVulnerable,
    ...(options.failOn ? { failOn: options.failOn } : {}),
  };
  return withinBodyLimit(request, warn);
}

/** The request without `paths` when they would make it larger than the server takes. */
function withinBodyLimit(request, warn) {
  if (
    request.paths &&
    Buffer.byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES
  ) {
    delete request.paths;
    warn(
      'ceviora: the lockfile is too large to also send which direct dependency each package comes from; the packages are checked as usual'
    );
  }
  return request;
}

/**
 * Where each package that is not direct comes from, by ecosystem, name and version, from the request itself: `{names,
 * more}`, a name once.
 */
function originsByPackage({ components, paths }) {
  const more = new Set(paths?.more);
  return new Map(
    (paths?.via ?? []).map(([at, ...origins]) => [
      packageKey(components[at]),
      {
        names: [...new Set(origins.map(o => components[o].name))],
        more: more.has(at),
      },
    ])
  );
}

const packageKey = f => JSON.stringify([f.ecosystem, f.name, f.version]);

export function describeSkipped(skipped) {
  const parts = Object.entries(skipped)
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${kind} ${n}`);
  return parts.length > 0
    ? `not checked: ${parts.join(', ')}`
    : 'every package was checked';
}

// Server text goes to CI logs: none of the characters of lib/unsafe-chars.mjs (control characters, so no ANSI escapes or
// newlines; line and paragraph separators; bidi, zero-width, tag and other format or default-ignorable characters), and
// no workflow commands (`::` at the start of the line, also after spaces; `##[` and `##vso[`, which Azure Pipelines
// reads anywhere in a line)
const clean = logLine;

/** A count the server sent: a safe integer, not negative (the one check for every count printed or relied on; TDA-9). */
const isCount = value => Number.isSafeInteger(value) && value >= 0;

// What a match that reached its limits left out (ADR-0023 section 7); a value this version does not know is printed as is
const LEFT_OUT = {
  vulnerable:
    'known vulnerabilities were not evaluated (every compromised version found is listed)',
  all: 'known vulnerabilities were not evaluated, and compromised versions only in part (the versions listed were checked)',
};

/** The words for what a limited match left out; a value this version does not know (or that is not a string) as is. */
export const leftOut = notEvaluated =>
  typeof notEvaluated === 'string' && Object.hasOwn(LEFT_OUT, notEvaluated)
    ? LEFT_OUT[notEvaluated]
    : `not evaluated: ${clean(notEvaluated)}`;

const advisories = n => (n === 1 ? 'advisory' : 'advisories');

/** The server's stored form of a crate name (ASCII lower case, `_` as `-`); a test keeps it equal to the server's. */
export const storedCrateName = name =>
  name.replace(/[A-Z]/g, c => c.toLowerCase()).replaceAll('_', '-');

/**
 * The server stores a crate under its own spelling (ASCII lower case, `_` as `-`: `serde-json`), and a finding names it
 * so. Findings are shown, and become GitHub Issues, under the spelling of the lockfile (`serde_json`): the stored form
 * of each crates.io component that was sent is mapped back, by name and version. A finding that matches no sent
 * component keeps the server's name. Other ecosystems are returned as they are.
 */
export function restoreCrateNames(verdict, request) {
  if (!Array.isArray(verdict.findings)) return verdict;
  const stored = storedCrateName;
  const spelled = new Map();
  for (const c of request?.components ?? [])
    if (c.ecosystem === 'crates.io')
      spelled.set(`${stored(c.name)}\u0000${c.version}`, c.name);
  if (spelled.size === 0) return verdict;
  return {
    ...verdict,
    findings: verdict.findings.map(f =>
      f?.ecosystem === 'crates.io' &&
      typeof f.name === 'string' &&
      typeof f.version === 'string' &&
      spelled.has(`${f.name}\u0000${f.version}`)
        ? { ...f, name: spelled.get(`${f.name}\u0000${f.version}`) }
        : f
    ),
  };
}

/** `  (via sha2, digest and others)` for the log, or nothing when it is not known. */
function cameFrom(verdict, f) {
  const text = originsText(verdict.originsOf?.(f));
  return text ? `  (${clean(text)})` : '';
}

export function report(
  verdict,
  request,
  write = line => process.stdout.write(`${line}\n`)
) {
  const findings = findingsOf(verdict).filter(isObject);
  // The response counts matching rows (one per advisory); the headings count package versions, as the inbox does: a
  // version with any malicious advisory is a malicious version, and all its advisories (vulnerable ones too) are
  // listed under COMPROMISED. The other versions are vulnerable. One line per advisory either way.
  const versionOf = f =>
    `${clean(f.ecosystem)}\u0000${clean(f.name)}\u0000${clean(f.version)}`;
  const maliciousVersions = new Set(
    findings.filter(f => f.isMalicious).map(versionOf)
  );
  const malicious = findings.filter(f => maliciousVersions.has(versionOf(f)));
  const vulnerable = findings.filter(f => !maliciousVersions.has(versionOf(f)));
  const vulnerableVersions = new Set(vulnerable.map(versionOf));
  write(
    `ceviora: ${clean(verdict.status)} (advisory data synced at ${clean(verdict.dataSyncedAt ?? 'never')})`
  );
  write(
    `checked ${request.components.length} package version(s); ${describeSkipped(request.skipped)}`
  );
  if (malicious.length > 0) {
    write('');
    write(
      `COMPROMISED: ${maliciousVersions.size} malicious package version(s) in the lockfile (${malicious.length} ${advisories(malicious.length)})`
    );
    for (const f of malicious)
      write(
        `  ${clean(f.name)}@${clean(f.version)}  ${clean(f.advisoryId)}${f.direct ? '  (direct)' : cameFrom(verdict, f)}`
      );
    write('');
    write('What to do now:');
    for (const step of Array.isArray(verdict.remediation)
      ? verdict.remediation
      : [])
      write(`  - ${clean(step)}`);
  }
  if (vulnerable.length > 0) {
    write('');
    write(
      `${vulnerableVersions.size} known vulnerable package version(s) (${vulnerable.length} ${advisories(vulnerable.length)}):`
    );
    for (const f of vulnerable.slice(0, 50))
      write(
        `  ${clean(f.name)}@${clean(f.version)}  ${clean(f.advisoryId)}${cameFrom(verdict, f)}`
      );
    if (vulnerable.length > 50)
      write(`  ... and ${vulnerable.length - 50} more`);
  }
  if (request?.failOn) {
    if (!appliedFailOn(verdict, request.failOn))
      write(
        `The server did not apply --fail-on ${request.failOn} (an older server?): the severity could not be checked.`
      );
    else if (verdict.severityFailures > 0)
      write(
        `--fail-on ${request.failOn}: ${verdict.severityFailures} ${advisories(verdict.severityFailures)} of the vulnerable versions above ${verdict.severityFailures === 1 ? 'is' : 'are'} ${request.failOn} or higher, or of unknown severity.`
      );
  }
  if (verdict.status === 'stale')
    write(
      'The advisory mirror is out of date: an empty result cannot be trusted.'
    );
  if (verdict.status === 'unknown')
    write(
      `${isCount(verdict.unknown) ? verdict.unknown : clean(verdict.unknown)} package version(s) could not be evaluated.`
    );
  if (contradicts(verdict))
    write(
      'The answer of the server contradicts itself or is not complete (a newer or a broken server?): it is not a result.'
    );
  if (isLimitedVerdict(verdict))
    write(
      `The check reached the limits of one match (${clean(verdict.limit)}): ${leftOut(verdict.notEvaluated)}. The list above is not complete, and no findings file is written for this run (no Issue is opened, updated or closed).`
    );
}

const MAX_RETRIES = 3;
const DEFAULT_RETRY_AFTER_S = 2;
const MIN_ATTEMPT_MS = 5_000;

/** Seconds from a Retry-After header (integer seconds only; a date or garbage is the default), never negative. */
export function retryAfterSeconds(header) {
  const value = typeof header === 'string' ? header.trim() : '';
  return /^\d{1,6}$/.test(value) ? Number(value) : DEFAULT_RETRY_AFTER_S;
}

/**
 * POST with a retry on 429 (the server is running as many checks as it may): waits Retry-After plus a random 0-1 s
 * (jitter, so pipelines that were refused together do not come back together), at most MAX_RETRIES times, and never
 * past `timeoutMs` for the whole call. When the wait plus 5 s for the next attempt does not fit in what is left, the 429 is returned as it is (the
 * caller then reports "could not be checked"). Any other answer, and any error, is returned or thrown at once.
 */
export async function fetchWithRetry(
  fetchImpl,
  url,
  init,
  {
    timeoutMs = TIMEOUT_MS,
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    random = Math.random,
    now = Date.now,
  } = {}
) {
  const deadline = now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(Math.max(1, deadline - now())),
    });
    if (response.status !== 429 || attempt >= MAX_RETRIES) return response;
    const waitMs =
      retryAfterSeconds(response.headers?.get?.('retry-after')) * 1000 +
      Math.floor(random() * 1000);
    // Only when the wait leaves room for the next attempt to answer (a retry with no time left would just time out)
    if (waitMs + MIN_ATTEMPT_MS >= deadline - now()) return response;
    await Promise.resolve(response.body?.cancel?.()).catch(() => {});
    await sleep(waitMs);
  }
}

/** Whether the server applied this --fail-on: it repeats the threshold with a count of the findings it failed. */
export function appliedFailOn(verdict, failOn) {
  return verdict?.failOn === failOn && isCount(verdict?.severityFailures);
}

const KNOWN_STATUSES = new Set([
  'compromised',
  'stale',
  'unknown',
  'vulnerable',
  'clean',
]);

const MAX_ERROR_BODY_BYTES = 4096;
const MAX_ERROR_TEXT = 200;
// The verdict is read up to this size (the limit the GitHub answers have in lib/github-http.mjs). A verdict lists at most
// 5,000 findings (ADR-0023 section 7): about 5 MB in the advisory data of 2026-12, a measure and not a bound (the stored
// limits allow more, TPA-1). A larger answer is refused even with --on-error warn, since its size follows the lockfile
// sent and a refusal that passed could hide a malicious version.
const MAX_VERDICT_BYTES = 32 * 1024 * 1024;

/**
 * `text` without the token: its value as set and as sent (fetch strips the spaces and new lines around a header value),
 * and anything shaped like a Ceviora token.
 */
export function redactToken(text, token = '') {
  let out = String(text);
  for (const value of new Set([token, String(token).trim()]))
    if (value) out = out.split(value).join('[redacted]');
  return out.replace(/cvr_[A-Za-z0-9_-]+/g, '[redacted]');
}

/**
 * The server's own reason for a refusal (`{ error: "..." }`, such as the 422 of a lockfile of another ecosystem than
 * the ref's head; ADR-0032 section 4), as `: <text>`, or '' when there is none. A body over 4 KiB says nothing, and
 * the text goes to CI logs: one line, no control characters or workflow commands, at most 200 characters. The token
 * is never printed, even when something before the server (a proxy, a wrong `CEVIORA_URL`) echoes it back: its value
 * and anything shaped like a Ceviora token are replaced first.
 */
export async function serverError(response, token = '') {
  let text;
  try {
    // A body past 4 KiB is no short reason: nothing is said (lib/read-capped.mjs cancels it where it crosses the limit)
    text = await readCapped(response, MAX_ERROR_BODY_BYTES);
  } catch {
    return '';
  }
  let error;
  try {
    ({ error } = JSON.parse(text));
  } catch {
    return '';
  }
  if (typeof error !== 'string') return '';
  error = redactToken(error, token);
  // Trimmed, then cleaned again: a leading newline must not uncover a workflow command
  const line = clean(clean(error).trim()).slice(0, MAX_ERROR_TEXT);
  return line ? `: ${line}` : '';
}

const isObject = value => value !== null && typeof value === 'object';
const findingsOf = verdict =>
  Array.isArray(verdict?.findings) ? verdict.findings : [];
/**
 * Whether a count of the server is above 0. A list or an object that is not empty is taken as one (Number() of it can
 * throw); contradicts() takes the pass away from every other value of the wrong type.
 */
const isPositive = value =>
  isObject(value) ? Object.keys(value).length > 0 : Number(value) > 0;
/** Any sign of a compromised version: the status, the count, or a finding (whatever the type of its mark). */
const saysMalicious = verdict =>
  verdict?.status === 'compromised' ||
  isPositive(verdict?.malicious) ||
  findingsOf(verdict).some(f => Boolean(f?.isMalicious));

/**
 * Whether the answer contradicts itself or lacks what a result needs, so that it is no reason to pass. The server never
 * sends one (buildVerdict); a newer or broken server, or something in between, could.
 */
function contradicts(verdict) {
  const { status, contractVersion, malicious, vulnerable, unknown } = verdict;
  // Absent is allowed for the version and the counts; what is there has to be right
  if (contractVersion !== undefined && contractVersion !== CONTRACT_VERSION)
    return true;
  if (
    [malicious, vulnerable, unknown].some(n => n !== undefined && !isCount(n))
  )
    return true;
  if (
    !Array.isArray(verdict.findings) ||
    !verdict.findings.every(f => typeof f?.isMalicious === 'boolean')
  )
    return true;
  const found = isPositive(vulnerable) || verdict.findings.length > 0;
  if (saysMalicious(verdict)) return status !== 'compromised';
  if (status === 'clean') return found || isPositive(unknown);
  return status === 'vulnerable' && (!found || isPositive(unknown));
}

/**
 * Whether the list has every finding the answer speaks of: as many as the counts say, and a compromised version when the
 * status says so. The findings file is written from the list, and the Issue of a finding that is missing from it is closed.
 * The server names an advisory once per package version, so a repeated finding does not stand in for a missing one.
 */
function listsAllCounted({ status, findings, malicious = 0, vulnerable = 0 }) {
  const distinct = isMalicious =>
    new Set(
      findings
        .filter(f => f.isMalicious === isMalicious)
        .map(f =>
          JSON.stringify([f.advisoryId, f.ecosystem, f.name, f.version])
        )
    ).size;
  const bad = distinct(true);
  if (status === 'compromised' && bad === 0) return false;
  return bad >= malicious && distinct(false) >= vulnerable;
}

/**
 * Only statuses this version knows are trusted; anything else (a newer server, a broken response) is "could not be
 * checked". Any sign of a malicious version fails whatever the status says, and an answer that contradicts itself never
 * passes.
 */
export function exitCodeFor(
  verdict,
  onError,
  failOnVulnerable = false,
  failOn = null
) {
  if (saysMalicious(verdict)) return EXIT_FAIL;
  if (
    failOnVulnerable &&
    (verdict?.status === 'vulnerable' ||
      isPositive(verdict?.vulnerable) ||
      findingsOf(verdict).length > 0)
  )
    return EXIT_FAIL;
  // A threshold the server applied and that failed decides like --fail-on-vulnerable: before every "cannot decide"
  // branch, so --on-error warn never passes it (ADR-0023 section 6: either flag fails the build)
  if (failOn && appliedFailOn(verdict, failOn) && verdict.severityFailures > 0)
    return EXIT_FAIL;
  const unchecked = onError === 'warn' ? EXIT_PASS : EXIT_UNCHECKED;
  // A match that reached its limits left advisories out: without a malicious finding it decides nothing
  if (isLimitedVerdict(verdict)) return unchecked;
  if (
    !KNOWN_STATUSES.has(verdict?.status) ||
    typeof verdict?.fail !== 'boolean'
  )
    return unchecked;
  if (verdict.status === 'stale' || verdict.status === 'unknown')
    return unchecked;
  // A server that does not know --fail-on drops the key and would answer pass: only its own echo counts
  if (failOn && !appliedFailOn(verdict, failOn)) return unchecked;
  if (verdict.fail) return EXIT_FAIL;
  // Last, so that it only ever takes a pass away
  return contradicts(verdict) ? unchecked : EXIT_PASS;
}

/** Writes the findings of a conclusive verdict for ceviora-issues, unless its list is known to lack some. */
function writeFindings(file, verdict) {
  if (!listsAllCounted(verdict)) {
    process.stdout.write(
      'The answer lists fewer findings than it says it found: no findings file is written for this run (no Issue is opened, updated or closed).\n'
    );
    return;
  }
  try {
    writeFileSync(
      file,
      `${JSON.stringify(withAdvisoryAttribution(findingsFromVerdict(verdict)), null, 2)}\n`
    );
  } catch {
    process.stderr.write('ceviora: the findings file could not be written\n');
  }
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = globalThis.fetch
) {
  // Only on its own: as the value of an option (a branch may be called --help) it must not end a check with 0
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    process.stdout.write(USAGE);
    return EXIT_PASS;
  }
  let options;
  try {
    options = parseArgs(argv, env);
  } catch (error) {
    process.stderr.write(`ceviora: ${error.message}\n`);
    return EXIT_UNCHECKED;
  }
  const unchecked = message => {
    process.stderr.write(`ceviora: the check could not be made: ${message}\n`);
    if (options.onError === 'warn') {
      process.stderr.write('ceviora: continuing because of --on-error warn\n');
      return EXIT_PASS;
    }
    return EXIT_UNCHECKED;
  };
  // A file left by an earlier run must never be read as this run's result: if it cannot be removed, stop
  if (options.findingsOut) {
    try {
      rmSync(options.findingsOut, { force: true });
    } catch {
      return unchecked('the old findings file could not be removed');
    }
  }

  let body;
  try {
    body = buildRequest(options, process.cwd(), env);
  } catch (error) {
    return unchecked(error.message);
  }

  if (options.dryRun) {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    return EXIT_PASS;
  }

  let url;
  try {
    url = serverUrl(env);
  } catch (error) {
    return unchecked(error.message);
  }
  if (!env.CEVIORA_TOKEN) return unchecked('CEVIORA_TOKEN is not set');

  let response;
  try {
    response = await fetchWithRetry(fetchImpl, url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${env.CEVIORA_TOKEN}`,
      },
      body: JSON.stringify(body),
      // Never follow a redirect: it would carry the token to another host
      redirect: 'error',
    });
  } catch (error) {
    return unchecked(
      error.name === 'TimeoutError'
        ? 'the server did not answer in time'
        : 'the server could not be reached'
    );
  }
  if (!response.ok)
    return unchecked(
      `the server answered ${response.status}${await serverError(response, env.CEVIORA_TOKEN)}`
    );

  let verdict;
  try {
    verdict = JSON.parse(await readCapped(response, MAX_VERDICT_BYTES));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      process.stderr.write(
        `ceviora: the check could not be made: the server's answer is larger than ${MAX_VERDICT_BYTES} bytes (not passed even with --on-error warn)\n`
      );
      return EXIT_UNCHECKED;
    }
    return unchecked('the server answered with something that is not JSON');
  }
  if (!verdict || typeof verdict.status !== 'string')
    return unchecked('the server answered without a verdict');

  verdict = {
    ...restoreCrateNames(verdict, body),
    // From this lockfile, never from the server: a lockfile with no direct package does not say which ones are (ADR-0033)
    directKnown: body.components.some(c => c.direct),
  };
  const origins = originsByPackage(body);
  verdict.originsOf = f => origins.get(packageKey(f));
  let shown = true;
  try {
    report(verdict, body);
  } catch {
    shown = false; // a field that is not text: the exit code below still counts what the answer says
    process.stderr.write(
      'ceviora: the answer of the server could not be shown in full\n'
    );
  }
  // Only a conclusive verdict is a result: otherwise no file, so the sync closes nothing
  if (
    options.findingsOut &&
    shown &&
    isConclusiveVerdict(verdict) &&
    !contradicts(verdict)
  )
    writeFindings(options.findingsOut, verdict);
  const code = exitCodeFor(
    verdict,
    options.onError,
    options.failOnVulnerable,
    options.failOn
  );
  return shown || code !== EXIT_PASS
    ? code
    : unchecked('the answer of the server is not one this version can read');
}

// Run when started as a program, however it was started: through a symlink (npm bin), from a path with spaces, on
// Windows. Comparing the raw argv string missed those, and the check then silently did nothing and passed.
function startedDirectly() {
  try {
    return (
      Boolean(process.argv[1]) &&
      import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
    );
  } catch {
    return false;
  }
}

if (startedDirectly()) {
  ignoreClosedPipe();
  // exitCode, not process.exit(): exiting at once drops stdout that is still being written to a pipe (CI logs)
  main().then(code => {
    process.exitCode = code;
  });
}
