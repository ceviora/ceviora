/**
 * ADR-0024 pillar 2: does a title name the vendor AND say something was breached? A deterministic rule with no
 * pattern from outside: an alias is searched as plain text (a `(a+)+$` alias is just those characters), at word
 * boundaries, without regard to case. Both parts are needed: "GitHub Copilot ships a new model" has the vendor and
 * no breach term, "Retailer X data breach" has a term and no vendor.
 *
 * The breach terms are phrases that say an incident HAPPENED. Single words that also describe a product feature or a
 * security topic ("leaked", "OAuth token") are not terms: "GitHub finds leaked credentials in your repos" is a feature.
 * A title that is advice or a feature ("how to ...", "detect ...") is not an incident even when it has a term.
 */
import { cleanText } from './sanitize';

/** Phrases that say an incident happened (English, Japanese). Matched as whole words / phrases. */
export const BREACH_TERMS: readonly string[] = [
  'breach',
  'breached',
  'was breached',
  'data breach',
  'security breach',
  'compromised',
  'unauthorized access',
  'unauthorised access',
  'security incident',
  'hacked',
  'was hacked',
  'stole',
  'stolen credentials',
  'stolen tokens',
  'tokens stolen',
  'tokens were stolen',
  'credentials stolen',
  'credentials were exposed',
  'credentials exposed',
  '不正アクセス',
  '情報漏えい',
  '情報漏洩',
  '漏えい',
  '漏洩',
  '流出',
  '侵害',
  '乗っ取り',
];

/** Titles with one of these are advice or a feature, not an incident (matched like the terms). */
export const NOT_AN_INCIDENT: readonly string[] = [
  'how to',
  'best practices',
  'tips',
  'detect',
  'detecting',
  'prevent',
  'preventing',
  'protect',
  'protecting',
  '著作権侵害',
  '特許侵害',
  '権利侵害',
];

const WORD = /[\p{L}\p{N}_]/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/u;

/** Letters and digits of a script written with spaces. CJK text has no spaces, so it needs no boundary: see below. */
const isLatinWord = (c: string) => WORD.test(c) && !CJK.test(c);

/** Lower-cased by code point rules (no locale), NFC, with the same cleaning as a stored title. */
function fold(text: string): string {
  return cleanText(text).toLowerCase();
}

/**
 * True when `needle` occurs in `haystack` (both already folded) at word boundaries. Only a needle end that is a
 * letter or digit of a spaced script needs one (so `c++` and `.net` can be searched). Where the script changes (Latin
 * next to Japanese, as in "GitHubの情報漏洩") the neighbour is not a word character of the needle's script, so that is a
 * boundary; a Japanese term inside Japanese text needs none.
 */
function containsPhrase(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false;
  const chars = Array.from(needle);
  const first = chars[0]!;
  const last = chars[chars.length - 1]!;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return false;
    const before = at === 0 ? '' : Array.from(haystack.slice(Math.max(0, at - 2), at)).pop()!;
    const afterIndex = at + needle.length;
    const after = afterIndex >= haystack.length ? '' : Array.from(haystack.slice(afterIndex, afterIndex + 2))[0]!;
    const startOk = !isLatinWord(first) || before === '' || !isLatinWord(before);
    const endOk = !isLatinWord(last) || after === '' || !isLatinWord(after);
    if (startOk && endOk) return true;
    from = at + 1;
  }
}

export function mentionsAlias(title: string, aliases: readonly string[]): boolean {
  const text = fold(title);
  return aliases.some(alias => containsPhrase(text, fold(alias)));
}

export function mentionsBreach(title: string): boolean {
  const text = fold(title);
  return BREACH_TERMS.some(term => containsPhrase(text, term));
}

export function isAdviceOrFeature(title: string): boolean {
  const text = fold(title);
  return NOT_AN_INCIDENT.some(term => containsPhrase(text, term));
}

/** The decision for one title and one vendor's aliases. */
export function titleMatchesVendorIncident(title: string, aliases: readonly string[]): boolean {
  return mentionsBreach(title) && mentionsAlias(title, aliases) && !isAdviceOrFeature(title);
}
