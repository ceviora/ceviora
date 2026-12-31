// Scanner, suppression, output formats and the command line of `ceviora-credentials`.
//
// Everything runs on this machine: nothing is sent to a server or to any other host, and there are no dependencies.
//
// A secret VALUE never leaves scanLines(): findings carry the rule, the place and a fingerprint, and nothing else
// derived from the value or from the line. No excerpt, no prefix, no length, and no hash of the value (salted or not):
// a hash would let anyone holding a leaked report check guesses against it. The fingerprint is
//   sha256(JSON.stringify([rule, path, normalised line, unverified]))
// where the line is normalised before it is hashed: every detected span (a private key from its header to -----END or
// the end of the line) becomes ***, and so does every run of 16 or more of [A-Za-z0-9+/=_.~-]: a password or a key
// the rules do not know, on the line of a detected one, is usually such a run. This is a reduction, not a guarantee:
// a value shorter than 16 characters, one with characters outside that set, or one split by a space or a quote stays
// in the hashed text. (JSON, so no concatenation can be ambiguous.) It does not depend on the value, survives a line moving, and changes when the
// surrounding code changes. Two secrets of one rule on identical lines of a file share a fingerprint.
// The issue key is findingKey([rule, fingerprint]).
//
// The default text and json output give only counts and rule ids, because whether the repository is public cannot
// be known offline: paths and lines are printed with --show-details (never together with --public). SARIF always has
// the details: code scanning shows them only to people with access to the repository.
//
// git is run with execFile (the file list) and spawn (the history stream, which execFile would buffer): never through
// a shell, with fixed arguments, a cleaned environment (no GIT_DIR / GIT_WORK_TREE, no system config, no replace
// objects), and with external diff drivers, textconv, signature display and fsmonitor switched off.

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { KEY_START } from './key-text.mjs';
import { lastKeyLine } from './private-key.mjs';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { findingKey } from './findings.mjs';
import {
  COMMON_REVOKE,
  lowerSeverity,
  RULES,
  placeholderReason,
} from './secret-rules.mjs';
import { logLine } from './unsafe-chars.mjs';

const execFileAsync = promisify(execFile);

export const EXIT_CLEAN = 0;
export const EXIT_FOUND = 1;
export const EXIT_UNCHECKED = 2;

export const MAX_FILE_BYTES = 1024 * 1024;
// a line longer than the window is scanned in overlapping windows, never cut
const WINDOW_CHARS = 20_000;
// longer than any token (a JWT with claims runs to a few thousand characters)
const WINDOW_OVERLAP = 8_192;
// a NUL in the first bytes of a file makes it binary, the rule git and the working tree scan both use
const BINARY_PROBE_BYTES = 8_000;
const MAX_GLOBS = 1_000;
const MAX_GLOB_CHARS = 256;
const MANY_SUPPRESSED = 50;
const MAX_HUNK_LINES = 2_000;
// lines around a change that the history scan reads as well: a key whose header did not change is found by its new body
const CONTEXT_LINES = 40;
const MAX_LOCATIONS = 20;
export const IGNORE_FILE = '.ceviora-credentials-ignore';
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'out',
  'coverage',
  '.turbo',
]);
const SKIP_BUNDLES = /\.(?:min|bundle|chunk)\.[cm]?js$|\.map$/;
const BINARY_EXT =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|wasm|so|dll|dylib|exe|bin|class|pyc|sqlite3?|db)$/i;
const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const INLINE_IGNORE = /ceviora-credentials-ignore(?!-next-line)/;
const NEXT_LINE_IGNORE = /ceviora-credentials-ignore-next-line/;
const FINGERPRINT = /^(?:[a-z0-9-]+:)?([0-9a-f]{64})$/;

const RULES_BY_ID = new Map(RULES.map(rule => [rule.id, rule]));

// ---------------------------------------------------------------------------------------------------------------
// Scanning lines

function collectSpans(text, ctx, entropy, offset, spans) {
  const lower = text.toLowerCase();
  for (const rule of RULES) {
    if (rule.optIn && !entropy) continue;
    if (rule.keywords.length > 0 && !rule.keywords.some(k => lower.includes(k)))
      continue;
    for (const match of text.matchAll(rule.regex)) {
      const [start, matchEnd] = match.indices[rule.group];
      const secret = text.slice(start, matchEnd);
      const lineEnd = matchEnd + offset; // `text` can be a window of the line
      if (rule.validate && !rule.validate(secret, ctx, match, lineEnd))
        continue;
      const verified = rule.verify
        ? rule.verify(secret, ctx, lineEnd, match)
        : Boolean(rule.checksummed);
      // a verified token is a real token whatever words it contains; a private key's body was judged in validate()
      if (
        !verified &&
        !rule.extend &&
        placeholderReason(
          secret,
          text.slice(Math.max(0, start - 2), start),
          text.slice(matchEnd, matchEnd + 2)
        )
      )
        continue;
      // a checksum that does not verify is reported, one severity lower: the algorithm may be wrong, not the token
      const end = rule.extend ? rule.extend(text, matchEnd, secret) : matchEnd;
      spans.push({
        rule,
        start: start + offset,
        end: end + offset,
        header: lineEnd,
        loose:
          rule.inLine !== undefined &&
          (!verified || !rule.inLine(ctx.lines[ctx.index], lineEnd, secret)),
        unverified: rule.verify ? !verified : false,
      });
    }
  }
}

