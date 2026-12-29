// Builds the package list (`match.npm`) of an incident definition for `ceviora-replay` from OSV advisories.
//
//   pnpm replay:osv MAL-2026-11524 GHSA-3p9h-f68w-m6fx [--out list.json]
//
// Prints { advisories, npm, rangesOnly, complete, sources }: the npm versions the advisories list (sorted, without
// duplicates, ready to paste into `match.npm`), the packages an advisory names only by a version range (they cannot be
// listed without a registry), `complete: false` when there are any, and where each advisory came from. A human decides
// the rest: whether the list is complete (`match.partial`), the period, the steps. What OSV lists is a lower bound.
//
// The only host asked is the one the server's OSV sync reads (app/lib/supply-chain/osv-source.ts): the OSV bucket
// https://osv-vulnerabilities.storage.googleapis.com, one GET of `npm/<id>.json` per advisory, with no credentials, no
// redirect followed, a timeout and a size limit on every answer.
//
// Exit codes: 0 the list is complete, 3 the list is a lower bound (a package without an explicit version, or an advisory
// with nothing to list), 2 wrong usage or an advisory that could not be read (nothing is printed then).

import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readCapped } from '../cli/lib/github-http.mjs';
import { NAME, VERSION } from '../cli/lib/lockfile.mjs';

/** Same bucket as OSV_BUCKET in app/lib/supply-chain/osv-source.ts (a test keeps them equal). */
export const OSV_BUCKET = 'https://osv-vulnerabilities.storage.googleapis.com';
export const ECOSYSTEM = 'npm';
export const MAX_ADVISORIES = 50;
const MAX_BYTES = 2 * 1024 * 1024; // the server's MAX_RECORD_BYTES
const TIMEOUT_MS = 30_000;
const ADVISORY = /^(?:MAL-\d{4}-\d+|GHSA(?:-[a-z0-9]{4}){3}|OSV-\d{4}-\d+)$/;

export class OsvError extends Error {}

/** One advisory, as the OSV bucket serves it. Throws OsvError for anything that is not a readable answer. */
export async function fetchAdvisory(id, fetchImpl = globalThis.fetch) {
  if (!ADVISORY.test(id))
    throw new OsvError(`${id}: not a MAL-, GHSA- or OSV- advisory id`);
  let response;
  try {
    response = await fetchImpl(`${OSV_BUCKET}/${ECOSYSTEM}/${id}.json`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': 'ceviora-replay-osv',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new OsvError(`${id}: the request failed`);
  }
  if (response.status >= 300 && response.status < 400)
    throw new OsvError(`${id}: OSV answered with a redirect`);
  if (response.status === 404)
    throw new OsvError(`${id}: OSV has no ${ECOSYSTEM} record with this id`);
  if (!response.ok)
    throw new OsvError(`${id}: OSV answered ${response.status}`);
  let body;
  try {
    body = JSON.parse(await readCapped(response, MAX_BYTES));
  } catch {
    throw new OsvError(`${id}: the answer is too large or not JSON`);
  }
  if (
    body?.id !== id &&
    !(Array.isArray(body?.aliases) && body.aliases.includes(id))
  ) {
    throw new OsvError(`${id}: the answer is for another advisory`);
  }
  return { ...body, id }; // named by what was asked for, not by what the answer says
}

/**
 * The npm `name@version` entries of the advisories (explicit versions only), and the packages that have none, counted
 * per package: a package an advisory names only by ranges is `rangesOnly`, even when another package of the same
 * advisory lists versions. A withdrawn advisory adds nothing and is noted.
 */
export function npmVersions(advisories) {
  const specs = new Set();
  const listed = new Set();
  const ranged = new Set();
  const notes = [];
  for (const advisory of advisories) {
    if (advisory.withdrawn) {
      notes.push(
        `${advisory.id}: withdrawn on ${String(advisory.withdrawn).slice(0, 10)}, not used`
      );
      continue;
    }
    let found = 0;
    for (const affected of Array.isArray(advisory.affected)
      ? advisory.affected
      : []) {
      if (affected?.package?.ecosystem !== 'npm') continue;
      const name = affected.package.name;
      const versions = Array.isArray(affected.versions)
        ? affected.versions
        : [];
      let valid = 0;
      for (const version of versions) {
        if (
          typeof name === 'string' &&
          typeof version === 'string' &&
          NAME.test(name) &&
          VERSION.test(version)
        ) {
          specs.add(`${name}@${version}`);
          valid += 1;
        } else
          notes.push(
            `${advisory.id}: skipped an entry that is not a valid npm name and version`
          );
      }
      if (valid > 0) {
        listed.add(name);
        found += valid;
      } else if (typeof name === 'string' && NAME.test(name)) ranged.add(name);
    }
    if (found === 0)
      notes.push(`${advisory.id}: no explicit npm version is listed`);
  }
  const rangesOnly = [...ranged].filter(name => !listed.has(name)).sort();
  return { npm: [...specs].sort(), rangesOnly, notes };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const out = deps.stdout ?? (s => process.stdout.write(s));
  const err = deps.stderr ?? (s => process.stderr.write(s));
  const write = deps.writeFile ?? writeFileSync;
  const today = new Date((deps.nowMs ?? Date.now)()).toISOString().slice(0, 10);
  const ids = [];
  let outFile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') outFile = argv[++i] ?? null;
    else if (argv[i].startsWith('-')) {
      err(`replay-incident-from-osv: unknown option ${argv[i]}\n`);
      return 2;
    } else ids.push(argv[i]);
  }
  if (
    ids.length === 0 ||
    ids.length > MAX_ADVISORIES ||
    (argv.includes('--out') && !outFile)
  ) {
    err(
      `usage: replay-incident-from-osv <MAL-... | GHSA-...> [...] [--out file]  (1 to ${MAX_ADVISORIES} ids)\n`
    );
    return 2;
  }
  const unique = [...new Set(ids)].sort();
  const advisories = [];
  try {
    for (const id of unique)
      advisories.push(await fetchAdvisory(id, deps.fetchImpl));
  } catch (error) {
    err(
      `replay-incident-from-osv: ${error instanceof OsvError ? error.message : 'unexpected error'}\n`
    );
    return 2;
  }
  const { npm, rangesOnly, notes } = npmVersions(advisories);
  for (const note of notes) err(`replay-incident-from-osv: ${note}\n`);
  if (rangesOnly.length > 0)
    err(
      `replay-incident-from-osv: ${rangesOnly.length} package(s) have only version ranges: the list is a lower bound\n`
    );
  const complete = rangesOnly.length === 0;
  const text = `${JSON.stringify(
    {
      advisories: unique,
      npm,
      rangesOnly,
      complete,
      sources: unique.map(id => ({
        url: `https://osv.dev/vulnerability/${id}`,
        retrievedAt: today,
      })),
    },
    null,
    2
  )}\n`;
  if (outFile) write(outFile, text);
  else out(text);
  return complete ? 0 : 3;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = await main();
}
