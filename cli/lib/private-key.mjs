// Private keys for `ceviora-credentials`: where one starts, and whether what follows is a key or documentation.
// Pure functions: no I/O, no dependencies.
//
// Formats: PEM (PKCS#1, PKCS#8, SEC1, DSA, DH, OpenSSH, OpenPGP; with and without a passphrase), SSH.com (`---- BEGIN SSH2
// ...`), PuTTY (.ppk), and base64 of a whole PEM file (a Kubernetes Secret, a CI variable). On lines of their own, or on
// one line of source code or JSON, also in a string inside a string.
//
// Two tests decide. The first line of the body is compared with example values (placeholderReason). A real key can fail
// that by chance ("fake" in random text) or by its format (a prime that is one long run of "/"), so a body that fails it
// is decoded: these formats carry their own length, and a body whose lengths all agree is a key whatever it spells.
import { isExampleKey, placeholderReason } from './example-value.mjs';
import { classify } from './key-bytes.mjs';
import {
  ARMOR,
  base64From,
  CLOSE,
  DOTS,
  headerRest,
  isArmor,
  isBase64,
  KEY_START,
  MAX_ARMOR_LINES,
  MAX_BLOCK_CHARS,
  MAX_BLOCK_LINES,
  PEM_BODY,
  PEM_LEAD,
  pieces,
  PUTTY_CLOSE,
  readLine,
  readOn,
  STOP,
} from './key-text.mjs';

const isPutty = start => start.startsWith('PuTTY');

const closeOf = start => (isPutty(start) ? PUTTY_CLOSE : CLOSE);
const PEM_LINE = 70; // the longest line of a key that ssh-keygen (70) and OpenSSL (64) write

// How every OpenSSH key without a passphrase begins ("openssh-key-v1", cipher "none", kdf "none", one key). It holds a
// long run of "A" and nothing of the key.
const OPENSSH_START = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB';
const OPENSSH_MAGIC = 24; // the first characters of it, which the keys with a passphrase share

/**
 * Is the body of a key an example? `dots`: `...` follows it, on its line or on the next one. Only the first line of the
 * body is judged: in a longer random text "fake" or "xxxx" can stand by chance.
 */
function isExampleBody(body, dots) {
  const first = body.slice(0, PEM_LINE);
  let same = 0;
  while (same < OPENSSH_START.length && first[same] === OPENSSH_START[same])
    same++;
  if (same < OPENSSH_MAGIC) return placeholderReason(first) !== null;
  // the first line, then dots: documentation (that line names the type of the key and holds nothing of it)
  if (body.length <= PEM_LINE && dots) return true;
  return placeholderReason(first.slice(same)) !== null;
}

/** Is `text` the base64 of a whole key? */
function isWholeKey(text) {
  // OpenPGP puts "=" and a checksum of 4 characters behind the padding
  const m = /^([A-Za-z0-9+/]{40,}={0,2})(?:=[A-Za-z0-9+/]{4})?$/.exec(text);
  return m !== null && classify(Buffer.from(m[1], 'base64')) !== null;
}

// ---------------------------------------------------------------------------------------------------------------
// What follows a header

/**
 * The first line of the body behind the header that ends at `end`: `m` is the match of PEM_BODY, `at` the line it stands
 * in. Without one, `bare` says that nothing speaks against a key either.
 */
function findBody({ lines, index }, end) {
  const { rest, blank, last } = headerRest(lines[index], end);
  let m = PEM_BODY.exec(rest);
  // two headers in a row, or a header and its end, are names in source code: what follows is not theirs
  if (m || !last) return { m, at: index, bare: false };
  // behind a header with other text on its line, only a body that is near belongs to it
  const until = Math.min(
    index + (blank ? MAX_ARMOR_LINES : 4),
    lines.length - 1
  );
  let bare = blank;
  let continued = false;
  let at = index;
  while (at < until) {
    const line = readLine(lines, ++at);
    if (isArmor(line, continued)) {
      continued = line.text !== '' && line.continues;
      continue; // blank, or a Proc-Type / DEK-Info header
    }
    m = PEM_BODY.exec(line.next);
    if (!m && line.example) bare = false;
    break;
  }
  return { m, at, bare };
}

function pemState(ctx, end) {
  const { lines, index } = ctx;
  const { m, at, bare } = findBody(ctx, end);
  if (m) {
    const behind = m.input.slice(m[0].length).replace(PEM_LEAD, '');
    const dots =
      behind === ''
        ? at + 1 < lines.length && readLine(lines, at + 1).dots
        : DOTS.test(behind);
    if (!isExampleBody(m[1], dots)) return 'body';
  }
  if (isWholeKey(base64From(lines, index, end))) return 'body';
  if (!m) return bare ? 'bare' : 'none';
  // An encrypted key, or one whose end the scan does not see, has no lengths to check: only what chance does not write
  // makes it an example.
  if (isExampleKey(m[1])) return 'none';
  const before = [
    lines[index].slice(end, end + 200),
    ...lines.slice(index + 1, at),
  ];
  if (before.some(line => /DEK-Info: ?[A-Z0-9-]+,[0-9A-F]{16}/.test(line)))
    return 'body';
  return hasEnd(lines, index, end) ? 'none' : 'bare';
}

