// `ceviora-replay`: the incident card (ADR-0025).
//
//   ceviora-replay collect --incident <id|file> [--repo owner/name] [--until <time>] [--resume <collection.json>]
//                          [--out collection.json]
//   ceviora-replay card --collection <collection.json> --incident <id|file> [--inventory <secrets.json>]
//                       [--out <base>] [--stdout] [--show-names]
//   ceviora-replay demo [--inputs]
//
// `collect` reads GitHub (GITHUB_TOKEN, GITHUB_API_URL) and writes a file; `card` reads only files; `demo` uses
// made-up data and needs neither. Exit codes:
// 0 the card is complete and nothing needs a look by hand, 2 it is incomplete (collection stopped, window not covered,
// partial definition) or the usage is wrong, 3 it is complete but some runs need a look by hand.

import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLLECTION_SCHEMA, checkResume, collect } from './replay-collect.mjs';
import {
  buildCard,
  inventoryProblem,
  redactNames,
  renderText,
  shouldHideNames,
} from './replay-card.mjs';
import { DEMO_INCIDENT, demoCard, demoInputs } from './replay-demo.mjs';
import { IncidentError, parseIncident } from './replay-incident.mjs';
import { safeLines } from './replay-shared.mjs';
import { logLine } from './unsafe-chars.mjs';

export const EXIT_OK = 0;
export const EXIT_INCOMPLETE = 2;
export const EXIT_REVIEW = 3;

export const USAGE = `Usage:
  ceviora-replay collect --incident <id|file> [--repo owner/name] [--until <time>] [--resume <collection.json>]
                         [--out collection.json]
  ceviora-replay card --collection <collection.json> --incident <id|file> [--inventory <secrets.json>]
                      [--out <base>] [--stdout] [--show-names]
  ceviora-replay demo [--inputs]

--incident  the id of a definition shipped with the package (see incidents/) or a JSON file
collect  reads run history, jobs and the workflow / lockfile of each run's commit from GitHub, with GITHUB_TOKEN
         (read access to Actions, Contents and Metadata). GITHUB_API_URL is the only place the token goes; redirects
         are not followed. No logs, no secret values and no actor logins are read. Default repository:
         GITHUB_REPOSITORY. Runs are listed from 30 days before the incident to its end, or to --until (an ISO 8601 UTC
         time) to also see runs after the period that pull in an affected version. It also reads the lockfiles of
         directories a workflow uses and the action.yml of composite actions (local ones, and other repositories'
         actions) to judge what they pull in. --resume <collection.json> continues a collection that stopped, reusing
         what it read (the same incident, repository and period are required; the file is never overwritten unless
         --out names it).
card     builds the incident card from the files. Writes <base>.json and <base>.txt (default base: ceviora-card),
         or prints the text with --stdout. In a public repository, or when CI is true, secret names are replaced by
         counts unless --show-names is given. The collection and inventory files themselves are not redacted.
demo     prints the card of a made-up repository, for the compromise of the npm package tensorlake
         0.5.144 (October 2026). No token, no network, no file is written.
         --inputs prints the same data without the answer, to try it by hand first.
--inventory <file>  JSON {"repository": [...], "environments": {"<name>": [...]}, "organization": [...],
         "dependabot": [...]} where each list is the output of the GitHub "list secrets" API (only name and
         updated_at are read). Enables the upper bound for variants that read runner memory and the rotation checks.

Exit codes: 0 complete, 2 incomplete or wrong usage (do not rely on the card), 3 complete but something needs a check
by hand: a run, or a secret whose update --inventory cannot tell. Nothing is revoked automatically.
`;

const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const INCIDENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const BUNDLED_INCIDENTS = fileURLToPath(
  new URL('../incidents/', import.meta.url)
); // cli/incidents, from lib/ and from dist/

/** An id names a definition shipped with the package; anything else is a path. */
export const resolveIncidentPath = value =>
  INCIDENT_ID.test(value) ? join(BUNDLED_INCIDENTS, `${value}.json`) : value;

function readText(path) {
  const buffer = readFileSync(path);
  if (buffer.length > MAX_INPUT_BYTES) throw new Error(`${path} is too large`);
  return buffer.toString('utf8');
}

/** Writes a file only the owner can read (it holds secret names), never through a symbolic link. */
export function safeWrite(path, data) {
  try {
    if (lstatSync(path).isSymbolicLink())
      throw Object.assign(new Error('symbolic link'), { code: 'ELOOP' });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0),
    0o600
  );
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

