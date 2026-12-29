// Lists the compromised npm packages that no shipped incident definition covers yet, most used first.
//
//   pnpm incidents:candidates --since 2026-12-29 [--min-downloads 10000] [--out file.json]
//
// Reads (read-only) the OSV copy of the dev database through `docker exec ceviora-postgres psql`, and asks
// api.npmjs.org for download counts. It decides nothing: every row still has to be confirmed from primary sources.
// Exit codes: 0 done, 2 wrong usage or a source that could not be read, 3 done but some counts are missing.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const DAY_MS = 86_400_000;
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const fail = message => {
  console.error(`candidates: ${message}`);
  process.exit(2);
};
const since = option('--since');
const min = Number(option('--min-downloads', '10000'));
const out = option('--out');
if (!/^\d{4}-\d{2}-\d{2}$/.test(since ?? '') || !Number.isInteger(min))
  fail(
    'usage: pnpm incidents:candidates --since YYYY-MM-DD [--min-downloads N] [--out file.json]'
  );

// `modified` too: OSV adds the versions of a new compromise to an old record (asyncapi, July 2026, under ids of 2025).
// No filter on "introduced: 0": records that were once wrongly wide would be lost (opensearch, mistralai, May 2026).
const SQL = `select json_build_object('id', a.id, 'published', a.published, 'modified', a.modified, 'name', v.name,
  'versions', json_agg(v.version order by v.version))
  from osv_advisories a join osv_affected_versions v on v."advisoryId" = a.id
  where a."isMalicious" and a.withdrawn is null and v.ecosystem = 'npm'
    and (a.published >= '${since}' or a.modified >= '${since}')
  group by a.id, a.published, a.modified, v.name`;
let rows;
try {
  rows = execFileSync(
    'docker',
    [
      'exec',
      '-e',
      'PGOPTIONS=-c default_transaction_read_only=on',
      'ceviora-postgres',
      'psql',
      '-U',
      'ceviora',
      '-d',
      'ceviora_dev',
      '-Atc',
      SQL,
    ],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
  )
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
} catch (error) {
  fail(`the OSV copy could not be read (${error.message.split('\n')[0]})`);
}

const covered = new Set();
for (const file of readdirSync('cli/incidents'))
  for (const spec of JSON.parse(readFileSync(`cli/incidents/${file}`, 'utf8'))
    .match.npm ?? [])
    covered.add(spec);
const open = new Map();
for (const row of rows) {
  const versions = row.versions.filter(v => !covered.has(`${row.name}@${v}`));
  if (versions.length === 0) continue;
  const known = open.get(row.name); // a package can have several advisories
  open.set(
    row.name,
    known
      ? {
          ...known,
          id: `${known.id},${row.id}`,
          versions: [...new Set([...known.versions, ...versions])],
        }
      : { ...row, versions }
  );
}
const names = [...open.keys()];
console.error(
  `${rows.length} records since ${since}, ${names.length} packages with a version no definition has`
);

// The year before today. A list of unscoped names is one request; a scoped name needs its own.
const day = ms => new Date(ms).toISOString().slice(0, 10);
const range = `${day(Date.now() - 364 * DAY_MS)}:${day(Date.now() - DAY_MS)}`;
const unscoped = names.filter(n => !n.startsWith('@'));
const batches = names.filter(n => n.startsWith('@')).map(n => [n]);
for (let i = 0; i < unscoped.length; i += 100)
  batches.unshift(unscoped.slice(i, i + 100));
const downloads = new Map();
const missing = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
console.error(
  `${batches.length} requests to api.npmjs.org, about ${Math.ceil(batches.length / 55)} min`
);
for (const batch of batches) {
  let done = false;
  for (let attempt = 0; attempt < 4 && !done; attempt++) {
    try {
      const response = await fetch(
        `https://api.npmjs.org/downloads/point/${range}/${batch.join(',')}`,
        {
          headers: { 'user-agent': 'incident-candidates' },
          signal: AbortSignal.timeout(20_000),
        }
      );
      if (response.status === 429) {
        await sleep(20_000);
        continue;
      }
      done = response.ok || response.status === 404;
      if (!response.ok) continue;
      const body = await response.json();
      if (batch.length === 1) downloads.set(batch[0], body.downloads);
      else
        for (const name of batch)
          if (body[name]) downloads.set(name, body[name].downloads);
    } catch {
      await sleep(2000);
    }
  }
  if (!done) missing.push(...batch);
  await sleep(1000);
}

const result = names
  .map(name => ({ downloads: downloads.get(name) ?? 0, ...open.get(name) }))
  .filter(row => row.downloads >= min)
  .sort((a, b) => b.downloads - a.downloads);
for (const r of result)
  console.log(
    `${String(r.downloads).padStart(12)}  ${String(r.published).slice(0, 10)}  ${r.name}@${r.versions.slice(0, 5).join(',')}${r.versions.length > 5 ? ',...' : ''}  ${r.id}`
  );
console.error(
  `${result.length} packages with at least ${min} downloads in a year; ${missing.length} counts missing`
);
if (missing.length > 0) console.error(`missing: ${missing.join(' ')}`);
if (out)
  writeFileSync(
    out,
    JSON.stringify({ since, min, result, missing }, null, 2) + '\n'
  );
process.exitCode = missing.length > 0 ? 3 : 0;
