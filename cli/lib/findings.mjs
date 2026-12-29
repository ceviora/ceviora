// The shape every Ceviora CI check hands to `ceviora-issues` (dependencies, workflows, secrets; ADR-0024). No dependencies.
// The key is its own module so the workflow check's fingerprint covers the key and not the dependency findings (TDA-4)
export { findingKey, KEY_PATTERN, MAX_KEY_LENGTH } from './finding-key.mjs';
import { findingKey, KEY_PATTERN, MAX_KEY_LENGTH } from './finding-key.mjs';
import { UNSAFE } from './unsafe-chars.mjs';

/**
 * One finding.
 *
 * `key` identifies the finding across runs and ends up, in clear, in a GitHub Issue (public or not): it must be stable
 * and harmless to publish (`MAL-2025-1234:npm:foo@1.2.3`). Never put a secret value, or a hash of one, in it.
 *
 * `group` (optional) makes findings share one Issue (a table) instead of one Issue each.
 *
 * @typedef {object} Finding
 * @property {'dependencies'|'workflows'|'secrets'} source
 * @property {string} key
 * @property {string} title
 * @property {string} body    plain text; untrusted (it may quote advisory text), neutralized before it reaches Markdown
 * @property {'critical'|'high'|'medium'|'low'} severity
 * @property {string} [group]
 */

export const SOURCES = ['dependencies', 'workflows', 'secrets'];
export const SEVERITIES = ['critical', 'high', 'medium', 'low'];

export const MAX_FINDINGS = 5000;
export const MAX_TITLE_LENGTH = 300;
export const MAX_BODY_LENGTH = 20_000;

const GROUP_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const FIELDS = new Set(['source', 'key', 'title', 'body', 'severity', 'group']);

export class FindingsError extends Error {}

/**
 * Validates a parsed JSON value and returns the findings. Throws FindingsError at the first problem: a file that is
 * partly wrong is not trusted at all (the caller then changes nothing).
 *
 * @param {unknown} input
 * @param {string} [expectedSource] every finding must come from this source
 * @returns {Finding[]}
 */
export function validateFindings(input, expectedSource) {
  if (!Array.isArray(input))
    throw new FindingsError('findings must be a JSON array');
  if (input.length > MAX_FINDINGS)
    throw new FindingsError(`too many findings (max ${MAX_FINDINGS})`);
  const seen = new Set();
  return input.map((item, index) => {
    const at = `findings[${index}]`;
    if (item === null || typeof item !== 'object' || Array.isArray(item))
      throw new FindingsError(`${at} is not an object`);
    for (const name of Object.keys(item))
      if (!FIELDS.has(name))
        throw new FindingsError(`${at} has an unknown field`);
    const { source, key, title, body, severity, group } = item;
    if (!SOURCES.includes(source))
      throw new FindingsError(`${at}.source is invalid`);
    if (expectedSource && source !== expectedSource)
      throw new FindingsError(`${at}.source is not ${expectedSource}`);
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.length > MAX_KEY_LENGTH ||
      !KEY_PATTERN.test(key)
    ) {
      throw new FindingsError(`${at}.key is invalid`);
    }
    if (seen.has(key)) throw new FindingsError(`${at}.key is a duplicate`);
    seen.add(key);
    if (
      typeof title !== 'string' ||
      title.trim() === '' ||
      title.length > MAX_TITLE_LENGTH
    )
      throw new FindingsError(`${at}.title is invalid`);
    if (typeof body !== 'string' || body.length > MAX_BODY_LENGTH)
      throw new FindingsError(`${at}.body is invalid`);
    if (!SEVERITIES.includes(severity))
      throw new FindingsError(`${at}.severity is invalid`);
    if (
      group !== undefined &&
      (typeof group !== 'string' || !GROUP_PATTERN.test(group))
    )
      throw new FindingsError(`${at}.group is invalid`);
    return {
      source,
      key,
      title,
      body,
      severity,
      ...(group !== undefined ? { group } : {}),
    };
  });
}

const KNOWN_RESULT_STATUSES = new Set(['compromised', 'vulnerable', 'clean']);

/**
 * Whether a server verdict is a result (needed, not enough, to write findings from it: see main in ceviora-check.mjs). Anything else (stale, unknown, a status this
 * version does not know, a missing `fail`, a missing findings list, "compromised" without a finding) is not a result:
 * writing `[]` for it would make `ceviora-issues` close every open Issue.
 */
