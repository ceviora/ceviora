// Incident definitions for `ceviora-replay` (ADR-0025). A definition is a JSON file: what happened, when, how to
// recognise an affected run, and the ordered steps to recover. Real incidents and drills ("what if the action we use
// had been compromised") have the same shape. Hand-written validation: the CLI has no dependencies, and anything
// that is not understood is rejected, never guessed.

import { NAME, VERSION } from './lockfile.mjs';
import { SHA40 } from './replay-shared.mjs';
import { UNSAFE_CLASS } from './unsafe-chars.mjs';
import { isRepoName } from './replay-paths.mjs';

export class IncidentError extends Error {}

export const KINDS = ['npm-campaign', 'action', 'vendor'];
export const VARIANTS = ['readsRunnerMemory', 'wiper', 'selfPropagating'];
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Any unsafe character of unsafe-chars.mjs (control, bidi, zero-width, format): a definition is rejected (TDA-4b). No `g`: `exec` starts at 0. */
const CONTROL = new RegExp(`[${UNSAFE_CLASS}]`, 'u');
const ADVISORY =
  /^(GHSA(-[a-z0-9]{4}){3}|CVE-\d{4}-\d{4,}|MAL-\d{4}-\d+|OSV-\d{4}-\d+|GMS-\d{4}-\d+)$/;
const SECRET_PATTERN = /^[A-Z_][A-Z0-9_]*\*?$/;
const LIMITS = {
  text: 500,
  steps: 30,
  packages: 5000,
  refs: 200,
  sources: 20,
  title: 200,
};

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function only(object, keys, where) {
  for (const key of Object.keys(object))
    if (!keys.includes(key))
      throw new IncidentError(`${where}: unknown key "${key}"`);
}

function iso(value, where) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw new IncidentError(
      `${where} must be an ISO 8601 UTC time like 2025-03-14T00:00:00Z`
    );
  }
  return value;
}

function httpsUrl(value, where) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new IncidentError(`${where} is not a URL`);
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new IncidentError(`${where} must be a plain https URL`);
  return url.href;
}

function list(value, where, max, each) {
  if (!Array.isArray(value) || value.length === 0)
    throw new IncidentError(`${where} must be a non-empty array`);
  if (value.length > max)
    throw new IncidentError(`${where} has more than ${max} entries`);
  return value.map((item, i) => each(item, `${where}[${i}]`));
}

const text = (value, where, max = LIMITS.text) => {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max)
    throw new IncidentError(`${where} must be a string of 1-${max} characters`);
  const unsafe = CONTROL.exec(value);
  if (unsafe)
    throw new IncidentError(
      `${where} must not contain control or invisible format characters (U+${unsafe[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`
    );
  return value;
};

function validateMatch(kind, match) {
  if (!isObject(match)) throw new IncidentError('match must be an object');
  if (kind === 'npm-campaign') {
    only(match, ['npm', 'partial'], 'match');
    const npm = list(match.npm, 'match.npm', LIMITS.packages, (s, w) => {
      const at = typeof s === 'string' ? s.lastIndexOf('@') : -1;
      if (
        at <= 0 ||
        !NAME.test(s.slice(0, at)) ||
        !VERSION.test(s.slice(at + 1))
      )
        throw new IncidentError(`${w} must look like name@version`);
      return s;
    });
    if (match.partial !== undefined && typeof match.partial !== 'boolean')
      throw new IncidentError('match.partial must be true or false');
    return { npm, partial: match.partial === true };
  }
  if (kind === 'action') {
    only(match, ['action'], 'match');
    const a = match.action;
    if (!isObject(a)) throw new IncidentError('match.action must be an object');
    only(
      a,
      ['repo', 'maliciousShas', 'mutableRefsAffected', 'refs'],
      'match.action'
    );
    if (!isRepoName(a.repo))
      throw new IncidentError('match.action.repo must be owner/repo');
    const shas =
      a.maliciousShas === undefined
        ? []
        : list(
            a.maliciousShas,
            'match.action.maliciousShas',
            LIMITS.refs,
            (s, w) => {
              if (typeof s !== 'string' || !SHA40.test(s))
                throw new IncidentError(`${w} must be a 40-hex commit SHA`);
              return s;
            }
          );
    const refs =
      a.refs === undefined
        ? []
        : list(a.refs, 'match.action.refs', LIMITS.refs, (s, w) =>
            text(s, w, 100)
          );
    if (
      a.mutableRefsAffected !== undefined &&
      typeof a.mutableRefsAffected !== 'boolean'
    ) {
      throw new IncidentError(
        'match.action.mutableRefsAffected must be a boolean'
      );
    }
    return {
      action: {
        repo: a.repo.toLowerCase(),
        maliciousShas: shas,
        mutableRefsAffected: a.mutableRefsAffected === true,
        refs,
      },
    };
  }
  only(match, ['secretNames'], 'match');
  return {
    secretNames: list(
      match.secretNames,
      'match.secretNames',
      LIMITS.refs,
      (s, w) => {
        if (typeof s !== 'string' || !SECRET_PATTERN.test(s))
          throw new IncidentError(
            `${w} must be an upper-case secret name, optionally ending in *`
          );
        return s;
      }
    ),
  };
}

