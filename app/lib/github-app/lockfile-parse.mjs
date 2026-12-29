// The one place that chooses the CLI's parser for a lockfile kind and decides what a LockfileError is. Used by the
// parse thread (lockfile-thread.mjs) and by the in-process `parseLockfile` (lockfile.ts, which the tests and the CLI
// parity check use), so the two cannot drift apart. cli/lib/lockfile.mjs itself stays as it is (it is shipped).
import {
  LockfileError,
  parseCargoLock,
  parsePackageLock,
  parsePnpmLock,
  parsePoetryLock,
  parseUvLock,
} from '../../../cli/lib/lockfile.mjs';
import { parseYarnLockForCheck } from '../../../cli/lib/yarn-lockfile.mjs';

// Every kind the App reads, with the CLI's parser and no options (no index mirror, no scope, no registry setting: the
// App never reads .npmrc, .yarnrc.yml or .cargo/config). A kind that is not here is not read (parseRaw says `ok: false`).
const PARSERS = Object.freeze({
  'pnpm-lock': parsePnpmLock,
  'package-lock': parsePackageLock,
  'uv-lock': parseUvLock,
  'poetry-lock': parsePoetryLock,
  'cargo-lock': parseCargoLock,
  'yarn-lock': parseYarnLockForCheck,
});

/**
 * `{ ok: true, components, skipped }`, or `{ ok: false }` for a lockfile that is not understood (a LockfileError).
 * Anything else the parser throws is a bug and is thrown on.
 */
export function parseRaw(kind, content) {
  if (typeof kind !== 'string' || !Object.hasOwn(PARSERS, kind))
    return { ok: false };
  try {
    const parsed = PARSERS[kind](content);
    return {
      ok: true,
      components: parsed.components,
      skipped: parsed.skipped,
      ...(parsed.paths ? { paths: parsed.paths } : {}),
      ...(parsed.originsFailed ? { originsFailed: true } : {}),
    };
  } catch (error) {
    if (error instanceof LockfileError) return { ok: false };
    throw error;
  }
}
