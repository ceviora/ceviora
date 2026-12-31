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

// base64 of "-----BEGIN ", of the same behind a line break, of a .ppk or SSH.com file, and of what `openssl pkcs12` writes
const BASE64_STARTS = [
  'LS0tLS1CRUdJTi',
  '77u/LS0tLS1CRUdJTi', // behind a byte order mark
  'Ci0tLS0tQkVHSU4g',
  'UHVUVFktVXNlci1LZXktRmlsZS',
  'LS0tLSBCRUdJTiBTU0gy',
  'QmFnIEF0dHJpYnV0ZX',
];
/**
 * What stands left of a word that is not the end of a longer one, when the last letter in front of it belongs to an
 * escape: \n, \u0022 and \x22 in strings, %0A in a URL.
 */
export const AFTER_ESCAPE =
  '(?<=\\\\(?:[nrtvf0]|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})|%[0-9a-fA-F]{2})';
// not in the middle of base64; "+" at the start of a line is one that a patch adds
const BASE64_START = `(?:(?<![A-Za-z0-9+/])|(?<=^\\+)|${AFTER_ESCAPE})(?:${BASE64_STARTS.join('|')})`;

export const KEY_WORDS = [
  'private key',
  'putty-user-key-file-',
  ...BASE64_STARTS.map(start => start.toLowerCase()),
];
/** The header of a key, the first line of a .ppk file, or base64 that begins like one of them. */
export const KEY_START = new RegExp(
  '-----BEGIN (?:[A-Z0-9.]+ )*PRIVATE KEY(?: BLOCK)?-----|' +
    '---- BEGIN SSH2 (?:[A-Z]+ )*PRIVATE KEY ----|' +
    'PuTTY-User-Key-File-\\d: ?[a-z][a-z0-9@.-]+|' +
    `${BASE64_START}[A-Za-z0-9+/]{20,}={0,2}`,
  'dg'
);
const isPutty = start => start.startsWith('PuTTY');
const isBase64 = text => BASE64_STARTS.some(start => text.startsWith(start));

const MAX_BLOCK_CHARS = 131_072; // of one key, in a file or in a string
const MAX_BLOCK_LINES = 2_000;
const MAX_ARMOR_LINES = 24; // blank lines and headers (Proc-Type, Comment) between the header and the body