export function parseArgs(argv) {
  const options = {
    command: argv[0] ?? null,
    incident: null,
    repo: null,
    out: null,
    collection: null,
    inventory: null,
    until: null,
    resume: null,
    stdout: false,
    showNames: false,
    inputs: false,
    help: false,
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--incident') options.incident = value();
    else if (arg === '--repo') options.repo = value();
    else if (arg === '--out') options.out = value();
    else if (arg === '--collection') options.collection = value();
    else if (arg === '--inventory') options.inventory = value();
    else if (arg === '--until') options.until = value();
    else if (arg === '--resume') options.resume = value();
    else if (arg === '--stdout') options.stdout = true;
    else if (arg === '--show-names') options.showNames = true;
    else if (arg === '--inputs') options.inputs = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (options.command === '--help' || options.command === '-h')
    options.help = true;
  if (options.help) return options;
  if (options.command === 'demo') {
    if (argv.slice(1).some(arg => arg !== '--inputs'))
      throw new Error('demo takes no option other than --inputs');
    return options;
  }
  if (options.command !== 'collect' && options.command !== 'card')
    throw new Error(
      'the command must be collect or card, or demo for an example'
    );
  if (options.inputs) throw new Error('--inputs is an option of demo');
  if (!options.incident) throw new Error('--incident is required');
  if (options.command === 'card' && !options.collection)
    throw new Error('--collection is required');
  if (
    options.until !== null &&
    (!ISO_UTC.test(options.until) || Number.isNaN(Date.parse(options.until)))
  )
    throw new Error(
      '--until must be an ISO 8601 UTC time like 2025-03-16T00:00:00Z'
    );
  return options;
}

function summaryOf({ status, metrics: { runs, scope } }) {
  const unknown = scope.updateUnknown
    ? `, ${scope.updateUnknown} secret update(s) unknown`
    : '';
  return `card ${status}: ${runs.affected} affected, ${runs.needsReview} to check by hand${unknown}`;
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  deps = {}
) {
  const out = deps.stdout ?? (s => process.stdout.write(safeLines(s)));
  const err = deps.stderr ?? (s => process.stderr.write(safeLines(s)));
  const nowMs = deps.nowMs ?? Date.now;
  const write = deps.writeFile ?? safeWrite;
  let options;
  let incident;
  try {
    options = parseArgs(argv);
    if (options.help) {
      out(USAGE);
      return EXIT_OK;
    }
    incident = parseIncident(
      readText(resolveIncidentPath(options.incident ?? DEMO_INCIDENT))
    );
  } catch (error) {
    err(
      `ceviora-replay: ${logLine(error instanceof IncidentError ? `invalid definition: ${error.message}` : error.message)}\n`
    );
    return EXIT_INCOMPLETE;
  }

  if (options.command === 'demo') {
    out(options.inputs ? demoInputs(incident) : demoCard(incident));
    return EXIT_OK;
  }

  if (options.command === 'collect') {
    const repo = options.repo ?? env.GITHUB_REPOSITORY ?? '';
    let resume;
    if (
      options.resume &&
      options.out === null &&
      resolve(options.resume) === resolve('collection.json')
    ) {
      // The default output would replace the file being resumed: it has to be asked for with --out
      err(
        'ceviora-replay: --resume: the output would overwrite the file being resumed; name another file with --out (or the same one, on purpose)\n'
      );
      return EXIT_INCOMPLETE;
    }
    if (options.resume) {
      // Refused before anything is fetched or written: the file may be the one --out names
      try {
        resume = JSON.parse(readText(options.resume));
        checkResume(resume, {
          repo,
          incidentId: incident.id,
          period: incident.period,
        });
      } catch (error) {
        err(
          `ceviora-replay: ${logLine(error instanceof SyntaxError ? '--resume: not valid JSON' : error.message)}\n`
        );
        return EXIT_INCOMPLETE;
      }
    }
    const collection = await collect({
      env,
      repo,
      resume,
      token: env.GITHUB_TOKEN,
      period: incident.period,
      until: options.until ?? undefined,
      incidentId: incident.id,
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
      nowMs,
    });
    try {
      write(
        options.out ?? 'collection.json',
        `${JSON.stringify(collection, null, 1)}\n`
      );
    } catch (error) {
      err(
        `ceviora-replay: could not write the collection (${error.code ?? 'error'})\n`
      );
      return EXIT_INCOMPLETE;
    }
    out(
      `collected ${collection.runs.length} run(s) with ${collection.apiCalls} API call(s) in ${collection.durationMs} ms${collection.complete ? '' : ' (INCOMPLETE)'}\n`
    );
    for (const e of collection.errors) err(`ceviora-replay: ${logLine(e)}\n`);
    return collection.complete ? EXIT_OK : EXIT_INCOMPLETE;
  }

  let collection;
  let inventory = null;
  try {
    collection = JSON.parse(readText(options.collection));
    if (collection?.schema !== COLLECTION_SCHEMA)
      throw new Error('not a ceviora-replay collection');
    if (options.inventory) {
      inventory = JSON.parse(readText(options.inventory));
      const problem = inventoryProblem(inventory);
      if (problem) throw new Error(`--inventory: ${problem}`);
    }
  } catch (error) {
    err(
      `ceviora-replay: ${logLine(error instanceof SyntaxError ? 'a file is not valid JSON' : error.message)}\n`
    );
    return EXIT_INCOMPLETE;
  }
  const started = nowMs();
  let card = buildCard({ collection, incident, now: started, inventory });
  card.metrics.durationMs.card = nowMs() - started;
  if (
    shouldHideNames({
      visibility: card.visibility,
      env,
      showNames: options.showNames,
    })
  )
    card = redactNames(card);
  const text = renderText(card);
  const summary = summaryOf(card);
  try {
    if (options.stdout) out(text);
    else {
      const base = options.out ?? 'ceviora-card';
      write(`${base}.json`, `${JSON.stringify(card, null, 1)}\n`);
      write(`${base}.txt`, text);
      out(
        `${summary}; wrote ${base}.json and ${base}.txt${card.namesHidden ? ' (secret names hidden)' : ''}\n`
      );
    }
  } catch (error) {
    err(
      `ceviora-replay: could not write the card (${error.code ?? 'error'})\n`
    );
    return EXIT_INCOMPLETE;
  }
  if (card.status === 'incomplete') return EXIT_INCOMPLETE;
  return card.status === 'needs-review' ? EXIT_REVIEW : EXIT_OK;
}
