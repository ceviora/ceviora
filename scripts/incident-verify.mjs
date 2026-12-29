// Compares every shipped npm definition with the OSV copy of the dev database (read-only).
//
//   pnpm incidents:verify [--registry]
//
// Prints the versions of a definition OSV does not list as malicious (a typo, a withdrawn advisory, or a version only
// the owner named), the variants that are false although the text of an OSV record speaks of them, and the definitions
// older than the 400 days GitHub can keep the runs of a private repository. What it prints is a hint: read the source.
// With --registry it also asks registry.npmjs.org: the versions the steps recommend that no package of the definition (or
// named in the step) has, and the affected versions that can still be installed although no step speaks of --until.
// Exit codes: 0 nothing to look at, 3 something to look at, 2 the OSV copy or the registry could not be read.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { parseIncident } from '../cli/lib/replay-incident.mjs';

const DAY_MS = 86_400_000;
const KEPT_DAYS = 400;
const records = new Map(); // name@version -> [{ id, details }]
try {
  const rows = execFileSync(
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
      `select json_build_object('id', a.id, 'details', a.raw->>'details',
         'specs', json_agg(v.name || '@' || v.version))
       from osv_advisories a join osv_affected_versions v on v."advisoryId" = a.id
       where a."isMalicious" and a.withdrawn is null and v.ecosystem = 'npm' group by a.id`,
    ],
    { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 }
  );
  for (const line of rows.split('\n').filter(Boolean)) {
    const { id, details, specs } = JSON.parse(line);
    for (const spec of specs) {
      if (!records.has(spec)) records.set(spec, []);
      records.get(spec).push({ id, details: details ?? '' });
    }
  }
} catch (error) {
  console.error(
    `verify: the OSV copy could not be read (${error.message.split('\n')[0]})`
  );
  process.exit(2);
}
if (records.size === 0) {
  console.error('verify: the OSV copy is empty');
  process.exit(2);
}

const SPEAKS_OF = {
  readsRunnerMemory: /Runner\.Worker|\/proc\/\S*mem|(runner|process) memory/i,
  wiper:
    /gh-token-monitor|\bwip(e|er|es|ing)\b|rm -rf|destroys? (the|all)|(delet|destroy)\w* the user's home/i,
  selfPropagating: /\bworm|self-?(propagat|replicat)/i,
};

let look = 0;
let count = 0;
for (const file of readdirSync('cli/incidents').sort()) {
  const d = parseIncident(readFileSync(`cli/incidents/${file}`, 'utf8'));
  if (d.drill) continue;
  count++;
  const unknown = (d.match.npm ?? []).filter(spec => !records.has(spec));
  if (unknown.length > 0) {
    look++;
    console.log(`${file}: not malicious in OSV: ${unknown.join(' ')}`);
  }
  const texts = new Map(
    (d.match.npm ?? [])
      .flatMap(spec => records.get(spec) ?? [])
      .map(r => [r.id, r.details])
  );
  for (const [variant, words] of Object.entries(SPEAKS_OF)) {
    const ids = [...texts].filter(([, t]) => words.test(t)).map(([id]) => id);
    if (d.variants[variant] || ids.length === 0) continue;
    look++;
    console.log(
      `${file}: ${variant} is false, but ${ids.length} OSV record(s) speak of it: ${ids.slice(0, 3).join(' ')}`
    );
  }
  if (Date.now() - Date.parse(d.period.end) > KEPT_DAYS * DAY_MS) {
    look++;
    console.log(
      `${file}: ended more than ${KEPT_DAYS} days ago, GitHub no longer has its runs`
    );
  }
}
if (process.argv.includes('--registry')) {
  const cache = new Map();
  const versionsOf = async name => {
    if (!cache.has(name)) {
      const response = await fetch(
        `https://registry.npmjs.org/${name.replace('/', '%2f')}`,
        {
          headers: {
            accept: 'application/vnd.npm.install-v1+json',
            'user-agent': 'incident-verify',
          },
          signal: AbortSignal.timeout(30_000),
        }
      );
      if (!response.ok && response.status !== 404)
        throw new Error(`${name}: ${response.status}`);
      cache.set(
        name,
        new Set(
          response.ok ? Object.keys((await response.json()).versions ?? {}) : []
        )
      );
    }
    return cache.get(name);
  };
  const split = spec => {
    const at = spec.lastIndexOf('@');
    return [spec.slice(0, at), spec.slice(at + 1)];
  };
  try {
    for (const file of readdirSync('cli/incidents').sort()) {
      const d = parseIncident(readFileSync(`cli/incidents/${file}`, 'utf8'));
      if (!d.match.npm) continue;
      const affected = new Set(d.match.npm);
      const names = [...new Set(d.match.npm.map(spec => split(spec)[0]))];
      for (let i = 0; i < names.length; i += 12)
        await Promise.all(names.slice(i, i + 12).map(versionsOf));
      const live = [];
      for (const spec of affected) {
        const [name, version] = split(spec);
        if ((await versionsOf(name)).has(version)) live.push(spec);
      }
      if (live.length > 0 && !d.steps.some(s => s.text.includes('--until'))) {
        look++;
        console.log(`${file}: can still be installed: ${live.join(' ')}`);
      }
      const listed = new Set(d.match.npm.map(spec => split(spec)[1]));
      for (const { text } of d.steps) {
        const inText = text.match(/@[\w.-]+\/[\w.-]*\w/g) ?? [];
        for (const [version] of text.matchAll(
          /(?<![\w.])\d+\.\d+\.\d+(?:-\w[\w.]*\w)?(?![\w.]*\d)/g
        )) {
          if (listed.has(version)) continue; // the step names an affected version
          const found = await Promise.all(
            [...names, ...inText].map(async n =>
              (await versionsOf(n)).has(version)
            )
          );
          if (found.includes(true)) continue;
          look++;
          console.log(`${file}: a step names ${version}, which no package has`);
        }
      }
    }
  } catch (error) {
    console.error(`verify: the registry could not be read (${error.message})`);
    process.exit(2);
  }
}
console.log(`${count} definitions, ${look} to look at`);
process.exitCode = look > 0 ? 3 : 0;
