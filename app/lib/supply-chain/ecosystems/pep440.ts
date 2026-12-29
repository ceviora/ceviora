/**
 * PEP 440 versions: parse, normalize and compare, written against the specification
 * (https://packaging.python.org/en/latest/specifications/version-specifiers/, the appendix regular expression and the
 * ordering rules). Pure functions, no dependency. A version that does not parse is `null` (the caller says "unknown").
 *
 * Numbers are kept as digit strings without leading zeros and compared by length then text, so a 40-digit segment
 * neither loses precision nor throws. Input longer than MAX_VERSION_LENGTH is refused before any matching, which keeps
 * the work linear and small for a hostile string.
 */

export const MAX_VERSION_LENGTH = 256;

type PreLetter = 'a' | 'b' | 'rc';

export interface Pep440Version {
  epoch: string;
  release: readonly string[];
  pre: { letter: PreLetter; n: string } | null;
  post: string | null;
  dev: string | null;
  /** Lower-cased segments; numeric ones without leading zeros. Not used by `comparePep440`. */
  local: readonly string[] | null;
}

// The appendix expression (case-insensitive, whitespace trimmed by the caller). Every quantifier is over a disjoint
// class, so the match is linear; the length cap bounds the input anyway.
const VERSION_RE =
  /^v?(?:(?:([0-9]+)!)?([0-9]+(?:\.[0-9]+)*)([-_.]?(alpha|a|beta|b|preview|pre|c|rc)[-_.]?([0-9]+)?)?((?:-([0-9]+))|(?:[-_.]?(post|rev|r)[-_.]?([0-9]+)?))?([-_.]?(dev)[-_.]?([0-9]+)?)?)(?:\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i;

// Only these six ASCII whitespace characters are trimmed. String.prototype.trim would also strip U+FEFF, U+00A0 and the
// other Unicode spaces, and Python's strip() strips \x1c-\x1f: neither is accepted here.
// A loop, not a /^\s+|\s+$/ replace: that expression is quadratic on a long run of inner whitespace, and it would run
// on the uncapped input before the length check (#372 CRO-5).
const ASCII_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0c, 0x0b]);
function trimAsciiSpace(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && ASCII_SPACE.has(raw.charCodeAt(start))) start += 1;
  while (end > start && ASCII_SPACE.has(raw.charCodeAt(end - 1))) end -= 1;
  return raw.slice(start, end);
}
const NON_ASCII = /[^\x00-\x7f]/;

const PRE_ALIASES: Readonly<Record<string, PreLetter>> = {
  alpha: 'a',
  a: 'a',
  beta: 'b',
  b: 'b',
  c: 'rc',
  pre: 'rc',
  preview: 'rc',
  rc: 'rc',
};

const PRE_RANK: Readonly<Record<PreLetter, number>> = { a: 0, b: 1, rc: 2 };

/** Strip leading zeros of a digit string ("007" -> "7", "000" -> "0"). */
function num(digits: string | undefined): string {
  if (digits === undefined || digits === '') return '0';
  const stripped = digits.replace(/^0+/, '');
  return stripped === '' ? '0' : stripped;
}

