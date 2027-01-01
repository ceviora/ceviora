// The text of a private key as files hold it: on lines of its own, or in strings of source code, JSON and YAML, with the
// escapes, quotes and comment marks that stand around it. Pure functions: no I/O, no dependencies.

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
  'private%20key',
  'private+key',
  'putty-user-key-file-',
  ...BASE64_STARTS.map(start => start.toLowerCase()),
];
const SP = '(?: |%20|\\+)'; // also in a URL
/** The header of a key, the first line of a .ppk file, or base64 that begins like one of them. */
export const KEY_START = new RegExp(
  `-----BEGIN${SP}(?:[A-Z0-9.]+${SP})*PRIVATE${SP}KEY(?:${SP}BLOCK)?-----|` +
    '---- BEGIN SSH2 (?:[A-Z]+ )*PRIVATE KEY ----|' +
    'PuTTY-User-Key-File-\\d: ?[a-z][a-z0-9@.-]+|' +
    `${BASE64_START}[A-Za-z0-9+/]{20,}={0,2}`,
  'dg'
);
export const CLOSE = /-{4,5} ?END(?: |%20|\+)[A-Z0-9 .%+]*-{4,5}/;
export const PUTTY_CLOSE = /Private-MAC: ?[0-9a-fA-F]+/;

export const isBase64 = text =>
  BASE64_STARTS.some(start => text.startsWith(start));

export const MAX_BLOCK_CHARS = 131_072; // of one key, in a file or in a string
export const MAX_BLOCK_LINES = 2_000;
export const MAX_ARMOR_LINES = 24; // blank lines and headers (Proc-Type, Comment) between the header and the body

