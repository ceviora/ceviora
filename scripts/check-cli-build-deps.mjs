#!/usr/bin/env node
// Checks of the release build of @ceviora/cli (.github/workflows/publish.yml of the public repository). No dependencies.
//   node scripts/check-cli-build-deps.mjs --versions <package.json>
//       validates that esbuild and yaml are pinned to exact versions and prints "<esbuild> <yaml>"
//   node scripts/check-cli-build-deps.mjs <package.json> <pnpm-lock.yaml> <package-lock.json>
//       the versions again, then every node_modules/ package that npm installed in the minimal build tree (the platform
//       packages of esbuild included) must be in pnpm-lock.yaml with the same integrity
//   node scripts/check-cli-build-deps.mjs --check-npm <version>
//       npm must be 11.5.1 or later (npm trusted publishing)
// Prints one line per problem and exits 1 when there is one, 2 for a usage error, 0 otherwise. Nothing is sent anywhere.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXACT = /^\d+\.\d+\.\d+$/;
const NPM_MIN = [11, 5, 1];

/** @returns {{ versions: Record<string, string>, problems: string[] }} */
export function checkPinnedVersions(pkg) {
  const versions = {};
  const problems = [];
  for (const name of ['esbuild', 'yaml']) {
    const v = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
    if (typeof v !== 'string') problems.push(`${name} is not in package.json`);
    else if (!EXACT.test(v))
      problems.push(
        `${name} must be pinned to an exact version (found "${v}")`
      );
    else versions[name] = v;
  }
  return { versions, problems };
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The integrity pnpm-lock.yaml records for name@version, or null. */
export function lockIntegrity(pnpmLock, name, version) {
  const key = escapeRe(`${name}@${version}`);
  const m = pnpmLock.match(
    new RegExp(
      `^  '?${key}'?:\\n    resolution: \\{integrity: (sha512-[^,}\\s]+)`,
      'm'
    )
  );
  return m ? m[1] : null;
}

/** Every node_modules/ package of npm's package-lock.json must be in pnpm-lock.yaml with the same integrity. */
export function checkIntegrity(pnpmLock, npmLock) {
  const problems = [];
  const entries = Object.entries(npmLock.packages ?? {}).filter(([path]) =>
    path.includes('node_modules/')
  );
  if (entries.length === 0) problems.push('package-lock.json lists no package');
  for (const [path, entry] of entries) {
    const name = path.slice(
      path.lastIndexOf('node_modules/') + 'node_modules/'.length
    );
    const label = `${name}@${entry.version}`;
    if (typeof entry.integrity !== 'string')
      problems.push(`${label}: package-lock.json has no integrity`);
    else {
      const expected = lockIntegrity(pnpmLock, name, entry.version);
      if (expected === null) problems.push(`${label}: not in pnpm-lock.yaml`);
      else if (expected !== entry.integrity)
        problems.push(`${label}: the integrity differs from pnpm-lock.yaml`);
    }
  }
  return problems;
}

/** npm 11.5.1 or later (major, minor and patch are compared). */
export function npmVersionOk(version) {
  const m = String(version)
    .trim()
    .match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if (v[i] !== NPM_MIN[i]) return v[i] > NPM_MIN[i];
  }
  return true;
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

/** The files of the two file modes, or null for a wrong number of arguments or an option in place of a file. */
function parseInputArgs(args) {
  const versionsOnly = args[0] === '--versions';
  const files = versionsOnly ? args.slice(1) : args;
  if (
    files.length !== (versionsOnly ? 1 : 3) ||
    files.some(f => f.startsWith('-'))
  )
    return null;
  return { versionsOnly, files };
}

function usage() {
  console.error(
    'usage: check-cli-build-deps.mjs --versions <package.json> | <package.json> <pnpm-lock.yaml> <package-lock.json> | --check-npm <version>'
  );
  return 2;
}

/** The `--check-npm <version>` mode: its exit code (2 = usage), or null when `args` is not that mode. */
function checkNpmArg(args) {
  if (args[0] !== '--check-npm') return null;
  if (args.length !== 2) return usage();
  if (npmVersionOk(args[1])) return 0;
  console.error(
    `check-cli-build-deps: npm ${args[1]} is older than 11.5.1 (needed for trusted publishing)`
  );
  return 1;
}

function main(args) {
  const npm = checkNpmArg(args);
  if (npm !== null) return npm;
  const parsed = parseInputArgs(args);
  if (parsed === null) return usage();
  const { versionsOnly, files } = parsed;
  let problems;
  let versions;
  try {
    ({ versions, problems } = checkPinnedVersions(readJson(files[0])));
    if (!versionsOnly && problems.length === 0)
      problems = checkIntegrity(
        readFileSync(files[1], 'utf8'),
        readJson(files[2])
      );
  } catch (error) {
    problems = [
      `could not read an input: ${error instanceof Error ? error.message.split('\n')[0] : 'error'}`,
    ];
  }
  for (const p of problems) console.error(`check-cli-build-deps: ${p}`);
  if (problems.length > 0) return 1;
  if (versionsOnly) console.log(`${versions.esbuild} ${versions.yaml}`);
  return 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = main(process.argv.slice(2));
}