function compareNum(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function parseLocal(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  return raw
    .toLowerCase()
    .split(/[-_.]/)
    .map(part => (/^[0-9]+$/.test(part) ? num(part) : part));
}

function parsePre(m: RegExpExecArray): Pep440Version['pre'] {
  const letter = m[4];
  return m[3] !== undefined && letter !== undefined
    ? { letter: PRE_ALIASES[letter.toLowerCase()] as PreLetter, n: num(m[5]) }
    : null;
}

/** `-N` (implicit) and `post` / `rev` / `r` with an optional number (default 0). */
function parsePost(m: RegExpExecArray): string | null {
  if (m[6] === undefined) return null;
  return m[7] !== undefined ? num(m[7]) : num(m[9]);
}

/**
 * Parse a PEP 440 version (any spelling the specification accepts), or null. Fail-closed on text the specification does
 * not name: after trimming ASCII whitespace, any non-ASCII character makes the result null (U+FEFF, U+00A0, the Kelvin
 * sign U+212A and so on), and so does an ASCII control character such as \x1c, which packaging's strip() would have
 * removed. That is stricter than packaging on purpose: an unparsed version is "unknown", never a guess.
 */
export function parsePep440(raw: string): Pep440Version | null {
  if (typeof raw !== 'string') return null;
  const text = trimAsciiSpace(raw);
  if (text === '' || text.length > MAX_VERSION_LENGTH || NON_ASCII.test(text))
    return null;
  const m = VERSION_RE.exec(text);
  if (!m) return null;
  return {
    epoch: num(m[1]),
    release: (m[2] ?? '').split('.').map(num),
    pre: parsePre(m),
    post: parsePost(m),
    dev: m[10] !== undefined ? num(m[12]) : null,
    local: parseLocal(m[13]),
  };
}

/** The canonical spelling (`1!2.0a1.post3.dev4+local.7`), or null when the input does not parse. Idempotent. */
export function normalizePep440(raw: string): string | null {
  const v = parsePep440(raw);
  if (!v) return null;
  let out = v.epoch === '0' ? '' : `${v.epoch}!`;
  out += v.release.join('.');
  if (v.pre) out += `${v.pre.letter}${v.pre.n}`;
  if (v.post !== null) out += `.post${v.post}`;
  if (v.dev !== null) out += `.dev${v.dev}`;
  if (v.local) out += `+${v.local.join('.')}`;
  return out;
}

/** The release with its trailing zero segments dropped, so 1.0 and 1.0.0 compare equal. */
function trimmedRelease(release: readonly string[]): readonly string[] {
  let end = release.length;
  while (end > 1 && release[end - 1] === '0') end -= 1;
  return release.slice(0, end);
}

function compareRelease(a: readonly string[], b: readonly string[]): number {
  const x = trimmedRelease(a);
  const y = trimmedRelease(b);
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareNum(x[i] ?? '0', y[i] ?? '0');
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/**
 * Where the pre-release part sorts: a dev-only version (no pre, no post) is below every pre-release; a final or post
 * version is above all of them. Returns [rank, n] with rank -1 (dev-only), 0..2 (a, b, rc), 3 (none).
 */
function preKey(v: Pep440Version): [number, string] {
  if (v.pre) return [PRE_RANK[v.pre.letter], v.pre.n];
  if (v.post === null && v.dev !== null) return [-1, '0'];
  return [3, '0'];
}

/** Optional number where absent sorts before (`absentFirst`) or after every present one. */
function compareOptional(
  a: string | null,
  b: string | null,
  absentFirst: boolean
): number {
  if (a === null && b === null) return 0;
  if (a === null) return absentFirst ? -1 : 1;
  if (b === null) return absentFirst ? 1 : -1;
  return compareNum(a, b);
}

/**
 * Compare two parsed versions: -1, 0 or 1. The local segment is ignored on purpose (design decision: a local version
 * such as `2.0.0+cu118` is treated as its public version `2.0.0`, so it falls inside the range of `2.0.0`; the safe side
 * for a vulnerability match). The result is a total preorder: reflexive, antisymmetric up to equal public versions,
 * transitive. It therefore differs from packaging's own order (`Version(v)`, local included) for a pair where one side
 * has a local segment.
 *
 * Do not use `=== 0` to ask "is this the same version": `1.0+a` and `1.0+b` compare 0, and so do `1.0` and `1.0.0`.
 * Compare the normalized strings (`normalizePep440`) for that.
 */
export function comparePep440Parsed(
  a: Pep440Version,
  b: Pep440Version
): -1 | 0 | 1 {
  const steps = [
    compareNum(a.epoch, b.epoch),
    compareRelease(a.release, b.release),
    compareNum(String(preKey(a)[0] + 1), String(preKey(b)[0] + 1)),
    compareNum(preKey(a)[1], preKey(b)[1]),
    compareOptional(a.post, b.post, true),
    compareOptional(a.dev, b.dev, false),
  ];
  for (const cmp of steps) if (cmp !== 0) return cmp < 0 ? -1 : 1;
  return 0;
}

/** Compare two version strings, or null when either does not parse. */
export function comparePep440(a: string, b: string): -1 | 0 | 1 | null {
  const x = parsePep440(a);
  const y = parsePep440(b);
  return x && y ? comparePep440Parsed(x, y) : null;
}