// `\\n` and deeper: a key in JSON that is itself a string in JSON. Every search for a run of `\` begins at its first one:
// from each of them, a long run would take the square of its length.
const BREAK = /(?<!\\)\\+[nrt]|[\r\n]/;
const PEM_LEAD = /^(?:\\+[nrt]|[\s"'`+,;()[\]])*/;
const PEM_BODY = /^(?:\\+[nrt]|[\s"'`+,;()[\]])*([A-Za-z0-9+/=]{32,})/;
const ARMOR = /^[A-Za-z][A-Za-z0-9-]*:/;
const CLOSE = /-{4,5} ?END [A-Z0-9 .]*-{4,5}/;
const PUTTY_CLOSE = /Private-MAC: ?[0-9a-fA-F]+/;
// where the text of a key stops at the latest: its end, or the start of the next one
const STOP = new RegExp(
  `-{4,5} ?(?:END|BEGIN) |PuTTY-User-Key-File-|${BASE64_START}`
);
const PEM_LINE = 70; // the longest line of a key that ssh-keygen (70) and OpenSSL (64) write

// How every OpenSSH key without a passphrase begins ("openssh-key-v1", cipher "none", kdf "none", one key). It holds a
// long run of "A" and nothing of the key.
const OPENSSH_START = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB';
const OPENSSH_MAGIC = 24; // the first characters of it, which the keys with a passphrase share

/**
 * Is the body of a key an example? `behind` is the text that follows it, on its line or on the next one. Only the first
 * line of the body is judged: in a longer random text "fake" or "xxxx" can stand by chance.
 */
function isExampleBody(body, behind) {
  const first = body.slice(0, PEM_LINE);
  let same = 0;
  while (same < OPENSSH_START.length && first[same] === OPENSSH_START[same])
    same++;
  if (same < OPENSSH_MAGIC) return placeholderReason(first) !== null;
  // the first line, then dots: documentation (that line names the type of the key and holds nothing of it)
  if (body.length <= PEM_LINE && /^(?:\.{3}|\u2026)/.test(behind)) return true;
  return placeholderReason(first.slice(same)) !== null;
}

// ---------------------------------------------------------------------------------------------------------------
// The text of a key

const MARK = /^\s*(?:#|\/\/|\*|>)(?:\s+|$)/; // of a comment, or of a quoted mail

/** `text` with "/", "+", "=" and line breaks as they are: PHP, .NET and XML write them as \/, \u002B, \u000A and &#10;. */
export function unescape(text) {
  if (text.includes('\\'))
    text = text
      .replace(/(?<!\\)\\+\//g, '/')
      .replace(/(?<!\\)\\+u00(2b|2f|3d|0a|0d|22|27)/gi, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))
      );
  return text.includes('&#')
    ? text.replace(/&#(?:x0{0,4}[ad]|1[03]);/gi, '\n')
    : text;
}

/** `text` without the end of a string literal: a quote and what follows it, `,`, `;`, `\` and spaces. */
function trimTail(text) {
  let end = text.length;
  while (end > 0 && /[\s"'`+,;)\]}\\]/.test(text[end - 1])) end--;
  const quote = text.slice(end).search(/["'`]/);
  end = quote === -1 ? text.length : end + quote;
  while (end > 0 && /[\s,;\\]/.test(text[end - 1])) end--;
  return text.slice(0, end);
}

/**
 * `read(lines[i])`, made once for each line: thousands of headers in one line all look at the same lines below it.
 * Callers do not change `lines`.
 */
export function oncePerLine(read) {
  const known = new WeakMap();
  return (lines, i) => {
    if (!known.has(lines)) known.set(lines, new Map());
    const results = known.get(lines);
    if (!results.has(i)) results.set(i, read(lines[i]));
    return results.get(i);
  };
}

/** `text` up to where the key stops at the latest, and at most `size` characters. */
function cutAtStop(text, size) {
  const part = text.slice(0, size);
  const stop = STOP.exec(part);
  return stop ? part.slice(0, stop.index) : part;
}

/** The lines from `at` in line `index` on, also those written as \n in one line, without quotes, `+` and comment marks. */
function* pieces(lines, index, at) {
  let left = MAX_BLOCK_CHARS;
  const last = Math.min(lines.length, index + MAX_BLOCK_LINES);
  for (let i = index; i < last && left > 0; i++) {
    let text = lines[i].slice(
      i === index ? at : 0,
      (i === index ? at : 0) + left
    );
    left -= text.length + 1;
    const stop = STOP.exec(text);
    if (stop) text = text.slice(0, stop.index);
    for (const piece of unescape(text).split(BREAK))
      yield /^[\s"'`+,;()[\]\\]*$/.test(piece)
        ? '' // what is left of `\n' +`
        : trimTail(
            piece
              .replace(MARK, '')
              .trimStart()
              .replace(/^(?:[+,(]\s*)?["'`]\s*/, '')
          );
    if (stop) return;
  }
}

/** The base64 of a key: the pieces up to the first one that is something else, behind the header lines. */
function base64From(lines, index, at) {
  let body = '';
  let armor = MAX_ARMOR_LINES;
  let header = false;
  for (const piece of pieces(lines, index, at)) {
    let text = piece;
    if (body === '' && !/^[A-Za-z0-9+/=]+$/.test(piece)) {
      if (armor-- === 0) break;
      // a header, also one that is followed by the key on the same line (line breaks that became spaces)
      const start = /(?:^|\s)[A-Za-z0-9+/=]{40}/.exec(piece);
      if (!start) {
        // blank, a header, or a header that goes on in the next line
        header ||= ARMOR.test(piece);
        if (piece === '' || header) continue;
        break;
      }
      text = piece.slice(start.index);
    }
    text = text.replace(/\s+/g, '');
    const run = /^[A-Za-z0-9+/=]*/.exec(text)[0];
    body += run;
    if (run.length < text.length) break;
  }
  return body;
}

// ---------------------------------------------------------------------------------------------------------------
// Lengths

/** Does `b` consist of exactly the length-prefixed strings that `count` says, from `at` to its end? */
function opensshLengths(b) {
  let at = 15; // "openssh-key-v1\0"
  const skip = () => {
    at = at + 4 <= b.length ? at + 4 + b.readUInt32BE(at) : Infinity;
  };
  skip(); // cipher
  skip(); // kdf
  skip(); // kdf options
  if (at + 4 > b.length) return false;
  const keys = b.readUInt32BE(at);
  at += 4;
  for (let i = 0; i < keys && at < b.length; i++) skip();
  skip(); // the private part
  // the tag of an AEAD cipher follows the private part
  return at === b.length || at + 16 === b.length;
}

function derLengths(b) {
  let size = b[1];
  let at = 2;
  if (size > 0x80 && size <= 0x84) {
    const bytes = size & 0x7f;
    if (b.length < 2 + bytes) return false;
    size = b.readUIntBE(2, bytes);
    at += bytes;
  } else if (size >= 0x80) return false;
  // INTEGER (a version), SEQUENCE (an encrypted key) or OBJECT IDENTIFIER (a TPM key)
  return at + size === b.length && [0x02, 0x30, 0x06].includes(b[at]);
}

function pgpLengths(b) {
  let at = 0;
  while (at < b.length) {
    const head = b[at++];
    const tag = head & 0x40 ? head & 0x3f : (head >> 2) & 0x0f;
    if (!(head & 0x80) || (at === 1 && tag !== 5)) return false; // 5: a secret key comes first
    let bytes;
    let size;
    if (head & 0x40) {
      const first = b[at];
      if (first < 192) [bytes, size] = [1, first];
      else if (first < 224)
        [bytes, size] = [2, ((first - 192) << 8) + (b[at + 1] ?? 0) + 192];
      else if (first === 255 && at + 5 <= b.length)
        [bytes, size] = [5, b.readUInt32BE(at + 1)];
      else return false;
    } else {
      bytes = [1, 2, 4, 0][head & 3];
      if (bytes === 0 || at + bytes > b.length) return false;
      size = b.readUIntBE(at, bytes);
    }
    at += bytes + size;
  }
  return at === b.length;
}

/** Is `text` the base64 of a whole key: do the lengths inside it add up to exactly its size? */
function isWholeKey(text) {
  // OpenPGP puts "=" and a checksum of 4 characters behind the padding
  const m = /^([A-Za-z0-9+/]{40,}={0,2})(?:=[A-Za-z0-9+/]{4})?$/.exec(text);
  if (!m) return false;
  const b = Buffer.from(m[1], 'base64');
  if (b.toString('latin1', 0, 15) === 'openssh-key-v1\0')
    return opensshLengths(b);
  if (b.readUInt32BE(0) === 0x3f6ff9eb) return b.readUInt32BE(4) === b.length; // SSH.com
  return b[0] === 0x30 ? derLengths(b) : pgpLengths(b);
}

// ---------------------------------------------------------------------------------------------------------------
// What follows a header

/** `rest` without the header lines (Proc-Type, DEK-Info, Comment) that stand in it, each up to its \n. */
function skipArmor(rest) {
  // on one line, with spaces for the line breaks
  rest = rest.replace(
    /^\s*Proc-Type: ?4,ENCRYPTED\s+DEK-Info: ?[A-Z0-9-]+,[0-9A-F]{16,32}\s+/,
    ''
  );
  for (let i = 0; i < MAX_ARMOR_LINES; i++) {
    const text = rest.replace(PEM_LEAD, '');
    const next = ARMOR.test(text) ? BREAK.exec(text) : null;
    if (!next) break;
    rest = text.slice(next.index);
  }
  return rest;
}

/** A line below a header: `next` without comment marks and escapes, `text` also without quotes in front. */
const readLine = oncePerLine(whole => {
  const line = whole.slice(0, MAX_BLOCK_CHARS).trim();
  const next = unescape(line.replace(MARK, '')).replace(/(?<!\\)\\+$/, '');
  const text = next.replace(PEM_LEAD, '');
  return {
    next,
    text,
    armor: ARMOR.test(text),
    continues: /(?<!\\[nrt])\\$/.test(line), // an SSH.com header goes on behind a `\`
    example: /\.{3}|<|x{4,}/i.test(next), // `...`, <key>, xxxx: documentation
  };
});

function pemState(ctx, end) {
  const whole = ctx.lines[ctx.index].slice(end, end + MAX_BLOCK_CHARS);
  const own = cutAtStop(whole, MAX_BLOCK_CHARS);
  // two headers in a row, or a header and its end, are names in source code: what follows is not theirs
  const last = own.length === whole.length;
  const behindHeader = unescape(own).replace(/(?<!\\)\\+$/, ''); // a string that goes on in the next line
  const rest = skipArmor(behindHeader);
  let at = ctx.index;
  let m = PEM_BODY.exec(rest);
  let bare = last && behindHeader.replace(PEM_LEAD, '') === '';
  let continued = false;
  // behind a header with other text on its line, only a body that is near belongs to it
  const until = Math.min(
    ctx.index + (bare ? MAX_ARMOR_LINES : 4),
    ctx.lines.length - 1
  );
  while (!m && last && at < until) {
    at++;
    const line = readLine(ctx.lines, at);
    if (line.text === '' || continued || line.armor) {
      continued = line.text !== '' && line.continues;
      continue; // blank, or a Proc-Type / DEK-Info header
    }
    m = PEM_BODY.exec(line.next);
    if (!m && line.example) bare = false;
    break;
  }
  if (m) {
    const behind =
      m.input.slice(m[0].length).replace(PEM_LEAD, '') ||
      (ctx.lines[at + 1] ?? '').slice(0, MAX_BLOCK_CHARS).replace(PEM_LEAD, '');
    if (!isExampleBody(m[1], behind)) return 'body';
  }
  if (isWholeKey(base64From(ctx.lines, ctx.index, end))) return 'body';
  if (!m) return bare ? 'bare' : 'none';
  // An encrypted key, or one whose end the scan does not see, has no lengths to check: only what chance does not write
  // makes it an example.
  if (isExampleKey(m[1])) return 'none';
  const before = [
    ctx.lines[ctx.index].slice(end, end + 200),
    ...ctx.lines.slice(ctx.index + 1, at),
  ];
  if (before.some(line => /DEK-Info: ?[A-Z0-9-]+,[0-9A-F]{16}/.test(line)))
    return 'body';
  return hasEnd(ctx.lines, ctx.index, end) ? 'none' : 'bare';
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
  const rest = line.slice(end, end + MAX_BLOCK_CHARS);
  if (isPutty(start)) return /Private-Lines: ?\d/.test(rest);
  return PEM_BODY.test(skipArmor(unescape(cutAtStop(rest, MAX_BLOCK_CHARS))));
}

/** Where the text of the key ends in `line`: behind -----END ... -----, or the end of the line. */
export function keyEnd(line, end, start) {
  if (isBase64(start)) return end;
  const m = (isPutty(start) ? PUTTY_CLOSE : CLOSE).exec(line.slice(end));
  return m ? end + m.index + m[0].length : line.length;
}

/** The last line of the (last) key that starts in line `index`: its -----END or Private-MAC line, or its last line of base64. */
export function lastKeyLine(lines, index) {
  const start = [...lines[index].matchAll(KEY_START)].at(-1);
  if (start) {
    // a key that is whole in its line does not go on
    const rest = lines[index].slice(start.index + start[0].length);
    if (isBase64(start[0])) {
      const text = Buffer.from(start[0], 'base64').toString('latin1');
      if (CLOSE.test(text) || PUTTY_CLOSE.test(text)) return index;
    }
    if ((isPutty(start[0]) ? PUTTY_CLOSE : CLOSE).test(rest)) return index;
  }
  const last = Math.min(lines.length, index + MAX_BLOCK_LINES);
  let continued = false; // see pemState
  let i = index + 1;
  for (; i < last; i++) {
    if (CLOSE.test(lines[i]) || /^\W*Private-MAC: /.test(lines[i])) return i;
    if (lines[i].search(KEY_START) !== -1) break; // the next key
    const text = unescape(lines[i].slice(0, MAX_BLOCK_CHARS))
      .replace(MARK, '')
      .replace(PEM_LEAD, '');
    if (text === '' || continued || ARMOR.test(text)) {
      continued = text !== '' && /(?<!\\[nrt])\\$/.test(text);
      continue;
    }
    if (
      !/^[A-Za-z0-9+/=]+(?:[\s"'`,;()[\]\\][\s"'`+,;()[\]\\]*)?$/.test(
        text.split(BREAK).join(' ')
      )
    )
      break;
  }
  return i - 1;
}
