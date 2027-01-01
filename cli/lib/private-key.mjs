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
import { classify, derHeader, keyIn } from './key-bytes.mjs';
import {
  AFTER_ESCAPE,
  ARMOR,
  base64From,
  CLOSE,
  DOTS,
  ECHO,
  headerRest,
  isArmor,
  isBase64,
  KEY_START,
  MAX_ARMOR_LINES,
  MAX_BLOCK_CHARS,
  MAX_BLOCK_LINES,
  oncePerLine,
  PEM_BODY,
  PEM_LEAD,
  pieces,
  PUTTY_CLOSE,
  readLine,
  readOn,
  STOP,
  unescape,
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
  // a format that has lengths, and they do not agree: made up. Of any other format nothing is known.
  return hasEnd(lines, index, end) && hasLengths(m[1]) ? 'none' : 'bare';
}

/** Does `text` begin like a format that carries its own length? */
function hasLengths(text) {
  const b = Buffer.from(text.slice(0, 24), 'base64');
  return (
    b[0] === 0x30 ||
    b.toString('latin1', 0, 8) === 'openssh-' ||
    b.readUInt32BE(0) === 0x3f6ff9eb
  );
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
  const text = Buffer.from(wholeBase64(ctx, start, end), 'base64').toString(
    'latin1'
  );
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

const PUTTY_STOP = /Private-MAC: ?[0-9a-fA-F]|PuTTY-User-Key-File-/;
/** Is the end of the key in `line`, before the next one starts? (Not CLOSE: a search ends at the next header.) */
export function isClosed(line, end, start) {
  if (isBase64(start)) return true;
  const rest = line.slice(end, end + MAX_BLOCK_CHARS);
  const stop = (isPutty(start) ? PUTTY_STOP : STOP).exec(rest);
  return stop !== null && /END|MAC/.test(stop[0]);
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

// ---------------------------------------------------------------------------------------------------------------
// Keys that no header announces

const LEFT = `(?:(?<![A-Za-z0-9+/_-])|(?<=^\\+)|${AFTER_ESCAPE})`;
// "/" and "+" can be escaped (JSON of PHP, .NET, URLs). At most 8 `\\`: a search begins at each of them.
const LETTER = '(?:[A-Za-z0-9+/]|\\\\{1,8}(?:/|u002[bBfF])|%2[bBfF])';
/** Base64 that can be DER (its first byte is 0x30) or a Java key store. */
export const ENCODED_KEY = new RegExp(
  `${LEFT}(?:M[A-P]|/u3\\+7Q|zs7Ozg)${LETTER}{46,}={0,2}`,
  'dg'
);
/** What every line with an ENCODED_KEY or an ENCODED_TEXT has in it. */
export const LONG_BASE64 = new RegExp(`${LETTER}{46}`);
/** Base64 that can be a text with a key in it: a configuration file, a JSON Web Key. */
export const ENCODED_TEXT = new RegExp(
  `${LEFT}(?!^\\+)${LETTER}{60,}={0,2}`, // not the "+" of a patch
  'dg'
);

/**
 * How much base64 was put together for `lines`. Text that is made for it can begin a key at every line, and each of them
 * would read all that follows: past a multiple of the size of the text the rest is not read, and the scan says so.
 */
const joined = new WeakMap();
function budget(lines) {
  if (!joined.has(lines)) {
    const size = lines.reduce((sum, line) => sum + line.length, 0);
    joined.set(lines, { left: 8 * size + 4 * MAX_BLOCK_CHARS, over: false });
  }
  return joined.get(lines);
}
/** Was base64 in `lines` left unread because there was too much to put together? */
export const isUnread = lines => joined.get(lines)?.over ?? false;
/** The same for `lines`, because it is so for `inner`, a text that stands in them as base64. */
function passUnread(inner, lines) {
  if (isUnread(inner)) budget(lines).over = true;
}
const PIECE_COST = 16; // reading a piece costs something also when it is empty
const FIRST_READ = 512;

/**
 * Reads on behind `end` in line `index`: `take(parts)` gets the next lines or strings and returns `cost`, the
 * characters that it put together, `count`, the parts that it looked at, and `isDone`. A long line is read in parts that
 * grow, because most of what looks like a start is followed by something else. Null: there was too much to read.
 */
function readFrom({ lines, index }, end, take) {
  const allowed = budget(lines);
  const rest = lines[index].length - end;
  for (let most = FIRST_READ; ; most *= 8) {
    if (allowed.left <= 0) {
      allowed.over = true;
      return null;
    }
    const isAll = most >= rest || most >= MAX_BLOCK_CHARS;
    const result = take(pieces(lines, index, end, most));
    allowed.left -= result.cost + PIECE_COST * result.count + 1;
    if (most > FIRST_READ) allowed.left -= Math.min(most, rest);
    if (isAll || result.isDone) return result;
  }
}

/** The base64 that begins with `start` and goes on in the next lines or strings, up to `enough` characters. */
function wholeBase64(ctx, start, end, enough = Infinity) {
  if (start.endsWith('=')) return start;
  const read = readFrom(ctx, end, parts => {
    const { body, whole, count } = join(parts, start, enough);
    return { body, count, cost: body.length - start.length, isDone: !whole };
  });
  return read === null ? start : read.body;
}

/**
 * `start` and the base64 of `parts`, of which `count` were read. `whole`: nothing else ended it, except perhaps where
 * the last part was cut.
 */
function join(parts, start, enough) {
  let body = start;
  let count = 0;
  let ended = false; // by the piece before: when that was the last one, it can be one that was cut
  for (const piece of parts) {
    if (ended) return { body, count, whole: false };
    count++;
    if (piece === '') continue;
    if (!/^[A-Za-z0-9+/=]+$/.test(piece) || isBase64(piece)) {
      // only an escape can have been cut, and that is short
      if (!/^[A-Za-z0-9+/=]*$/.test(piece.slice(0, -8)))
        return { body, count, whole: false };
      ended = true;
      continue;
    }
    body += piece;
    if (piece.endsWith('=') || body.length >= enough)
      return { body, count, whole: false };
  }
  return { body, count, whole: true };
}

const PEM_MARK =
  /-{4,5} ?(?:(BEGIN)(?: |%20|\+)(?:[A-Z0-9.]+(?: |%20|\+)){0,8}PRIVATE(?: |%20|\+)KEY|BEGIN|END)(?: |%20|\+|-)/g;
/** The last PEM mark in `text`: 'key' for the header of a private key, 'other' for an end or another header, or undefined. */
const lastMark = text => {
  const mark = [...text.matchAll(PEM_MARK)].at(-1);
  return mark && (mark[1] ? 'key' : 'other');
};
const markOf = oncePerLine(lastMark);

/** The text before `from` in its line, without the command that writes it. */
const textBefore = (line, from) =>
  line
    .slice(Math.max(0, from - 400), from + 1)
    .replace(/^\+(?!\+)/, '') // of a patch
    .replace(ECHO, '')
    .slice(0, -1);
/** A line that is more than base64 names a value of its own (`KEY=...`), whatever stands above it. */
const isNamed = before => /[^\s"'`+,#*>/[(\\]/.test(unescape(before));

/** Is the base64 at `from` in the PEM block of a private key? That one is reported at its header. */
function isInBlock({ lines, index }, from) {
  const before = textBefore(lines[index], from);
  const own = lastMark(before);
  if (own !== undefined) return own === 'key';
  if (isNamed(before)) return false;
  let other = false; // a line that is no part of a block, unless a header line (`Comment: "...`) goes on in it
  for (let i = index - 1; i >= 0 && i >= index - MAX_ARMOR_LINES; i--) {
    const mark = markOf(lines, i);
    if (mark !== undefined) return mark === 'key' && !other;
    const line = readOn(lines, i);
    if (line.armor) other = false;
    else if (line.text !== '' && !line.base64) other = true;
  }
  return false;
}

/** Does the base64 begin with text: UTF-8, whose last character can be cut? */
function isText(base64) {
  try {
    const bytes = Buffer.from(base64, 'base64');
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** What the base64 `text`, which ends at `end` in its line, encodes: 'key', 'store' (see keyIn) or null. */
export function encodedKey(text, ctx, end) {
  const start = unescape(text);
  const head = Buffer.from(start.slice(0, 12), 'base64');
  let chars = Infinity; // a key store, or DER of a length that is not told: up to its end
  if (head[0] === 0x30 && head[1] !== 0x80) {
    // the size that the first bytes name tells how much belongs to it, and whether that is worth reading
    const header = derHeader(head);
    if (!header) return null;
    chars = Math.ceil(((header.from + header.size) * 4) / 3);
    if (chars > MAX_BLOCK_CHARS || start.length > chars + 3) return null;
  }
  const body =
    start.length < chars ? wholeBase64(ctx, start, end, chars) : start;
  if (chars !== Infinity && body.length < chars) return null;
  const kind = keyIn(Buffer.from(body.slice(0, chars), 'base64'));
  return kind !== null && !isInBlock(ctx, end - text.length) ? kind : null;
}

/**
 * The key in the text that the base64 `text` encodes, or null. `find(lines)` looks for one. Only this string is read: a
 * text that goes on in the next lines is not put together.
 */
export function keyInText(text, ctx, end, find) {
  const start = unescape(text);
  if (!isText(start.slice(0, 40)) || isInBlock(ctx, end - text.length))
    return null;
  const inner = Buffer.from(start, 'base64').toString('utf8').split(/\r?\n/);
  const key = find(inner);
  passUnread(inner, ctx.lines);
  if (key?.rule.id !== 'private-key') return key;
  // A text that begins with a PEM header is read to its end by the rule for that one, and reported where it begins. Only a
  // key that is not sure is left to it: which lines belong to that text is a guess.
  return key.unverified && (isBase64(start) || isBelowPem(ctx)) ? null : key;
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

/**
 * How many characters of base64 line `i` has, when it has nothing else. `plus`: as many more as there are "+" in front of
 * it, which are of a patch or of the base64.
 */
function widthOf(lines, i) {
  const { text, base64 } = readOn(lines, i);
  const width = base64 ? /^[A-Za-z0-9+/]*/.exec(text)[0].length : 0;
  return { width, plus: plusBefore(lines[i], text) };
}
const plusBefore = (line, text) =>
  /\+{0,8}$/.exec(
    line.slice(0, Math.max(0, line.indexOf(text.slice(0, 20))))
  )[0].length;
/**
 * The last base64 of a line, which goes on in the next one. What stands in front of it can be a name. Each character can
 * be read in one way only: with two, a line that was made for it would take for ever.
 */
const LAST_BASE64 =
  /(?<![A-Za-z0-9+/])([A-Za-z0-9+/]{60,})(?![A-Za-z0-9+/])(?:\\[nrt]?|[\s"'`+,;])*$/;

/** The last line of the base64 that goes on below line `index` in lines of `own` characters. */
function wrappedEnd(lines, index, own) {
  let last = index;
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const { width, plus } = widthOf(lines, i);
    if (width === 0 || width > own) break;
    last = i;
    if (width + plus < own) break;
  }
  return last;
}
/** lines -> width -> the last line that was found for it: from each line of wrapped base64 on, it is the same one. */
const ends = new WeakMap();

/** The last line of the wrapped base64 that line `index` is a part of, or `index` when nothing is wrapped there. */
export function lastWrappedLine(lines, index) {
  const own = LAST_BASE64.exec(readOn(lines, index).text)?.[1].length ?? 0;
  if (own === 0) return index;
  if (!ends.has(lines)) ends.set(lines, new Map());
  const known = ends.get(lines);
  const before = known.get(own);
  if (before && before.from <= index && index <= before.last)
    return before.last;
  const last = wrappedEnd(lines, index, own);
  known.set(own, { from: index, last });
  return last;
}

/** lines -> the lines of wrapped base64 that go on with a text that begins with a PEM header. */
const belowPem = new WeakMap();
function isBelowPem({ lines, index }) {
  if (!belowPem.has(lines)) {
    const below = new Set();
    for (let i = 0; i < lines.length; i++) {
      const last = LAST_BASE64.exec(readOn(lines, i).text)?.[1];
      if (!last || !isBase64(last)) continue;
      const end = lastWrappedLine(lines, i);
      while (i < end) below.add(++i);
    }
    belowPem.set(lines, below);
  }
  return belowPem.get(lines).has(index);
}