function findSpans(line, ctx, entropy) {
  const spans = [];
  if (line.length <= WINDOW_CHARS) collectSpans(line, ctx, entropy, 0, spans);
  else {
    // overlapping windows: a secret shorter than the overlap is whole in at least one of them
    for (let start = 0; ; start += WINDOW_CHARS - WINDOW_OVERLAP) {
      collectSpans(
        line.slice(start, start + WINDOW_CHARS),
        ctx,
        entropy,
        start,
        spans
      );
      if (start + WINDOW_CHARS >= line.length) break;
    }
  }
  // overlapping matches: the higher priority wins (a GCP key is also a private key; a token is also high-entropy)
  spans.sort(
    (a, b) =>
      b.rule.priority - a.rule.priority || a.start - b.start || a.end - b.end
  );
  const kept = []; // in the order of the line, none overlaps another
  const place = span => {
    let low = 0;
    let high = kept.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (kept[middle].end <= span.start) low = middle + 1;
      else high = middle;
    }
    const free = low === kept.length || span.end <= kept[low].start;
    if (free) kept.splice(low, 0, span);
    return free;
  };
  // A header whose body is not in its line, or not in sight, says nothing about the rest of the line. It comes last, and
  // with another secret behind it, it is the header alone.
  for (const span of spans) if (!span.loose) place(span);
  for (const span of spans)
    if (span.loose && !place(span)) place({ ...span, end: span.header });
  return kept;
}

/** `line` with the spans replaced by `replace(span)`; also where each replacement ends in the result. */
function redact(line, spans, replace) {
  let text = '';
  let cursor = 0;
  const ends = [];
  for (const span of spans) {
    text += line.slice(cursor, span.start) + replace(span, line);
    ends.push(text.length);
    cursor = span.end;
  }
  return { text: text + line.slice(cursor), ends };
}

/** The line as it is hashed: detected spans and every long token-like run replaced by a fixed string. */
function normalizeLine(line, spans) {
  return redact(line, spans, () => '***')
    .text.replace(/[A-Za-z0-9+/=_.~-]{16,}/g, '***')
    .trim();
}

/** Does a key start in the context line `index` and have a new line below it? */
function startsNewKey(lines, index, isNew) {
  if (lines[index].search(KEY_START) === -1) return false;
  const last = lastKeyLine(lines, index);
  for (let i = index + 1; i <= last; i++) if (isNew(i)) return true;
  return false;
}

/**
 * Findings in `lines` (the lines of one file, or of one hunk of added lines). `firstLine` is the number of lines[0].
 * Findings are {ruleId, severity, unverified, path, line, fingerprint}; nothing of the secret or of the line is kept.
 * `isNew(i)` says whether lines[i] was added by the commit; the other lines are context. A finding on a context line
 * counts only for a private key that has a new line further down.
 */
