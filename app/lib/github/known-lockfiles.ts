/**
 * The root lockfile names the App knows: the ones it reads (READABLE_LOCKFILES; LOCKFILE_NAMES is the original npm pair)
 * and the ones it knows by name but does not read, or reads only while their ecosystem is synced (UNREAD_LOCKFILES:
 * uv.lock, poetry.lock, Cargo.lock and yarn.lock are also there). Pure data with a type-only import, so the screen can import it (lockfile.ts imports the
 * isolated thread and is server-only). KNOWN_LOCKFILE_NAMES is the one table the stored lockfile columns are read
 * against (lockfile-detail.ts, ADR-0026 section 11).
 */
import type { CheckRequest } from '@/app/lib/supply-chain/contract';

/** The npm lockfiles of the original table (LOCKFILE_NAMES). */
export type NpmLockfileKind = Extract<
  CheckRequest['lockfileKind'],
  'pnpm-lock' | 'package-lock'
>;

/** Every lockfile kind the App can read (ADR-0032 section 7): the kinds of the check contract. */
export type AppLockfileKind = CheckRequest['lockfileKind'];

/** The root files the App path reads, in the order they are preferred. */
export const LOCKFILE_NAMES: ReadonlyArray<{
  name: string;
  kind: NpmLockfileKind;
}> = [
  { name: 'pnpm-lock.yaml', kind: 'pnpm-lock' },
  { name: 'package-lock.json', kind: 'package-lock' },
];

/** The ecosystem keys of the OSV sync (`EcosystemKey` of app/lib/supply-chain/ecosystems, a test checks the match). */
export type LockfileEcosystem = 'npm' | 'pypi' | 'crates.io';

/**
 * The root files the App can read (ADR-0032 section 7, ADR-0033 section 3), in the order they are preferred:
 * pnpm-lock.yaml > package-lock.json > uv.lock > poetry.lock > Cargo.lock > yarn.lock (last, so that reading it changed
 * the lockfile of no repository that was already matched). Whether one is read also depends on the ecosystem being
 * synced (the worker's OSV_SYNC_ECOSYSTEMS) and on the project's ecosystem (lockfile-select.ts). LOCKFILE_NAMES above
 * stays the npm pair, and so do the other tables below (their values); only CHECKED_LOCKFILE_NAMES is these.
 */
export const READABLE_LOCKFILES: ReadonlyArray<{
  name: string;
  kind: AppLockfileKind;
  ecosystem: LockfileEcosystem;
}> = [
  { name: 'pnpm-lock.yaml', kind: 'pnpm-lock', ecosystem: 'npm' },
  { name: 'package-lock.json', kind: 'package-lock', ecosystem: 'npm' },
  { name: 'uv.lock', kind: 'uv-lock', ecosystem: 'pypi' },
  { name: 'poetry.lock', kind: 'poetry-lock', ecosystem: 'pypi' },
  { name: 'Cargo.lock', kind: 'cargo-lock', ecosystem: 'crates.io' },
  { name: 'yarn.lock', kind: 'yarn-lock', ecosystem: 'npm' },
];

/**
 * Names the App does not read, or reads only while their ecosystem is synced (uv.lock, poetry.lock, Cargo.lock and
 * yarn.lock are also here; see READABLE_LOCKFILES): a repository that has one is
 * `unsupported-lockfile`, not `no-lockfile`, so a repository whose dependencies were never matched is not shown as one
 * without dependencies. The names are exact (case and place): `cargo.lock` or `sub/Cargo.lock` is not one. The screen
 * shows the fixed wording of the status only, never a name read from a tree. `ecosystem` tells a lockfile of another npm
 * tool (bun.lock: npm dependencies that are not known) from one of another ecosystem (no npm dependency).
 */
export const UNREAD_LOCKFILES: ReadonlyArray<{
  name: string;
  ecosystem: string;
}> = [
  { name: 'yarn.lock', ecosystem: 'npm' },
  { name: 'npm-shrinkwrap.json', ecosystem: 'npm' },
  { name: 'bun.lock', ecosystem: 'npm' },
  { name: 'bun.lockb', ecosystem: 'npm' },
  { name: 'uv.lock', ecosystem: 'PyPI' },
  { name: 'poetry.lock', ecosystem: 'PyPI' },
  { name: 'Pipfile.lock', ecosystem: 'PyPI' },
  { name: 'pdm.lock', ecosystem: 'PyPI' },
  { name: 'requirements.txt', ecosystem: 'PyPI' },
  { name: 'Cargo.lock', ecosystem: 'crates.io' },
  { name: 'go.sum', ecosystem: 'Go' },
  { name: 'Gemfile.lock', ecosystem: 'RubyGems' },
  { name: 'composer.lock', ecosystem: 'Packagist' },
  { name: 'packages.lock.json', ecosystem: 'NuGet' },
  { name: 'gradle.lockfile', ecosystem: 'Maven' },
  { name: 'pubspec.lock', ecosystem: 'Pub' },
  { name: 'mix.lock', ecosystem: 'Hex' },
  { name: 'Package.resolved', ecosystem: 'SwiftURL' },
];

/** The names of UNREAD_LOCKFILES. */
export const UNSUPPORTED_LOCKFILE_NAMES: readonly string[] =
  UNREAD_LOCKFILES.map(lockfile => lockfile.name);

/** Every root lockfile name the App knows (read or not): the only values the lockfile columns may hold. */
export const KNOWN_LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  ...LOCKFILE_NAMES.map(lockfile => lockfile.name),
  ...UNSUPPORTED_LOCKFILE_NAMES,
]);

/**
 * The names a checked lockfile may have: the names the App can read (READABLE_LOCKFILES). A name the App does not
 * read (bun.lock) is never shown as checked, even if a row holds it.
 */
export const CHECKED_LOCKFILE_NAMES: ReadonlySet<string> = new Set(
  READABLE_LOCKFILES.map(lockfile => lockfile.name)
);