export function isConclusiveVerdict(verdict) {
  if (!verdict || verdict.contractVersion !== CONTRACT_VERSION) return false;
  // The match reached its limits: the findings are not the whole list, and an Issue closed from them could be open
  if (isLimitedVerdict(verdict)) return false;
  if (!KNOWN_RESULT_STATUSES.has(verdict.status)) return false;
  if (typeof verdict.fail !== 'boolean' || !Array.isArray(verdict.findings))
    return false;
  if (!verdict.findings.every(isContractFinding)) return false;
  // A clean verdict that says "fail" or lists findings contradicts itself
  if (verdict.status === 'clean')
    return verdict.fail === false && verdict.findings.length === 0;
  return verdict.status !== 'compromised' || verdict.findings.length > 0;
}

/**
 * Whether the server says its match reached the limits of one match (ADR-0023 section 7): either key, whatever its
 * value (a value this version does not know is a limit too), so the findings are not the whole list.
 */
export function isLimitedVerdict(verdict) {
  return (
    verdict !== null &&
    typeof verdict === 'object' &&
    (Object.hasOwn(verdict, 'limit') || Object.hasOwn(verdict, 'notEvaluated'))
  );
}

// The server's CheckResponseSchema (app/lib/supply-chain/contract.ts), field by field
export const CONTRACT_VERSION = 1;
const REASONS = new Set(['listed-version', 'semver-range', 'ecosystem-range']);
const isString = value => typeof value === 'string';

function isContractFinding(f) {
  return (
    f !== null &&
    typeof f === 'object' &&
    isString(f.advisoryId) &&
    typeof f.isMalicious === 'boolean' &&
    (f.summary === null || isString(f.summary)) &&
    Array.isArray(f.aliases) &&
    f.aliases.every(isString) &&
    isString(f.ecosystem) &&
    isString(f.name) &&
    isString(f.version) &&
    typeof f.direct === 'boolean' &&
    typeof f.dev === 'boolean' &&
    REASONS.has(f.reason)
  );
}

const oneLine = (value, max) =>
  String(value ?? '')
    .replace(UNSAFE, ' ')
    .trim()
    .slice(0, max);

/** `via sha2, digest and others`: the direct dependencies a package comes from, or undefined when it is not known. */
export const originsText = origins =>
  origins && origins.names.length > 0
    ? `via ${origins.names.join(', ')}${origins.more ? ' and others' : ''}`
    : undefined;

/**
 * Findings of a `ceviora-check` verdict: one per advisory and package version. Malicious versions are critical and
 * get their own Issue; known vulnerabilities are medium and share the `vulnerable` group.
 *
 * `verdict.directKnown` false (the check command sets it): the lockfile does not say which packages are direct (ADR-0033), so no package is called
 * transitive.
 *
 * `verdict.originsOf` (set the same way) tells where a package that is not direct comes from.
 *
 * @param {{findings?: unknown, directKnown?: boolean, originsOf?: Function}} verdict
 * @returns {Finding[]}
 */
export function findingsFromVerdict(verdict) {
  const directKnown = verdict?.directKnown !== false;
  const list = Array.isArray(verdict?.findings) ? verdict.findings : [];
  // Never invent a finding from a broken element
  if (!list.every(isContractFinding))
    throw new FindingsError(
      'a finding of the verdict does not match the contract'
    );
  const out = new Map();
  for (const f of list) {
    const key = findingKey([
      f.advisoryId,
      f.ecosystem,
      `${f.name}@${f.version}`,
    ]);
    const malicious = f.isMalicious === true;
    const before = out.get(key);
    // Listed as compromised and as only vulnerable: compromised, whatever the order, so that its Issue is not closed
    if (!key || (before && (!malicious || before.severity === 'critical')))
      continue;
    const name = oneLine(`${f.name}@${f.version}`, 150);
    const advisory = oneLine(f.advisoryId, 80);
    const via = originsText(verdict.originsOf?.(f));
    const lines = [
      `Package: ${name} (${oneLine(f.ecosystem, 30)})`,
      `Advisory: ${advisory}`,
      ...(Array.isArray(f.aliases) && f.aliases.length > 0
        ? [
            `Aliases: ${f.aliases
              .slice(0, 10)
              .map(a => oneLine(a, 40))
              .join(', ')}`,
          ]
        : []),
      `Dependency: ${f.direct ? 'direct' : directKnown ? 'transitive' : 'unknown (this lockfile does not say which dependencies are direct)'}${f.dev ? ', dev' : ''}`,
      ...(via ? [`Path: ${oneLine(via, 700)}`] : []),
      ...(f.summary ? [`Summary: ${oneLine(f.summary, 1000)}`] : []),
    ];
    out.set(key, {
      source: 'dependencies',
      key,
      title: malicious
        ? `Compromised package version ${name} (${advisory})`
        : `${name} ${advisory}`,
      body: lines.join('\n'),
      severity: malicious ? 'critical' : 'medium',
      ...(malicious ? {} : { group: 'vulnerable' }),
    });
  }
  return [...out.values()];
}