export function scanLines(
  lines,
  { path, firstLine = 1, entropy = false, isNew = () => true }
) {
  const findings = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length < 8) continue;
    if (
      INLINE_IGNORE.test(line) ||
      (i > 0 && NEXT_LINE_IGNORE.test(lines[i - 1]))
    )
      continue;
    if (!isNew(i) && !startsNewKey(lines, i, isNew)) continue;
    const spans = findSpans(line, { lines, index: i, path }, entropy).filter(
      span => isNew(i) || span.rule.id === 'private-key'
    );
    if (spans.length === 0) continue;
    const masked = normalizeLine(line, spans);
    // `unverified` is part of it: a fixture line suppressed by its fingerprint is found again when a real token
    // (whose checksum verifies) is pasted over the fake one
    const known = new Map(); // a line can hold thousands of findings of one rule
    const fingerprint = (rule, unverified) => {
      const key = `${rule} ${unverified}`;
      if (!known.has(key))
        known.set(
          key,
          createHash('sha256')
            .update(JSON.stringify([rule, path, masked, unverified]))
            .digest('hex')
        );
      return known.get(key);
    };
    for (const span of spans) {
      findings.push({
        ruleId: span.rule.id,
        severity: span.unverified
          ? lowerSeverity(span.rule.severity)
          : span.rule.severity,
        unverified: span.unverified,
        path,
        line: firstLine + i,
        fingerprint: fingerprint(span.rule.id, span.unverified),
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------------------
// Suppression: .ceviora-credentials-ignore and --baseline

function globToRegExp(glob) {
  // runs of ** (and **/**/) mean the same as one: collapsing them keeps the expression linear
  let g = glob
    .trim()
    .replace(/\*{2,}/g, '**')
    .replace(/(?:\*\*\/)+/g, '**/');
  const anchored = g.startsWith('/');
  if (anchored) g = g.slice(1);
  const dirOnly = g.endsWith('/');
  if (dirOnly) g = g.slice(0, -1);
  const hasSlash = g.includes('/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const prefix = anchored || hasSlash ? '^' : '(?:^|.*/)';
  return new RegExp(`${prefix}${re}${dirOnly ? '/.*$' : '(?:$|/.*$)'}`);
}

/**
 * Lines of .ceviora-credentials-ignore: `#` comments, a fingerprint, or a path glob (gitignore style, no negation).
 * `warnings` says what a reader of a CI log should look at: a glob that matches everything, a glob that was refused
 * (too many, too long).
 */
export function parseIgnoreFile(text) {
  const globs = [];
  const fingerprints = new Set();
  const warnings = [];
  for (const raw of text.split(/\r?\n/)) {
    const entry = raw.trim();
    if (entry === '' || entry.startsWith('#')) continue;
    const fingerprint = FINGERPRINT.exec(entry)?.[1];
    if (fingerprint) {
      fingerprints.add(fingerprint);
      continue;
    }
    if (globs.length >= MAX_GLOBS || entry.length > MAX_GLOB_CHARS) {
      warnings.push(
        `${IGNORE_FILE}: an entry was not used (more than ${MAX_GLOBS} globs, or longer than ${MAX_GLOB_CHARS} characters)`
      );
      continue;
    }
    if (/^[*/]+$/.test(entry))
      warnings.push(`${IGNORE_FILE}: the glob ${entry} suppresses every file`);
    globs.push(globToRegExp(entry));
  }
  return {
    globs,
    fingerprints,
    warnings,
    isIgnoredPath: path => globs.some(g => g.test(path)),
  };
}

/**
 * A baseline is a list of known fingerprints: JSON (array of strings, of this tool's json items, or {fingerprints})
 * or one per line. `invalid` counts the entries that are not fingerprints (they suppress nothing).
 */
export function parseBaseline(text) {
  const trimmed = text.trim();
  let entries;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let data;
    try {
      data = JSON.parse(trimmed);
    } catch {
      // not the parser's message: it can quote a part of the file
      throw new Error('the baseline is not valid JSON');
    }
    const list = Array.isArray(data) ? data : data?.fingerprints;
    if (!Array.isArray(list))
      throw new Error(
        'baseline JSON must be an array or {"fingerprints": [...]}'
      );
    entries = list.map(item => (typeof item === 'string' ? item : item?.key));
  } else {
    entries = trimmed
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l !== '' && !l.startsWith('#'));
  }
  const fingerprints = new Set();
  let invalid = 0;
  for (const entry of entries) {
    const fingerprint =
      typeof entry === 'string' ? FINGERPRINT.exec(entry)?.[1] : undefined;
    if (fingerprint) fingerprints.add(fingerprint);
    else invalid++;
  }
  return { fingerprints, invalid };
}

// ---------------------------------------------------------------------------------------------------------------
// Files and history

function normalize(path) {
  return path.split('\\').join('/');
}

/** The environment of every git call: no GIT_* from the caller (GIT_DIR, GIT_WORK_TREE...), no system config. */
function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env))
    if (!key.startsWith('GIT_')) env[key] = value;
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1', // a partial clone must not fetch missing objects: the scan makes no network calls
    LC_ALL: 'C', // the "not a git repository" test below reads git's message
  };
}

const GIT_FIXED = [
  '--no-replace-objects',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=off',
  '-c',
  'log.showSignature=false',
  '-c',
  'diff.suppressBlankEmpty=false', // the lines of the history are counted
];

function git(root, args) {
  return execFileAsync(
    'git',
    [...GIT_FIXED.slice(0, 1), '-C', root, ...GIT_FIXED.slice(1), ...args],
    {
      maxBuffer: 512 * 1024 * 1024,
      env: gitEnv(),
    }
  );
}

function firstLine(text) {
  return (
    String(text ?? '')
      .trim()
      .split('\n')[0] ?? ''
  );
}

function walk(root, dir = '', out = []) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, rel, out);
    } else if (entry.isFile() && !SKIP_BUNDLES.test(entry.name)) out.push(rel);
  }
  return out;
}

/**
 * Tracked files when `root` is in a git work tree. A directory walk (without node_modules, .git and bundles) only when
 * git says "not a git repository"; any other git failure is an error: a walk would silently scan a different set.
 */
