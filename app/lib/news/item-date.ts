/** The dates of the items of a news feed: what can be read, and one bad date does not stop the rest of the feed. */
import type Parser from 'rss-parser';

/** A time and then a zone in letters. A.M. / P.M. is not a zone. */
const LETTER_ZONE = /^(.*\d{1,2}:\d{2}(?::\d{2})?)\s+(?![AP]M$)[A-Z]{2,5}$/i;

function parse(text: string): Date | null {
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The date of an item, or null. A zone in letters that `Date` does not know (JST, CEST, BST...) is read as UTC, as RFC 5322
 * section 4.3 says: the letters are ambiguous, and the error is under a day.
 */
export function readItemDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const zone = LETTER_ZONE.exec(text);
  return parse(text) ?? (zone ? parse(`${zone[1]} GMT`) : null);
}

type AtomEntry = Record<string, unknown[] | undefined>;
type AtomParser = {
  parseItemAtom?: (entry: AtomEntry) => Record<string, unknown>;
};

/**
 * rss-parser throws for the whole feed when one Atom entry has a date it cannot read. The dates are read here instead:
 * `published`, then `updated`, else the entry has none.
 */
export function tolerateAtomDates(parser: Parser): Parser {
  const inner = parser as unknown as AtomParser;
  const original = inner.parseItemAtom;
  if (!original) return parser;
  inner.parseItemAtom = entry => {
    const { published, updated, ...rest } = entry;
    const item = original.call(parser, rest);
    const date = readItemDate(published?.[0]) ?? readItemDate(updated?.[0]);
    if (date) item['pubDate'] = date.toISOString();
    return item;
  };
  return parser;
}
