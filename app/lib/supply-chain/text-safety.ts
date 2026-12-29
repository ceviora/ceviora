/**
 * The one set of characters that must not reach a notification, shared by `plain()` (finding-delivery.ts) and
 * `oneLine()` (suspicious.ts). No imports: both files can import it without a cycle.
 *
 * C0 / C1 controls (CR, LF, NUL), the soft hyphen, the Arabic letter mark, zero-width and bidi marks (U+200B-200F,
 * U+2028-202E, U+2066-2069), the invisible operators (U+2060-2064) and the byte order mark. Written as numbers, so that
 * no invisible character is in this file.
 */
const UNSAFE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];

const isUnsafe = (cp: number): boolean =>
  UNSAFE_RANGES.some(([from, to]) => cp >= from && cp <= to);

/** Every unsafe character becomes a space (one for one; nothing is collapsed or cut). */
export function replaceUnsafe(text: string): string {
  return Array.from(text)
    .map(c => (isUnsafe(c.codePointAt(0)!) ? ' ' : c))
    .join('');
}