export async function listFiles(root) {
  let inside;
  try {
    inside = (
      await git(root, ['rev-parse', '--is-inside-work-tree'])
    ).stdout.trim();
  } catch (error) {
    if (/not a git repository/i.test(String(error.stderr ?? '')))
      return { mode: 'walk', files: walk(root) };
    throw new Error(
      `git failed: ${firstLine(error.stderr) || error.code || error.message}`
    );
  }
  if (inside !== 'true') return { mode: 'walk', files: walk(root) };
  try {
    const { stdout } = await git(root, ['ls-files', '-z']);
    const files = stdout
      .split('\0')
      .filter(Boolean)
      .map(normalize)
      .filter(path => !SKIP_BUNDLES.test(path));
    return { mode: 'git', files };
  } catch (error) {
    throw new Error(
      `git ls-files failed: ${firstLine(error.stderr) || error.message}`
    );
  }
}

function readTextFile(root, path, stats) {
  if (BINARY_EXT.test(path)) {
    stats.skippedBinary++;
    return null;
  }
  const full = join(root, path);
  let info;
  try {
    info = lstatSync(full);
  } catch (error) {
    if (error.code !== 'ENOENT') stats.unreadable++; // a tracked file that was deleted is not an error
    return null;
  }
  if (!info.isFile()) return null; // symlinks are never followed out of the tree
  if (info.size > MAX_FILE_BYTES) {
    stats.skippedLarge++;
    return null;
  }
  try {
    const buffer = readFileSync(full);
    if (buffer.subarray(0, 8000).includes(0)) {
      stats.skippedBinary++;
      return null;
    }
    return buffer.toString('utf8');
  } catch {
    stats.unreadable++;
    return null;
  }
}

export function newStats() {
  return {
    files: 0,
    skippedBinary: 0,
    skippedBinaryHistory: 0,
    skippedLarge: 0,
    unreadable: 0,
    ignoredPaths: 0,
    history: false,
  };
}

/** A scan that skipped something it should have read says nothing about the rest: it is incomplete. */
export function isIncomplete(stats) {
  return stats.unreadable > 0 || stats.skippedLarge > 0;
}

export function scanTree(
  root,
  files,
  { entropy = false, isIgnoredPath = () => false } = {},
  stats = newStats()
) {
  const findings = [];
  for (const path of files) {
    if (isIgnoredPath(path)) {
      stats.ignoredPaths++;
      continue;
    }
    const text = readTextFile(root, path, stats);
    if (text === null) continue;
    stats.files++;
    findings.push(...scanLines(text.split(/\r?\n/), { path, entropy }));
  }
  return findings;
}

/**
 * The lines of a stream, split on \n only (a trailing \r is dropped). readline also splits on a lone \r, which cuts a
 * diff line in two and loses the second half: a file with CR line ends, or a \r inside a line, would hide its secrets.
 */
async function* lineStream(stream) {
  stream.setEncoding('utf8');
  let rest = '';
  for await (const chunk of stream) {
    let from = 0;
    let at = (rest += chunk).indexOf('\n', rest.length - chunk.length);
    while (at !== -1) {
      yield rest.slice(from, at).replace(/\r$/, '');
      from = at + 1;
      at = rest.indexOf('\n', from);
    }
    rest = rest.slice(from);
  }
  if (rest !== '') yield rest.replace(/\r$/, '');
}

const C_ESCAPES = {
  97: 7,
  98: 8,
  102: 12,
  110: 10,
  114: 13,
  116: 9,
  118: 11,
  34: 34,
  92: 92,
};

/** A path as git prints it: plain, or in double quotes with C escapes (\t, \n, \", \\, \NNN octal bytes). */
export function unquoteGitPath(text) {
  if (!(text.length >= 2 && text.startsWith('"') && text.endsWith('"')))
    return text;
  const input = Buffer.from(text.slice(1, -1));
  const bytes = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i] !== 0x5c) {
      bytes.push(input[i]);
      continue;
    }
    const octal = input.subarray(i + 1, i + 4).toString('latin1');
    if (/^[0-7]{3}$/.test(octal)) {
      bytes.push(parseInt(octal, 8) & 0xff);
      i += 3;
    } else if (C_ESCAPES[input[i + 1]] !== undefined) {
      bytes.push(C_ESCAPES[input[i + 1]]);
      i += 1;
    } else bytes.push(input[i]);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The path of a `+++ b/<path>` header: unquoted, without git's trailing TAB (added after a path with spaces). */