// `\\n` and deeper: a key in JSON that is itself a string in JSON. Every search for a run of `\` begins at its first one:
// from each of them, a long run would take the square of its length.
// Between two strings of an array (`", "`) or of a sum (`" + "`) as well: a key split into its lines.
const BREAK =
  /(?<!\\)\\+[nrt]|[\r\n]|(?<!\\)\\*["'`]\s{0,20}[,+]\s{0,20}\\*["'`]/;
export const PEM_LEAD = /^(?:\\+[nrt]|[\s"'`+,;()[\]])*/;
export const PEM_BODY = /^(?:\\+[nrt]|[\s"'`+,;()[\]])*([A-Za-z0-9+/=]{32,})/;
export const DOTS = /^(?:\.{3}|\u2026)/;
export const ARMOR = /^[A-Za-z][A-Za-z0-9-]*:/;
// where the text of a key stops at the latest: its end, or the start of the next one
export const STOP = new RegExp(
  `-{4,5} ?(?:END|BEGIN)(?: |%20|\\+)|PuTTY-User-Key-File-|${BASE64_START}`
);
// ---------------------------------------------------------------------------------------------------------------
// Taking the wrapping off

const MARK = /^\s*(?:#|\/\/|\*|>)(?:\s+|$)/; // of a comment, or of a quoted mail

const PERCENT = /%(0[ad]|2[0bf]|3[ad])/gi; // what a key and its header lines have to escape in a URL

/** `text` with "/", "+", "=" and line breaks as they are: PHP, .NET, XML and URLs write them as \/, \u002B, &#10; and %0A. */
export function unescape(text) {
  if (text.includes('\\'))
    text = text
      .replace(/(?<!\\)\\+\//g, '/')
      .replace(/(?<!\\)\\+u00(2b|2f|3d|0a|0d|22|27)/gi, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))
      );
  if (text.includes('&#'))
    text = text.replace(/&#(?:x0{0,4}[ad]|1[03]);/gi, '\n');
  return text.includes('%')
    ? text.replace(PERCENT, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    : text;
}

/** The command in front of a line that a script writes. */
export const ECHO = /^\s*(?:echo|printf|print|puts)\s+(?:-\w+\s+)?(?=["'])/;
/** A line of a script that writes the key (`echo "..." >> file`) or of a patch (`patch`), without that. */
function unwrap(line, patch) {
  if (patch && line[0] === '+') line = line.slice(1);
  const echo = ECHO.exec(line);
  return echo ? withoutRedirect(line.slice(echo[0].length)) : line;
}
/** `text` without `> file`, `>> file` or `| command` behind its last quote. */
function withoutRedirect(text) {
  const quote = Math.max(text.lastIndexOf('"'), text.lastIndexOf("'"));
  return quote !== -1 && /^\s*[>|)]/.test(text.slice(quote + 1))
    ? text.slice(0, quote + 1)
    : text;
}
/** Does line `index` hold what a patch adds? Then so do the lines of the key below it. */
const inPatch = (lines, index) => /^\+(?!\+)\s*[^\s"'`+]/.test(lines[index]);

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

/** `text` up to where the key stops at the latest. */
function cutAtStop(text) {
  const stop = STOP.exec(text);
  return stop ? text.slice(0, stop.index) : text;
}

/** The lines from `at` in line `index` on, also those written as \n in one line, without quotes, `+` and comment marks.
 * With `most`, that many characters of line `index` at the most, and no other line when there are more. */
export function* pieces(lines, index, at, most = MAX_BLOCK_CHARS) {
  let left = Math.min(most, MAX_BLOCK_CHARS);
  const isCut = lines[index].length - at > left;
  const last = Math.min(lines.length, index + MAX_BLOCK_LINES);
  const patch = inPatch(lines, index);
  for (let i = index; i < last && left > 0; i++) {
    const text =
      i === index
        ? lines[i].slice(at, at + left)
        : unwrap(lines[i].slice(0, left), patch);
    left = (i === index ? MAX_BLOCK_CHARS : left) - text.length - 1;
    const own = cutAtStop(text);
    for (const piece of unescape(
      i === index ? withoutRedirect(own) : own
    ).split(BREAK))
      yield /^[\s"'`+,;()[\]\\]*$/.test(piece)
        ? '' // what is left of `\n' +`
        : trimTail(
            piece
              .replace(MARK, '')
              .trimStart()
              .replace(/^(?:[+,(]\s*)?["'`]\s*/, '')
          );
    if (own.length < text.length || (i === index && isCut)) return;
  }
}

/** The base64 of a key: the pieces up to the first one that is something else, behind the header lines. */
export function base64From(lines, index, at) {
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
// The lines around a header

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
export const readLine = oncePerLine(whole => {
  const line = unwrap(whole.slice(0, MAX_BLOCK_CHARS).trim(), false);
  const next = unescape(line.replace(MARK, '')).replace(/(?<!\\)\\+$/, '');
  const text = next.replace(PEM_LEAD, '');
  return {
    next,
    text,
    armor: ARMOR.test(text),
    continues: /(?<!\\[nrt])\\$/.test(line), // an SSH.com header goes on behind a `\`
    example: /\.{3}|<|x{4,}/i.test(next), // `...`, <key>, xxxx: documentation
    dots: DOTS.test(whole.slice(0, MAX_BLOCK_CHARS).replace(PEM_LEAD, '')),
  };
});

/**
 * The same line, to follow a key to its end: here the escapes go first, so that a comment mark written as \/\/ is one,
 * and what stands behind the last `\` counts.
 */
export const readOn = oncePerLine(whole => {
  const text = unescape(unwrap(whole.slice(0, MAX_BLOCK_CHARS), false))
    .replace(MARK, '')
    .replace(PEM_LEAD, '');
  return {
    text,
    armor: ARMOR.test(text),
    continues: /(?<!\\[nrt])\\$/.test(text),
    // nothing but base64 and the end of a string
    base64: /^[A-Za-z0-9+/=]+(?:[\s"'`,;()[\]\\][\s"'`+,;()[\]\\]*)?$/.test(
      text.split(BREAK).join(' ')
    ),
  };
});

/** Is `line` (of readLine or readOn) blank, a header, or (`continued`) the rest of a header? */
export const isArmor = (line, continued) =>
  line.text === '' || continued || line.armor;

/**
 * What stands behind a header that ends at `end` in `line`: `rest` is the text without Proc-Type and other header lines,
 * `blank` says that there is none, and `last` that no other header (or the end of this one) follows in the line.
 */
export function headerRest(line, end) {
  const whole = line.slice(end, end + MAX_BLOCK_CHARS);
  const own = cutAtStop(whole);
  const last = own.length === whole.length;
  const text = unescape(withoutRedirect(own)).replace(/(?<!\\)\\+$/, ''); // a string that goes on in the next line
  return {
    rest: skipArmor(text),
    blank: last && text.replace(PEM_LEAD, '') === '',
    last,
  };
}