/** Returns a normalized definition or throws IncidentError. Nothing is read from the definition but these fields. */
export function validateIncident(raw) {
  if (!isObject(raw))
    throw new IncidentError('the definition must be a JSON object');
  only(
    raw,
    [
      'schema',
      'id',
      'title',
      'kind',
      'drill',
      'period',
      'match',
      'variants',
      'steps',
      'sources',
      'unverified',
      'advisories',
    ],
    'definition'
  );
  if (raw.schema !== 'ceviora-incident/1')
    throw new IncidentError('schema must be "ceviora-incident/1"');
  if (typeof raw.id !== 'string' || !ID.test(raw.id))
    throw new IncidentError(
      'id must be lower-case letters, digits and hyphens'
    );
  if (!KINDS.includes(raw.kind))
    throw new IncidentError(`kind must be one of ${KINDS.join(', ')}`);
  if (!isObject(raw.period))
    throw new IncidentError('period must be an object');
  only(raw.period, ['start', 'end'], 'period');
  const start = iso(raw.period.start, 'period.start');
  const end = iso(raw.period.end, 'period.end');
  if (Date.parse(start) >= Date.parse(end))
    throw new IncidentError('period.start must be before period.end');
  if (!isObject(raw.variants))
    throw new IncidentError('variants must be an object');
  only(raw.variants, VARIANTS, 'variants');
  const variants = {};
  for (const name of VARIANTS) {
    if (typeof raw.variants[name] !== 'boolean')
      throw new IncidentError(`variants.${name} must be true or false`);
    variants[name] = raw.variants[name];
  }
  const steps = list(raw.steps, 'steps', LIMITS.steps, (s, w) => {
    if (!isObject(s)) throw new IncidentError(`${w} must be an object`);
    only(s, ['text', 'link'], w);
    return {
      text: text(s.text, `${w}.text`),
      ...(s.link === undefined ? {} : { link: httpsUrl(s.link, `${w}.link`) }),
    };
  });
  const sources = list(raw.sources, 'sources', LIMITS.sources, (s, w) => {
    if (!isObject(s)) throw new IncidentError(`${w} must be an object`);
    only(s, ['url', 'retrievedAt'], w);
    if (
      typeof s.retrievedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(s.retrievedAt)
    )
      throw new IncidentError(`${w}.retrievedAt must be YYYY-MM-DD`);
    return { url: httpsUrl(s.url, `${w}.url`), retrievedAt: s.retrievedAt };
  });
  const unverified =
    raw.unverified === undefined
      ? []
      : list(raw.unverified, 'unverified', 50, (s, w) => text(s, w, 300));
  const advisories =
    raw.advisories === undefined
      ? []
      : list(raw.advisories, 'advisories', 50, (s, w) => {
          if (typeof s !== 'string' || !ADVISORY.test(s))
            throw new IncidentError(`${w} must be a GHSA, CVE, MAL or OSV id`);
          return s;
        });
  if (raw.drill !== undefined && typeof raw.drill !== 'boolean')
    throw new IncidentError('drill must be a boolean');
  return {
    schema: raw.schema,
    id: raw.id,
    title: text(raw.title, 'title', LIMITS.title),
    kind: raw.kind,
    drill: raw.drill === true,
    period: { start, end },
    match: validateMatch(raw.kind, raw.match),
    variants,
    steps,
    sources,
    unverified,
    advisories,
  };
}

export function parseIncident(content) {
  let raw;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new IncidentError('the definition is not valid JSON');
  }
  return validateIncident(raw);
}