function diffPath(header) {
  const raw = header.slice(4);
  const text = raw.startsWith('"')
    ? unquoteGitPath(raw)
    : raw.replace(/\t.*$/, '');
  return text === '/dev/null' ? null : text.replace(/^b\//, '');
}

/**
 * The history can only be scanned when this clone holds all of it: a shallow clone has less history than the repository,
 * and a partial clone (a filter, a promisor remote) would make git fetch the missing objects over the network.
 */
async function assertCompleteHistory(root) {
  const shallow = (
    await git(root, ['rev-parse', '--is-shallow-repository'])
  ).stdout.trim();
  if (shallow === 'true')
    throw new Error(
      'the repository is shallow, so its history is incomplete (git fetch --unshallow)'
    );
  let partial = '';
  try {
    partial = (
      await git(root, [
        'config',
        '--get-regexp',
        '^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$',
      ])
    ).stdout.trim();
  } catch {
    partial = ''; // git config exits 1 when no key matches
  }
  if (partial !== '')
    throw new Error(
      'the repository is a partial clone, so objects are missing and fetching them would use the network (clone it again without --filter)'
    );
}

/**
 * Streams `git log -p --all` and scans the added lines hunk by hunk, with the lines around them as context: the output
 * is never held as a whole.
 * `onFindings(findings, commit)` is called for each hunk that has findings. `assertCompleteHistory` refuses a shallow or
 * partial clone.
 */
export async function scanHistory(
  root,
  { entropy = false, isIgnoredPath = () => false, stats = newStats() } = {},
  onFindings
) {
  await assertCompleteHistory(root);
  const child = spawn(
    'git',
    [
      '--no-replace-objects',
      '-C',
      root,
      ...GIT_FIXED.slice(1),
      'log',
      '-p',
      '--all',
      `-U${CONTEXT_LINES}`,
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-renames',
      '--no-show-signature',
      '--text',
      '--diff-merges=first-parent',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--relative',
      '--format=ceviora-commit:%H',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() }
  );
  let stderr = '';
  child.stderr.on('data', chunk => {
    if (stderr.length < 4096) stderr += chunk;
  });
  const exited = new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('close', code => resolveExit(code));
  });
  exited.catch(() => {}); // reported below, after the stream ended

  let commit = null;
  let path = null;
  let inHeader = false;
  let hunk = [];
  let fresh = []; // for each line of the hunk: was it added?
  let hunkStart = 1;
  let reported = new Set(); // the lines of this hunk that a finding was made for before the cut
  let offset = 0;
  // `keep`: the hunk goes on. Its last lines stay, so that a key across the cut is seen whole: those before the cut
  // are context from now on, those behind it are still to be reported.
  const flush = (keep = 0) => {
    const cut = hunk.length - keep;
    let found = [];
    if (path !== null && fresh.includes(true)) {
      found = scanLines(hunk, {
        path,
        firstLine: hunkStart,
        entropy,
        isNew: i => fresh[i],
      }).filter(f => f.line < hunkStart + cut && !reported.has(f.line));
      if (found.length > 0) onFindings(found, commit);
    }
    reported = new Set(keep === 0 ? [] : found.map(f => f.line));
    const from = keep === 0 ? hunk.length : cut - CONTEXT_LINES;
    hunkStart += from;
    fresh = fresh.slice(from).map((added, i) => added && i >= CONTEXT_LINES);
    hunk = hunk.slice(from);
  };

  for await (const line of lineStream(child.stdout)) {
    if (line.startsWith('ceviora-commit:')) {
      flush();
      commit = line.slice('ceviora-commit:'.length);
      path = null;
      inHeader = false;
    } else if (line.startsWith('diff --git ')) {
      flush();
      path = null;
      inHeader = true;
    } else if (inHeader && line.startsWith('+++ ')) {
      const target = diffPath(line);
      path =
        target === null || BINARY_EXT.test(target) ? null : normalize(target);
      if (path !== null && isIgnoredPath(path)) path = null;
      offset = 0;
    } else if (line.startsWith('@@')) {
      flush();
      inHeader = false;
      hunkStart = Number(/\+(\d+)/.exec(line)?.[1] ?? 1);
    } else if (!inHeader && (line[0] === '+' || line[0] === ' ')) {
      // --text shows every file, so a binary shows up as lines. As for a file in the working tree, it is binary when
      // a NUL is within its first 8,000 bytes: the rest of the file is skipped and the file is counted (not an
      // incomplete scan: binaries are out of scope). A NUL further in, or in a text file hidden by `-diff`, changes
      // nothing: the lines before it are kept and scanned.
      // Only the added lines count: a context line can stand far from the start of the file.
      const added = line[0] === '+';
      const nul = added ? line.indexOf('\0') : -1;
      if (nul !== -1 && offset + nul < BINARY_PROBE_BYTES) {
        if (path !== null) {
          stats.skippedBinaryHistory++;
          path = null;
        }
        hunk = [];
        fresh = [];
        continue;
      }
      if (added) offset += line.length; // the added lines of this file so far, about its byte offset
      hunk.push(line.slice(1));
      fresh.push(added);
      if (hunk.length >= MAX_HUNK_LINES) flush(CONTEXT_LINES);
    }
  }
  flush();
  const code = await exited;
  if (code !== 0)
    throw new Error(`git log failed (exit ${code}): ${firstLine(stderr)}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Findings

/** One entry per fingerprint, with where it occurs. The working tree wins over history for the primary location. */
export function mergeFindings(findings) {
  const byFingerprint = new Map();
  for (const f of findings) {
    const rule = RULES_BY_ID.get(f.ruleId);
    const location = { line: f.line, commit: f.commit ?? null };
    const known = byFingerprint.get(f.fingerprint);
    if (!known) {
      byFingerprint.set(f.fingerprint, {
        ruleId: f.ruleId,
        severity: f.severity,
        unverified: Boolean(f.unverified),
        title: rule.title,
        path: f.path,
        fingerprint: f.fingerprint,
        locations: [location],
      });
    } else {
      // the more severe reading wins; a finding is unverified only when every occurrence is
      if (SEVERITY_ORDER[f.severity] < SEVERITY_ORDER[known.severity])
        known.severity = f.severity;
      known.unverified = known.unverified && Boolean(f.unverified);
      if (
        known.locations.length < MAX_LOCATIONS &&
        !known.locations.some(
          l => l.line === location.line && l.commit === location.commit
        )
      )
        known.locations.push(location);
    }
  }
  return [...byFingerprint.values()].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.path.localeCompare(b.path) ||
      a.locations[0].line - b.locations[0].line
  );
}

export function suppress(findings, { ignore, baseline }) {
  const known = baseline?.fingerprints;
  const kept = [];
  let ignored = 0;
  let baselined = 0;
  for (const f of findings) {
    if (ignore?.fingerprints.has(f.fingerprint)) ignored++;
    else if (known?.has(f.fingerprint)) baselined++;
    else kept.push(f);
  }
  return { kept, ignored, baselined };
}

// ---------------------------------------------------------------------------------------------------------------
// Output

function placeOf(f) {
  const first = f.locations[0];
  const more =
    f.locations.length > 1 ? ` (+${f.locations.length - 1} more)` : '';
  return `${f.path}:${first.line}${first.commit ? ` @ ${first.commit.slice(0, 12)}` : ''}${more}`;
}

function revokeSteps(ruleId) {
  return [...RULES_BY_ID.get(ruleId).revoke, COMMON_REVOKE];
}

/** [{ruleId, severity, title, count}] in severity order: all that a summary says. */
export function countByRule(findings) {
  const counts = new Map();
  for (const f of findings) {
    const id = `${f.ruleId}|${f.unverified}`;
    const known = counts.get(id) ?? {
      ruleId: f.ruleId,
      severity: f.severity,
      unverified: f.unverified,
      title: f.title,
      count: 0,
    };
    known.count++;
    counts.set(id, known);
  }
  return [...counts.values()].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.ruleId.localeCompare(b.ruleId)
  );
}

const UNVERIFIED_NOTE =
  '- Checksum: not verified. The shape matches but the checksum does not; it may be a test value or a token of a format this tool does not know. Treat it as real until you know.';

const steps = ruleId => revokeSteps(ruleId).map((s, i) => `${i + 1}. ${s}`);

/**
 * The shape the issue sync takes: {source, key, title, body, severity}.
 * With `details`, one item per finding (path and line in the body; key = rule + fingerprint). Without, one item per
 * rule with a count and the revocation steps: no path, no line, no fingerprint.
 */
export function toIssueItems(findings, { details = false } = {}) {
  if (!details) {
    return countByRule(findings).map(
      ({ ruleId, severity, unverified, title, count }) => ({
        source: 'secrets',
        key: findingKey(
          unverified ? ['summary', ruleId, 'unverified'] : ['summary', ruleId]
        ),
        title: `${title}: possible secrets committed${unverified ? ' (checksum not verified)' : ''}`,
        body: [
          `Ceviora Secrets found **${count}** possible ${title} (rule \`${ruleId}\`${unverified ? ', checksum not verified' : ''}) in this repository.`,
          'Where they are is not shown here. Run `ceviora-credentials --show-details` on a trusted machine, or read the SARIF report.',
          '',
          '### What to do',
          ...steps(ruleId),
        ].join('\n'),
        severity,
      })
    );
  }
  return findings.map(f => {
    const places = f.locations.map(
      l =>
        `\`${f.path}:${l.line}\`${l.commit ? ` in commit \`${l.commit.slice(0, 12)}\`` : ''}`
    );
    const body = [
      `Ceviora Secrets found a possible **${f.title}** (rule \`${f.ruleId}\`).`,
      '',
      `- Location: ${places.join(', ')}`,
      ...(f.unverified ? [UNVERIFIED_NOTE] : []),
      `- Fingerprint: \`${f.fingerprint}\``,
      '',
      '### What to do',
      ...steps(f.ruleId),
      '',
      'If this is not a secret, add `ceviora-credentials-ignore` to the line or the fingerprint to `.ceviora-credentials-ignore`.',
    ].join('\n');
    return {
      source: 'secrets',
      key: findingKey([f.ruleId, f.fingerprint]),
      title: `${f.title}${f.unverified ? ' (unverified)' : ''} committed in ${f.path}`,
      body,
      severity: f.severity,
    };
  });
}

