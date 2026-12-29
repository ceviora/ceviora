/**
 * The lockfile reader of the App path (ADR-0026 section 6): a thin wrapper over the CLI's parser
 * (`cli/lib/lockfile.mjs`, which stays as it is), so that the CLI and the server read a lockfile the same way. It
 * builds the same `components` / `skipped` / `lockfileKind` as `buildRequest` in `cli/ceviora-check.mjs`, without the
 * parts that need a working directory (`.npmrc` is never read).
 */
import { z } from 'zod';
import { logger } from '@/app/lib/monitoring/logger';
import { parseRaw } from './lockfile-parse.mjs';
import { runInThread, threadScript, type ThreadEnd } from './isolated-thread';
import type { CheckRequest } from '@/app/lib/supply-chain/contract';
import {
  LOCKFILE_NAMES,
  UNREAD_LOCKFILES,
  UNSUPPORTED_LOCKFILE_NAMES,
  type AppLockfileKind,
} from './lockfile-names';
import {
  chooseReadable,
  knownRootNames,
  type SelectOptions,
} from './lockfile-select';

export {
  LOCKFILE_NAMES,
  UNREAD_LOCKFILES,
  UNSUPPORTED_LOCKFILE_NAMES,
  type AppLockfileKind,
} from './lockfile-names';

/** The lockfiles that are read line by line. */
const LINE_FORMATS: ReadonlySet<AppLockfileKind> = new Set([
  'pnpm-lock',
  'yarn-lock',
]);

/**
 * The longest line such a lockfile may have. pnpm and yarn write short lines; a longer one is not a lockfile worth reading (and
 * a parser pass over a very long line is where a pattern could be made slow, SEC-1). The check is linear.
 */
export const MAX_LINE_CHARS = 16 * 1024;

function hasLongLine(content: string, max: number): boolean {
  let start = 0;
  while (start < content.length) {
    const end = content.indexOf('\n', start);
    const stop = end === -1 ? content.length : end;
    if (stop - start > max) return true;
    start = stop + 1;
  }
  return false;
}

/**
 * Why a lockfile was not read. `unsupported` is the input's doing (a format that is not understood, a heap that ran out,
 * a result that is not one): the repository is `unsupported-lockfile`. `timeout` is not (a heavy lockfile or a loaded
 * machine): the sync records an `error` and clears the mark, so only the next push or the daily reconcile tries again.
 * `thread-failed` is not the input's either (a thread that did not start): the sync fails with `error`, keeps the mark
 * and tries again after the pause (LockfileParseError).
 */
export type ParseFailure = 'unsupported' | 'timeout' | 'thread-failed';

export type ParsedLockfile =
  | {
      ok: true;
      components: CheckRequest['components'];
      skipped: Record<string, number>;
      paths?: unknown;
      originsFailed?: boolean;
    }
  | { ok: false; reason: ParseFailure; detail?: string };

/** Thrown by the sync for a failure that is not the input's (see ParseFailure). The reason is a fixed code. */
export class LockfileParseError extends Error {
  constructor(readonly reason: Exclude<ParseFailure, 'unsupported'>) {
    super(`lockfile parse: ${reason}`);
    this.name = 'LockfileParseError';
  }
}

interface RawParse {
  components: CheckRequest['components'];
  skipped: Record<string, number>;
  /** Where the packages come from (ADR-0033 section 2): checked by the check itself. */
  paths?: unknown;
  /** An error stopped the working out of `paths` (a bug): the sync logs it, and the packages are checked. */
  originsFailed?: boolean;
}

/** What the thread posts back: its own check (CRO-1), the thread is not trusted to send the right shape. */
const ThreadMessageSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    components: z.array(
      z.looseObject({ name: z.string(), version: z.string() })
    ),
    skipped: z.record(z.string(), z.number()),
    paths: z.unknown().optional(),
    originsFailed: z.boolean().optional(),
  }),
  z.object({ ok: z.literal(false) }),
]);

const unsupported = (detail?: string): ParsedLockfile => ({
  ok: false,
  reason: 'unsupported',
  ...(detail && { detail }),
});

/** The parser's result to `ParsedLockfile`: `buildRequest`'s rule that nothing checkable but something skipped is an error. */
function finish(parsed: RawParse): ParsedLockfile {
  const skippedTotal = Object.values(parsed.skipped).reduce(
    (sum, n) => sum + n,
    0
  );
  if (parsed.components.length === 0 && skippedTotal > 0)
    return unsupported('nothing-checkable');
  return {
    ok: true,
    components: parsed.components,
    skipped: parsed.skipped,
    ...(parsed.paths === undefined ? {} : { paths: parsed.paths }),
    ...(parsed.originsFailed ? { originsFailed: true } : {}),
  };
}

/**
 * What `buildRequest` extracts from a lockfile's text, in this thread. The sync reads lockfiles with
 * `parseLockfileIsolated`; this one is for the tests and the parity check with the CLI. Both use `parseRaw`.
 */
export function parseLockfile(
  kind: AppLockfileKind,
  content: string
): ParsedLockfile {
  if (LINE_FORMATS.has(kind) && hasLongLine(content, MAX_LINE_CHARS))
    return unsupported('long-line');
  const raw = parseRaw(kind, content) as
    ({ ok: true } & RawParse) | { ok: false };
  return raw.ok ? finish(raw) : unsupported('format');
}

