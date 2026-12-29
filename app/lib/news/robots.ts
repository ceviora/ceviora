/**
 * A small robots.txt reader (RFC 9309), with no imports so it can be tested as a table and shared with the gate.
 * No parser dependency on purpose (a new download needs its own review).
 *
 * - `parseRobots(text, token)`: the rules that apply to the product token. A group whose `User-agent` names the token
 *   (its leading `[A-Za-z_-]+`, case-insensitive: `Ceviora-RSS/1.0` is `Ceviora-RSS`) wins over `*`; groups of the same agent are merged. Lines that cannot be read (no colon, an
 *   unknown field, a pattern that does not start with `/` or `*`, an empty value, a pattern that is too long) are ignored.
 * - `isPathAllowed(rules, path)`: the longest matching pattern wins, and on a tie Allow wins. `*` matches any run of
 *   characters, a trailing `$` anchors the end. No rule matches: allowed.
 * - The matcher splits the pattern on `*` and searches left to right (no regular expression), so a hostile
 *   robots.txt cannot cost more than O(rules x pattern x path).
 */

export interface RobotsRule {
  allow: boolean;
  pattern: string;
}

/** The policy of one host. `allow-all` is a 4xx answer (RFC 9309 2.3.1.3), `rules` a 2xx one. */
export type RobotsPolicy =
  { kind: 'allow-all' } | { kind: 'rules'; rules: RobotsRule[] };