const SARIF_LEVEL = {
  critical: 'error',
  high: 'error',
  medium: 'warning',
  low: 'note',
};

/** SARIF always carries the details: code scanning shows them only to people with access to the repository. */
export function toSarif(findings, version = '1') {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'ceviora-secrets',
            version,
            rules: RULES.map(rule => ({
              id: rule.id,
              name: rule.title,
              shortDescription: { text: rule.title },
              help: { text: revokeSteps(rule.id).join('\n') },
              defaultConfiguration: { level: SARIF_LEVEL[rule.severity] },
            })),
          },
        },
        results: findings.map(f => ({
          ruleId: f.ruleId,
          level: SARIF_LEVEL[f.severity],
          message: {
            text: `Possible ${f.title}${f.unverified ? ' (checksum not verified)' : ''}. Revoke it: removing it from the code or the history does not make it safe.`,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.path },
                region: { startLine: f.locations[0].line },
              },
            },
          ],
          partialFingerprints: { 'ceviora/secret/v1': f.fingerprint },
          properties: {
            ...(f.locations[0].commit ? { commit: f.locations[0].commit } : {}),
            ...(f.unverified ? { checksum: 'unverified' } : {}),
          },
        })),
      },
    ],
  };
}

export function toText(findings, summary, { details = false } = {}) {
  if (findings.length === 0)
    return `ceviora-credentials: no secrets found. ${summary}\n`;
  const out = [
    `ceviora-credentials: ${findings.length} possible secret${findings.length === 1 ? '' : 's'} found. ${summary}`,
    '',
  ];
  if (details) {
    for (const f of findings)
      out.push(
        // (a file name can hold a line break, and a runner acts on what a line starts with)
        `[${f.severity}] ${f.ruleId}${f.unverified ? ' (unverified)' : ''}  ${logLine(placeOf(f))}`,
        `    fingerprint: ${f.fingerprint}`
      );
  } else {
    for (const { ruleId, severity, unverified, count } of countByRule(findings))
      out.push(
        `[${severity}] ${ruleId}${unverified ? ' (unverified)' : ''}: ${count}`
      );
    out.push(
      '',
      'Paths and lines are not printed (this output may be public). Use --show-details on a trusted machine, or --format sarif.'
    );
  }
  out.push('', 'What to do, by rule:');
  for (const id of [...new Set(findings.map(f => f.ruleId))]) {
    out.push(`  ${id}:`);
    RULES_BY_ID.get(id).revoke.forEach((step, i) =>
      out.push(`    ${i + 1}. ${step}`)
    );
  }
  out.push('', COMMON_REVOKE, '');
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// Command line

const USAGE = `Usage: ceviora-credentials [options]

  --path <dir>        directory to scan (default: .)
  --history           also scan every added line in the git history (git log -p --all); a shallow or partial clone is refused
  --entropy           also report high-entropy strings assigned to variables (more false positives)
  --format <f>        text (default), json (issue items) or sarif (SARIF 2.1.0, needs --out)
  --show-details      text / json: print path, line and fingerprint of each finding (default: counts and rule ids
                      only, because a public log must not say where a secret is)
  --public            the repository is public: keep the default; cannot be combined with --show-details or sarif
  --out <file>        write the report to a file instead of stdout
  --baseline <file>   known fingerprints that are not reported (JSON list or one per line)

Exit codes: 0 no secrets, 1 secrets found, 2 the scan could not be made or is incomplete (an unreadable file, a file
over 1 MiB, a shallow history, git failing). An incomplete run writes no json.
Suppress: \`ceviora-credentials-ignore\` on a line (or \`ceviora-credentials-ignore-next-line\` on the line before), or
globs / fingerprints in ${IGNORE_FILE}.
Nothing is sent anywhere. Secret values, parts of them, their hashes and the lines they are on are never printed.
`;

export function parseArgs(argv) {
  const options = {
    path: '.',
    history: false,
    entropy: false,
    format: 'text',
    out: null,
    baseline: null,
    help: false,
    showDetails: false,
    public: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--path') options.path = value();
    else if (arg === '--history') options.history = true;
    else if (arg === '--entropy') options.entropy = true;
    else if (arg === '--format') {
      options.format = value();
      if (!['text', 'json', 'sarif'].includes(options.format))
        throw new Error(`--format must be text, json or sarif`);
    } else if (arg === '--out') options.out = value();
    else if (arg === '--baseline') options.baseline = value();
    else if (arg === '--show-details') options.showDetails = true;
    else if (arg === '--public') options.public = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (options.public && options.showDetails)
    throw new Error('--public and --show-details contradict each other');
  // sarif always has paths and lines: never to a log that may be public
  if (options.format === 'sarif' && options.public)
    throw new Error('--public cannot be combined with --format sarif');
  if (options.format === 'sarif' && !options.out)
    throw new Error('--format sarif needs --out <file>');
  return options;
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? (text => process.stdout.write(text));
  const stderr = io.stderr ?? (text => process.stderr.write(text));
  const cwd = io.cwd ?? process.cwd();
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr(`ceviora-credentials: ${error.message}\n\n${USAGE}`);
    return EXIT_UNCHECKED;
  }
  if (options.help) {
    stdout(USAGE);
    return EXIT_CLEAN;
  }

  try {
    const root = resolve(cwd, options.path);
    if (!existsSync(root) || !statSync(root).isDirectory())
      throw new Error(`${options.path} is not a directory`);
    const ignoreFile = join(root, IGNORE_FILE);
    const ignore = parseIgnoreFile(
      existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : ''
    );
    for (const warning of ignore.warnings)
      stderr(`ceviora-credentials: ${warning}\n`);
    const baseline = options.baseline
      ? parseBaseline(readFileSync(resolve(cwd, options.baseline), 'utf8'))
      : null;
    if (baseline && baseline.invalid > 0)
      stderr(
        `ceviora-credentials: ${baseline.invalid} baseline entr${baseline.invalid === 1 ? 'y is' : 'ies are'} not a fingerprint and suppress nothing\n`
      );

    const stats = newStats();
    const { mode, files } = await listFiles(root);
    const scanOptions = {
      entropy: options.entropy,
      isIgnoredPath: ignore.isIgnoredPath,
    };
    const found = scanTree(root, files, scanOptions, stats);
    if (options.history) {
      stats.history = true;
      if (mode !== 'git') throw new Error('--history needs a git repository');
      await scanHistory(root, { ...scanOptions, stats }, (items, commit) =>
        found.push(...items.map(i => ({ ...i, commit })))
      );
    }

    const { kept, ignored, baselined } = suppress(mergeFindings(found), {
      ignore,
      baseline,
    });
    const entries = ignore.globs.length + ignore.fingerprints.size;
    if (
      stats.ignoredPaths + ignored >= MANY_SUPPRESSED ||
      entries >= MANY_SUPPRESSED
    )
      stderr(
        `ceviora-credentials: ${stats.ignoredPaths} files and ${ignored} fingerprints are suppressed by ${entries} entries of ${IGNORE_FILE}; review it\n`
      );
    const incomplete = isIncomplete(stats);
    const summary =
      `Scanned ${stats.files} files (${mode === 'git' ? 'tracked' : 'directory walk'}${options.history ? ' + history' : ''}); ` +
      `skipped ${stats.skippedBinary + stats.skippedBinaryHistory} binary, ${stats.skippedLarge} over ${MAX_FILE_BYTES / 1024} KiB, ${stats.ignoredPaths} by ${IGNORE_FILE}; ` +
      `${ignored + baselined} known fingerprints suppressed.`;
    if (incomplete)
      stderr(
        `ceviora-credentials: the scan is incomplete (${stats.unreadable} unreadable, ${stats.skippedLarge} over the size limit)${options.format === 'json' ? '; no json is written' : ''}\n`
      );
    const report =
      options.format === 'json'
        ? `${JSON.stringify(toIssueItems(kept, { details: options.showDetails }), null, 2)}\n`
        : options.format === 'sarif'
          ? `${JSON.stringify(toSarif(kept), null, 2)}\n`
          : toText(kept, summary, { details: options.showDetails });

    // json is what the issue sync reads: an incomplete scan must not look like a complete one (it would close issues),
    // and a report left by an earlier run must not stand in for this one
    if (incomplete && options.format === 'json')
      removeStaleReport(cwd, options, stderr);
    if (!(incomplete && options.format === 'json')) {
      if (options.out) {
        writeFileSync(resolve(cwd, options.out), report);
        stderr(
          `ceviora-credentials: ${kept.length} finding(s); report written to ${options.out}. ${summary}\n`
        );
      } else {
        stdout(report);
        if (options.format !== 'text')
          stderr(
            `ceviora-credentials: ${kept.length} finding(s). ${summary}\n`
          );
      }
    }
    if (incomplete) return EXIT_UNCHECKED;
    return kept.length > 0 ? EXIT_FOUND : EXIT_CLEAN;
  } catch (error) {
    stderr(`ceviora-credentials: could not scan: ${error.message}\n`);
    if (options.format === 'json') removeStaleReport(cwd, options, stderr);
    return EXIT_UNCHECKED;
  }
}

function removeStaleReport(cwd, options, stderr) {
  if (!options.out) return;
  const target = resolve(cwd, options.out);
  try {
    if (!existsSync(target)) return;
    unlinkSync(target);
    stderr(`ceviora-credentials: removed the earlier report ${options.out}\n`);
  } catch {
    stderr(
      `ceviora-credentials: could not remove the earlier report ${options.out}\n`
    );
  }
}