/** Is the end of the key in sight, before the next one starts? */
function hasEnd(lines, index, at) {
  const last = Math.min(lines.length, index + MAX_BLOCK_LINES);
  for (let i = index; i < last; i++) {
    const from = i === index ? at : 0;
    const stop = STOP.exec(lines[i].slice(from, from + MAX_BLOCK_CHARS));
    if (stop) return stop[0].includes('END');
  }
  return false;
}

function puttyState(ctx, end) {
  let encryption = false;
  let left = -1; // lines of the private part still to read
  let body = '';
  for (const piece of pieces(ctx.lines, ctx.index, end)) {
    if (piece === '') continue;
    if (left > 0) {
      const text = piece.trim();
      if (!/^[A-Za-z0-9+/=]+$/.test(text)) break;
      body += text;
      if (--left === 0) break;
    } else if (/^Encryption: /.test(piece)) encryption = true;
    else {
      const m = /^Private-Lines: ?(\d{1,4})$/.exec(piece);
      if (m) left = Number(m[1]);
      else if (!ARMOR.test(piece) && !/^[A-Za-z0-9+/=]+$/.test(piece)) break;
    }
  }
  if (left === -1) return encryption ? 'bare' : 'none';
  return body.length >= 32 && !isExampleKey(body) ? 'body' : 'none';
}

function base64State(ctx, start, end) {
  // wrapped base64 goes on in the next lines, or behind a \n; one that begins like `start` is judged on its own
  let body = start;
  for (const piece of pieces(ctx.lines, ctx.index, end)) {
    if (piece === '') continue;
    if (!/^[A-Za-z0-9+/=]+$/.test(piece) || isBase64(piece)) break;
    body += piece;
  }
  const text = Buffer.from(body, 'base64').toString('latin1');
  const lines = text.split(/\r?\n/);
  let state = 'none';
  for (const [index, line] of lines.entries()) {
    for (const m of line.matchAll(KEY_START)) {
      if (isBase64(m[0])) continue; // one level only
      const inner = keyState(m[0], { lines, index }, m.index + m[0].length);
      if (inner === 'body') return inner;
      if (inner === 'bare') state = inner;
    }
  }
  return state;
}

/**
 * What follows `start` (a match of KEY_START), which ends at `end` in its line:
 *   'body'  a key, on the same line (JSON-escaped \n), or on the next lines, also inside quotes, after `+` or `,`
 *   'bare'  nothing recognisable, but nothing that says "example" either (a header at the end of the line whose body
 *           the scan cannot see): reported, as unverified, because missing a real key is worse than one more finding
 *   'none'  documentation: `...`, a placeholder body, or the header quoted in a sentence
 */
export function keyState(start, ctx, end) {
  if (isPutty(start)) return puttyState(ctx, end);
  if (isBase64(start)) return base64State(ctx, start, end);
  return pemState(ctx, end);
}

/** Does the body of the key stand in the line of its header (else the rest of that line is something else)? */
export function bodyInLine(line, end, start) {
  if (isBase64(start)) return true;
  if (isPutty(start))
    return /Private-Lines: ?\d/.test(line.slice(end, end + MAX_BLOCK_CHARS));
  return PEM_BODY.test(headerRest(line, end).rest);
}

/** Where the text of the key ends in `line`: behind -----END ... -----, or the end of the line. */
export function keyEnd(line, end, start) {
  if (isBase64(start)) return end;
  const m = closeOf(start).exec(line.slice(end));
  return m ? end + m.index + m[0].length : line.length;
}

/** Is the (last) key that starts in `line` whole in it? */
function endsInLine(line) {
  const start = [...line.matchAll(KEY_START)].at(-1);
  if (!start) return false;
  if (closeOf(start[0]).test(line.slice(start.index + start[0].length)))
    return true;
  if (!isBase64(start[0])) return false;
  const text = Buffer.from(start[0], 'base64').toString('latin1');
  return CLOSE.test(text) || PUTTY_CLOSE.test(text);
}

/** The last line of the (last) key that starts in line `index`: its -----END or Private-MAC line, or its last line of base64. */
export function lastKeyLine(lines, index) {
  if (endsInLine(lines[index])) return index;
  const last = Math.min(lines.length, index + MAX_BLOCK_LINES);
  let continued = false;
  let i = index + 1;
  for (; i < last; i++) {
    if (CLOSE.test(lines[i]) || /^\W*Private-MAC: /.test(lines[i])) return i;
    if (lines[i].search(KEY_START) !== -1) break; // the next key
    const line = readOn(lines, i);
    if (isArmor(line, continued))
      continued = line.text !== '' && line.continues;
    else if (!line.base64) break;
  }
  return i - 1;
}