/** A pattern longer than this (after normalization) is ignored. */
export const MAX_PATTERN_CHARS = 2048;
/** At most this many rules are kept for the agent; more is reported as `overflow` (the gate then fails closed). */
export const MAX_RULES = 5000;

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
// ASCII characters a URL's path is written with a percent escape for (WHATWG path percent-encode set); `*` and `$` are
// the pattern's own characters and stay
const PATH_ESCAPED = /[ "<>`{}]/g;

/**
 * One spelling for a path or a pattern: non-ASCII characters percent-encoded as UTF-8, the characters a URL escapes
 * (space, `"`, `<`, `>`, backtick, `{`, `}`) escaped, escapes in upper case, and escapes of unreserved characters
 * decoded (`%7e` and `~` are the same octet).
 */
export function normalizeRobotsPath(value: string): string {
  // fast path: printable ASCII with nothing to escape or decode (the common case)
  if (!/[^\x21-\x7e]|["<>`{}%]/.test(value)) return value;
  const encoded = value
    .replace(/[^\x00-\x7f]+/g, run => {
      try {
        return encodeURIComponent(run);
      } catch {
        return ''; // a lone surrogate: not a valid character
      }
    })
    .replace(
      PATH_ESCAPED,
      char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
    );
  return encoded.replace(/%([0-9a-fA-F]{2})/g, (_m, hex: string) => {
    const char = String.fromCharCode(parseInt(hex, 16));
    return UNRESERVED.test(char) ? char : `%${hex.toUpperCase()}`;
  });
}

function splitLines(text: string): string[] {
  return text.replace(/^﻿/, '').split(/\r\n|\n|\r/);
}

/** `field: value` of a line, comment cut and trimmed; null when there is no field (no colon, or nothing before it). */
function readDirective(raw: string): { field: string; value: string } | null {
  const hash = raw.indexOf('#');
  const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
  const colon = line.indexOf(':');
  if (colon <= 0) return null;
  return {
    field: line.slice(0, colon).trim().toLowerCase(),
    value: line.slice(colon + 1).trim(),
  };
}

/**
 * The product token of a `User-agent` value: its leading `[A-Za-z_-]+`, lower case (so `Ceviora-RSS/1.0` is
 * `ceviora-rss`; like Google's robotstxt). `*` is kept as it is.
 */
export function agentProduct(value: string): string {
  if (value === '*') return '*';
  return (/^[A-Za-z_-]+/.exec(value)?.[0] ?? '').toLowerCase();
}

/** A rule pattern is usable when it starts with `/` or `*`, and (as normalized) is not longer than the limit. */
function isUsablePattern(raw: string, normalized: string): boolean {
  return (
    raw !== '' &&
    (raw.startsWith('/') || raw.startsWith('*')) &&
    normalized.length <= MAX_PATTERN_CHARS
  );
}

export interface ParsedRobots {
  rules: RobotsRule[];
  /** More than MAX_RULES rules apply to the agent: the file is not understood completely (the caller fails closed). */
  overflow: boolean;
}

/** The rules collected for one kind of group, at most MAX_RULES (more is `overflow`). */
class RuleBucket {
  readonly rules: RobotsRule[] = [];
  overflow = false;
  add(rule: RobotsRule): void {
    if (this.rules.length >= MAX_RULES) this.overflow = true;
    else this.rules.push(rule);
  }
}

/** The group being read: the agents named in its user-agent lines. */
interface Group {
  hasWanted: boolean;
  hasStar: boolean;
  /** The last line was a user-agent line (so the next one joins the group). */
  inAgentLines: boolean;
  open: boolean;
}

/** A user-agent line: it starts a group unless the last line was one too. True when it names the token. */
function readAgentLine(group: Group, value: string, wanted: string): boolean {
  if (!group.inAgentLines) {
    group.hasWanted = false;
    group.hasStar = false;
  }
  group.inAgentLines = true;
  group.open = true;
  const agent = agentProduct(value);
  if (agent === wanted) group.hasWanted = true;
  if (agent === '*') group.hasStar = true;
  return agent === wanted;
}

/** An allow / disallow line of a group that is ours, as a usable rule; null for anything else. */
function readRuleLine(
  group: Group,
  field: string,
  value: string
): RobotsRule | null {
  group.inAgentLines = false;
  // a rule before any user-agent line belongs to no group; a group of another agent is not ours
  if (!group.open || (!group.hasWanted && !group.hasStar)) return null;
  const pattern = normalizeRobotsPath(value);
  return isUsablePattern(value, pattern)
    ? { allow: field === 'allow', pattern }
    : null; // an empty Disallow allows everything
}

/** The rules for `token`, and whether there were too many. See the file comment for the group rules. */
export function parseRobotsResult(text: string, token: string): ParsedRobots {
  const wanted = agentProduct(token);
  const specific = new RuleBucket();
  const star = new RuleBucket();
  let hasSpecific = false;
  const group: Group = {
    hasWanted: false,
    hasStar: false,
    inAgentLines: false,
    open: false,
  };

  for (const raw of splitLines(text)) {
    const directive = readDirective(raw);
    if (!directive) continue;
    const { field, value } = directive;
    if (field === 'user-agent') {
      if (readAgentLine(group, value, wanted)) hasSpecific = true;
    } else if (field === 'allow' || field === 'disallow') {
      const rule = readRuleLine(group, field, value);
      if (rule) (group.hasWanted ? specific : star).add(rule);
    } // any other field is ignored, and the group goes on
  }
  const chosen = hasSpecific ? specific : star;
  return { rules: chosen.rules, overflow: chosen.overflow };
}

/** The rules for `token` (see parseRobotsResult). */
export function parseRobots(text: string, token: string): RobotsRule[] {
  return parseRobotsResult(text, token).rules;
}

/** Whether `pattern` (already normalized) matches the start of `path` (`$` anchors the end, `*` is any run). */
export function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  const first = parts[0] ?? '';
  if (!path.startsWith(first)) return false;
  if (parts.length === 1) return !anchored || path.length === first.length;
  // the segments between two `*`, each found at its first place after the one before (leftmost is always enough)
  let position = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = path.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
  }
  const last = parts[parts.length - 1] ?? '';
  return anchored
    ? path.length - last.length >= position && path.endsWith(last)
    : path.indexOf(last, position) >= 0;
}

/** True when no rule forbids the path (the longest match decides, Allow wins a tie). */
export function isPathAllowed(
  rules: readonly RobotsRule[],
  pathAndQuery: string
): boolean {
  const path = normalizeRobotsPath(pathAndQuery || '/');
  let best: RobotsRule | null = null;
  for (const rule of rules) {
    if (!patternMatches(rule.pattern, path)) continue;
    if (
      !best ||
      rule.pattern.length > best.pattern.length ||
      (rule.pattern.length === best.pattern.length && rule.allow && !best.allow)
    )
      best = rule;
  }
  return best ? best.allow : true;
}

/** Whether a policy allows a URL (path and query are what a rule is matched against). */
export function policyAllows(policy: RobotsPolicy, url: URL): boolean {
  return policy.kind === 'allow-all'
    ? true
    : isPathAllowed(policy.rules, `${url.pathname}${url.search}`);
}