/** A lockfile that takes longer than this to parse is not one worth reading (a normal one takes well under a second). */
export const PARSE_TIMEOUT_MS = 10_000;
/**
 * Heap of the parse thread. The memory the worker may use for parsing is `SYNC_CONCURRENCY x (PARSE_HEAP_MB + 32 young
 * generation)` = 2 x 224 MB = 448 MB, and with the worker's own use (about 200 MB) it stays under the container's 1 GB
 * (docs/docker.md). A lockfile of the byte cap (10 MiB) parses below this (a test builds one).
 */
export const PARSE_HEAP_MB = 192;
/** The name of the thread's script without its extension: the entry name in scripts/build-server.mjs (a test checks it). */
export const LOCKFILE_THREAD_ENTRY = 'lockfile-parse-thread';

export interface IsolatedParseOptions {
  timeoutMs?: number;
  heapMb?: number;
  /** Aborting ends the thread and rejects with the signal's reason. */
  signal?: AbortSignal;
  /** The thread's script. Tests only: the default is the one built (dist) or the source (development, tests). */
  script?: string;
}

/**
 * `parseLockfile` in its own thread (SEC-1): the parser is synchronous, so a slow input would hold the worker's event
 * loop (and its heartbeat). The thread has a time limit and a heap limit; when it exceeds one it is terminated and the
 * result says why (`ParseFailure`). It gets no environment. The worker process is never affected. The line check
 * stays here: it is linear and needs no thread.
 */
export async function parseLockfileIsolated(
  kind: AppLockfileKind,
  content: string,
  options: IsolatedParseOptions = {}
): Promise<ParsedLockfile> {
  if (LINE_FORMATS.has(kind) && hasLongLine(content, MAX_LINE_CHARS))
    return unsupported('long-line');
  const end = await runInThread(
    options.script ??
      threadScript(LOCKFILE_THREAD_ENTRY, 'lockfile-thread.mjs'),
    { kind, content },
    {
      timeoutMs: options.timeoutMs ?? PARSE_TIMEOUT_MS,
      heapMb: options.heapMb ?? PARSE_HEAP_MB,
      signal: options.signal,
    }
  );
  const result = lockfileOfThread(end);
  if (result.ok === false)
    logger.warn('GitHub App lockfile parse ended without a result', {
      metadata: { kind, reason: result.reason, detail: result.detail },
    });
  return result;
}

function lockfileOfThread(end: ThreadEnd): ParsedLockfile {
  switch (end.kind) {
    case 'timeout':
      return { ok: false, reason: 'timeout' };
    case 'heap':
      return unsupported('heap');
    case 'thread-failed':
      return { ok: false, reason: 'thread-failed', detail: end.detail };
  }
  const checked = ThreadMessageSchema.safeParse(end.message);
  if (!checked.success) return unsupported('bad-message');
  if (!checked.data.ok) return unsupported('format');
  try {
    // The thread runs the CLI's parser, whose entries have the component shape; the schema above checks the parts that
    // `finish` reads. The check request's own schema validates the rest before the check.
    return finish(checked.data as unknown as RawParse);
  } catch {
    return unsupported('bad-message');
  }
}

export interface TreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

export type LockfileFinding =
  | {
      found: 'file';
      file: { name: string; kind: AppLockfileKind };
      entry: TreeEntry;
    }
  | { found: 'none' | 'unsupported' | 'truncated' };

/** True when the root tree has an npm lockfile of UNREAD_LOCKFILES (yarn.lock, bun.lock, ...). */
export function hasUnreadNpmLockfile(tree: {
  tree: readonly TreeEntry[];
}): boolean {
  const paths = new Set(tree.tree.map(entry => entry.path));
  return UNREAD_LOCKFILES.some(
    lockfile => lockfile.ecosystem === 'npm' && paths.has(lockfile.name)
  );
}

/**
 * Which lockfile of a root tree is read: pure, so the choice is the same wherever it is made. Without options only the
 * two npm lockfiles of LOCKFILE_NAMES are read, exactly as before ADR-0032 section 7. With
 * options the first readable blob whose ecosystem is synced and the head's is read (lockfile-select.ts). The call
 * without options is the npm-only form, kept for the older callers and tests: the sync always passes options.
 */
export function findLockfile(
  tree: {
    truncated: boolean;
    tree: readonly TreeEntry[];
  },
  options?: SelectOptions
): LockfileFinding {
  if (tree.truncated) return { found: 'truncated' };
  const chosen = options
    ? chooseReadable(tree.tree, options)
    : LOCKFILE_NAMES.find(({ name }) =>
        tree.tree.some(e => e.path === name && e.type === 'blob')
      );
  if (chosen) {
    const entry = tree.tree.find(
      e => e.path === chosen.name && e.type === 'blob'
    ) as TreeEntry;
    return {
      found: 'file',
      file: { name: chosen.name, kind: chosen.kind },
      entry,
    };
  }
  // Without options a directory named like an npm lockfile is not a known name (as before); with options every name of
  // the readable table counts, as it does for the stored columns
  const names = new Set(tree.tree.map(entry => entry.path));
  const known = options
    ? knownRootNames(tree.tree).length > 0
    : UNSUPPORTED_LOCKFILE_NAMES.some(name => names.has(name));
  return known ? { found: 'unsupported' } : { found: 'none' };
}
