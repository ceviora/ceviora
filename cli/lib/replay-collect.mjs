// `ceviora-replay collect`: reads the metadata of the runs that happened during an incident window from the GitHub REST
// API, with the user's own token, and writes it to a file. The Ceviora server is never involved (ADR-0025).
//
// What is read (ALLOWED_PATHS, fixed by tests):
//   - the repository, the run list (by day), the jobs of each run (every attempt);
//   - files of the repository at the run's commit: the workflow and its local reusable workflows, the lockfiles
//     (package-lock.json / pnpm-lock.yaml / yarn.lock) of the root and of each directory a workflow runs a node tool in,
//     the action.yml / action.yaml of local actions, and a pull request's base commit's lockfiles;
//   - another repository's action.yml / action.yaml (and that repository's metadata, to see that it is public or has the
//     same owner), for the composite actions a workflow uses.
// What is never read: logs (`/logs` endpoints), secret values, an actor's login (only "was it dependabot" and "is the
// head repository a fork" are computed and kept as booleans). The token goes only to GITHUB_API_URL, and a redirect is
// never followed.
//
// Fail closed: a collection that stopped half-way is written with `complete: false` and the card built from it is
// "incomplete" (exit code 2).

import { apiBaseFrom } from './github-issues.mjs';
import { GithubApiError, githubRequest } from './github-http.mjs';
import { analyzeWorkflow, MAX_WORKFLOW_BYTES } from './replay-workflow.mjs';
import {
  DAY_MS,
  LOCKFILES,
  LOOKBACK_DAYS,
  MAX_PERIOD_DAYS,
  MAX_REUSABLE_DEPTH,
  SHA40,
  WORKFLOW_PATH,
  WORKFLOW_PATH_BODY,
  isPublicForkPullRequest,
  overlaps,
} from './replay-shared.mjs';
import {
  MAX_ACTION_DEPTH,
  MAX_EXTERNAL_ACTIONS,
  SAFE_DIR_BODY,
  externalActionFiles,
  firstFile,
  isRepoName,
  localActionFiles,
} from './replay-paths.mjs';

export const COLLECTION_SCHEMA = 'ceviora-replay-collection/1';

const LOCK_NAMES = 'package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock';
/** An action's description file, in the root or in a directory: the one file read from other repositories. */
export const ACTION_FILE = new RegExp(
  `^/contents/(?:${SAFE_DIR_BODY}/)?action\\.ya?ml$`
);
// Relative to /repos/{owner}/{name}. Fixed by tests: adding an endpoint is a deliberate change.
export const ALLOWED_PATHS = [
  /^$/, // GET the repository (visibility, created_at; and another repository's, to see that it is public)
  /^\/actions\/runs$/, // GET the run list
  /^\/actions\/runs\/\d+\/jobs$/, // GET the jobs of one run
  new RegExp(`^/contents/${WORKFLOW_PATH_BODY}$`), // GET a workflow file
  new RegExp(`^/contents/(?:${SAFE_DIR_BODY}/)?(?:${LOCK_NAMES})$`), // GET a lockfile, in the root or in a directory
  ACTION_FILE, // GET an action's file (also in another repository)
];

/** `external`: a request for another repository, which may be asked its metadata and for an action file, nothing else. */
export const isAllowedPath = (path, { external = false } = {}) =>
  (external
    ? path === '' || ACTION_FILE.test(path)
    : ALLOWED_PATHS.some(re => re.test(path))) && !/\/logs(\/|$)/.test(path);

const TIMEOUT_MS = 30_000;
const PER_PAGE = 100;
const SEARCH_CAP = 1000; // a filtered run list (created=...) returns at most 1,000 results, however many pages exist
const MAX_WAIT_MS = 10 * 60_000;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const RETRIES = 3;
/**
 * Rounds of "run the analysis, fetch what it asked for": each round reveals one more level (a reusable workflow, a
 * composite action), so the deepest chain needs MAX_REUSABLE_DEPTH + MAX_ACTION_DEPTH rounds, plus one for the
 * workflow itself and one for the lockfiles its last level names, plus one to see that nothing new is asked for.
 */
export const MAX_ROUNDS = MAX_REUSABLE_DEPTH + MAX_ACTION_DEPTH + 3;
/** Lockfile requests for directories in one collection; past it the directories are not read (coverage.lockfileDirs). */
export const MAX_DIR_LOCKFILE_FETCHES = 300;

export class CollectError extends Error {}

const sleepReal = ms => new Promise(resolve => setTimeout(resolve, ms));
const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** The only place that talks to GitHub. */
export function createReplayClient({
  env,
  repo,
  token,
  fetchImpl = globalThis.fetch,
  sleep = sleepReal,
  nowMs = Date.now,
}) {
  if (!isRepoName(repo))
    throw new CollectError('the repository must look like owner/name');
  if (!token) throw new CollectError('GITHUB_TOKEN is required');
  const base = apiBaseFrom(env);
  let calls = 0;
  const retry = { sleep, nowMs, retries: RETRIES, maxWaitMs: MAX_WAIT_MS };

  const request = async (
    path,
    {
      query = '',
      raw = false,
      allow404 = false,
      repo: target = repo,
      maxBytes = MAX_FILE_BYTES,
    } = {}
  ) => {
    const external = target !== repo;
    if (!isAllowedPath(path, { external }) || (external && !isRepoName(target)))
      throw new CollectError(
        `refusing to call ${path.split('?')[0]}: not an allowed endpoint`
      );
    return githubRequest({
      fetchImpl,
      url: `${base}/repos/${target}${path.split('/').map(encodeURIComponent).join('/')}${query ? `?${query}` : ''}`,
      token,
      userAgent: 'ceviora-replay',
      accept: raw
        ? 'application/vnd.github.raw+json'
        : 'application/vnd.github+json',
      where: `GET ${external ? '<other repository>' : ''}${path.replace(/\d+/g, ':id')}`,
      raw,
      allow404,
      timeoutMs: TIMEOUT_MS,
      maxBytes: raw ? maxBytes : undefined,
      retry,
      onCall: () => {
        calls += 1;
      },
    });
  };
  return { request, calls: () => calls };
}

function toRun(item, repo) {
  const ok =
    item &&
    Number.isSafeInteger(item.id) &&
    typeof item.head_sha === 'string' &&
    SHA40.test(item.head_sha) &&
    typeof item.event === 'string' &&
    typeof item.path === 'string' &&
    typeof item.created_at === 'string' &&
    !Number.isNaN(Date.parse(item.created_at));
  if (!ok)
    throw new CollectError('a run in the list did not have the expected shape');
  const head = item.head_repository?.full_name?.toLowerCase();
  const time = value =>
    typeof value === 'string' && !Number.isNaN(Date.parse(value))
      ? new Date(value).toISOString()
      : null;
  const base =
    item.pull_requests?.find(pr => SHA40.test(pr?.base?.sha ?? ''))?.base.sha ??
    null;
  return {
    id: item.id,
    attempt: Number.isSafeInteger(item.run_attempt) ? item.run_attempt : 1,
    workflowPath: item.path.replace(/@.*$/, ''),
    event: item.event,
    headSha: item.head_sha,
    baseSha: base,
    createdAt: new Date(item.created_at).toISOString(),
    startedAt: time(item.run_started_at),
    updatedAt: time(item.updated_at),
    // Only booleans are kept: no actor's login is ever stored
    dependabot:
      item.actor?.login === 'dependabot[bot]' ||
      item.triggering_actor?.login === 'dependabot[bot]',
    fork: item.event.startsWith('pull_request') && head !== repo.toLowerCase(),
  };
}

function checkPeriod(period, until, nowMs) {
  const start = Date.parse(period.start);
  const end = Math.min(Date.parse(until ?? period.end), nowMs);
  if (!(end > start))
    throw new CollectError('--until must be after the start of the incident');
  if ((end - start) / DAY_MS > MAX_PERIOD_DAYS)
    throw new CollectError(`the period is longer than ${MAX_PERIOD_DAYS} days`);
  return { start, end };
}

/**
 * A collection that can be continued: the same schema, incident, repository and period, and well-formed file tables.
 * Anything else is refused, never merged: a collection of another repository must not leak into this one. Only the
 * files are reused (the jobs are cheap to fetch again, and a half-recorded list is worse than none).
 */
export function checkResume(resume, { repo, incidentId, period }) {
  const same = (a, b) => Date.parse(a) === Date.parse(b);
  const table = value =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  if (resume?.schema !== COLLECTION_SCHEMA)
    throw new CollectError('--resume: not a ceviora-replay collection');
  if (resume.incidentId !== incidentId)
    throw new CollectError('--resume: the collection is for another incident');
  if (
    typeof resume.repository !== 'string' ||
    resume.repository.toLowerCase() !== repo.toLowerCase()
  ) {
    throw new CollectError(
      '--resume: the collection is for another repository'
    );
  }
  if (
    !same(resume.period?.start, period.start) ||
    !same(resume.period?.end, period.end)
  ) {
    throw new CollectError('--resume: the collection is for another period');
  }
  if (!table(resume.contents) || !table(resume.files)) {
    throw new CollectError(
      '--resume: the collection tables are not in the expected shape'
    );
  }
  const texts = Object.values(resume.contents).every(
    v => typeof v === 'string'
  );
  // own properties only: a value like "toString" or "__proto__" is not the id of a content
  const refs = Object.values(resume.files).every(
    v =>
      v === null || (typeof v === 'string' && Object.hasOwn(resume.contents, v))
  );
  if (!texts || !refs)
    throw new CollectError(
      '--resume: the collection tables are not in the expected shape'
    );
}

/** The files read so far, in the collection's format (an id per distinct text; a key per (commit, path)). */
export function createFileStore({ client, result, repo }) {
  const contentIds = new Map(); // the same text is kept once, whatever commit it came from
  let nextId = 1;
  for (const [id, text] of Object.entries(result.contents)) {
    contentIds.set(text, id);
    nextId = Math.max(nextId, Number(/^c(\d+)$/.exec(id)?.[1] ?? 0) + 1);
  }
  const readable = new Map(); // another repository -> may it be read?
  const state = { externalReads: 0, dirFetches: 0 };

  /** The text of a file by its key: undefined = never fetched, null = absent or not readable, string = content. */
  const getKey = key => {
    if (!Object.hasOwn(result.files, key)) return undefined;
    const id = result.files[key];
    if (id === null) return null;
    return Object.hasOwn(result.contents, id) ? result.contents[id] : undefined;
  };

  // Another repository's file is read when its owner is the one under investigation (a private action of the same
  // owner is the only private one Actions can run) or the repository is public
  const mayRead = async target => {
    if (target.split('/')[0].toLowerCase() === repo.split('/')[0].toLowerCase())
      return true;
    if (!readable.has(target)) {
      let info = null;
      try {
        info = await client.request('', { repo: target });
      } catch (error) {
        if (!isUnreadable(error)) throw error;
      }
      readable.set(
        target,
        info?.visibility === 'public' || info?.private === false
      );
    }
    return readable.get(target);
  };

  /** Fetches one file: spec = { key, path, ref, repo? }. One request per key. */
  const fetchFile = async spec => {
    if (Object.hasOwn(result.files, spec.key)) return;
    const external = spec.repo !== undefined;
    if (external) state.externalReads += 1;
    let content = null;
    if (!external || (await mayRead(spec.repo))) {
      try {
        content = await client.request(`/contents/${spec.path}`, {
          query: `ref=${encodeURIComponent(spec.ref)}`,
          raw: true,
          allow404: true,
          repo: spec.repo,
          maxBytes: /action\.ya?ml$/.test(spec.path)
            ? MAX_WORKFLOW_BYTES
            : MAX_FILE_BYTES,
        });
      } catch (error) {
        // Another repository's refusal or oversized file is "cannot be read"; ours, a rate limit and a failure stop
        if (!external || !isUnreadable(error)) throw error;
      }
    }
    if (content === null) {
      result.files[spec.key] = null;
      return;
    }
    if (!contentIds.has(content)) {
      contentIds.set(content, `c${nextId++}`);
      result.contents[contentIds.get(content)] = content;
    }
    result.files[spec.key] = contentIds.get(content);
  };

  return { getKey, fetchFile, state };
}

/** A 4xx that is not a rate limit (403, 451, ...), or an answer over the size limit: the file cannot be had. */
const isUnreadable = error =>
  error instanceof GithubApiError &&
  (error.tooLarge === true ||
    (error.status >= 400 && error.status < 500 && error.status !== 429));

/** The jobs of a run, every attempt, with their times. Returned only when every page was read. */
export async function fetchRunJobs(client, run) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const body = await client.request(`/actions/runs/${run.id}/jobs`, {
      query: `filter=all&per_page=${PER_PAGE}&page=${page}`,
    });
    if (!Array.isArray(body?.jobs))
      throw new CollectError('the job list was not in the expected shape');
    const time = value => (typeof value === 'string' ? value : null);
    for (const job of body.jobs) {
      jobs.push({
        id: job.id,
        name: String(job.name ?? ''),
        conclusion: typeof job.conclusion === 'string' ? job.conclusion : null,
        attempt: Number.isSafeInteger(job.run_attempt) ? job.run_attempt : 1,
        startedAt: time(job.started_at),
        completedAt: time(job.completed_at),
      });
    }
    if (body.jobs.length < PER_PAGE) return jobs;
  }
}

/**
 * Reads the files the card will ask for about a run. What the card asks for is what the analysis of the run's workflow
 * asks for: run it with an `io` that records the files it does not have yet, fetch them, and run it again, until it
 * asks for nothing new (at most MAX_ROUNDS times). Returns false when the rounds ran out with something still asked.
 */
export async function resolveRunFiles(run, store, result) {
  const { getKey, fetchFile, state } = store;
  const shas =
    run.event === 'pull_request' && run.baseSha
      ? [run.headSha, run.baseSha]
      : [run.headSha];
  const own = (sha, path) => ({ key: `${sha}:${path}`, path, ref: sha });
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const wanted = new Map();
    const want = spec => {
      if (!Object.hasOwn(result.files, spec.key)) wanted.set(spec.key, spec);
    };
    const wantExternal = spec => {
      if (state.externalReads + wanted.size < MAX_EXTERNAL_ACTIONS) want(spec);
    };
    const dirs = new Set(['']);
    if (WORKFLOW_PATH.test(run.workflowPath)) {
      const main = own(run.headSha, run.workflowPath);
      want(main);
      const workflow = getKey(main.key);
      if (typeof workflow === 'string') {
        const io = {
          workflow: path => firstFile([own(run.headSha, path)], getKey, want),
          localAction: dir =>
            firstFile(localActionFiles(run.headSha, dir), getKey, want),
          externalAction: use =>
            firstFile(externalActionFiles(use), getKey, wantExternal),
        };
        for (const entry of analyzeWorkflow(workflow, io) ?? [])
          entry.nodeDirs.forEach(d => dirs.add(d));
      }
    }
    const dirSpecs = [];
    for (const sha of shas) {
      for (const dir of dirs) {
        for (const lock of LOCKFILES) {
          const spec = own(sha, dir ? `${dir}/${lock}` : lock);
          if (dir === '') want(spec);
          else if (!Object.hasOwn(result.files, spec.key)) dirSpecs.push(spec);
        }
      }
    }
    if (dirSpecs.length > 0 && result.coverage.lockfileDirs) {
      if (state.dirFetches + dirSpecs.length <= MAX_DIR_LOCKFILE_FETCHES) {
        state.dirFetches += dirSpecs.length;
        dirSpecs.forEach(want);
      } else result.coverage.lockfileDirs = false; // too many directories: none is relied on
    }
    if (wanted.size === 0) return true;
    for (const spec of wanted.values()) await fetchFile(spec);
  }
  return false;
}

/**
 * Collects everything the card needs. Never throws for an API failure: it returns `complete: false` with the reason.
 * `now` is injected. The token is never part of the result. Runs are listed from LOOKBACK_DAYS before the period
 * starts to `until` (default: the period's end); only runs that overlap [period.start, until] are read further.
 */
export async function collect({
  env,
  repo,
  token,
  period,
  until,
  incidentId,
  resume,
  fetchImpl,
  sleep,
  nowMs = Date.now,
}) {
  const started = nowMs();
  const result = {
    schema: COLLECTION_SCHEMA,
    repository: repo,
    visibility: null,
    repoCreatedAt: null,
    incidentId,
    period,
    window: { start: period.start, end: period.end },
    collectedAt: new Date(started).toISOString(),
    durationMs: 0,
    complete: true,
    errors: [],
    apiCalls: 0,
    retention: { olderRunFound: false },
    coverage: { actions: true, lockfileDirs: true }, // the files the analysis asks for (see replay-workflow.mjs) were read
    unfinished: [], // runs whose files were still being discovered when the rounds ran out
    runs: [],
    jobs: {},
    contents: {},
    files: {},
  };
  let client;
  try {
    if (resume) {
      checkResume(resume, { repo, incidentId, period });
      // What the stopped collection already read is kept: nothing in it is fetched again
      result.contents = { ...resume.contents };
      result.files = { ...resume.files };
      result.resumed = { collectedAt: resume.collectedAt ?? null };
    }
    const span = checkPeriod(period, until, started);
    const listFrom = span.start - LOOKBACK_DAYS * DAY_MS;
    result.window = { start: iso(listFrom), end: iso(span.end) };
    client = createReplayClient({ env, repo, token, fetchImpl, sleep, nowMs });
    const info = await client.request('');
    result.visibility =
      typeof info?.visibility === 'string'
        ? info.visibility
        : info?.private === false
          ? 'public'
          : null;
    result.repoCreatedAt =
      typeof info?.created_at === 'string' &&
      !Number.isNaN(Date.parse(info.created_at))
        ? new Date(info.created_at).toISOString()
        : null;

    // Does the run history reach back past the start of the incident? (Run records are kept for a limited time.)
    const older = await client.request('/actions/runs', {
      query: `created=%3C${iso(span.start)}&per_page=1`,
    });
    result.retention.olderRunFound = Number(older?.total_count) > 0;

    const seen = new Set();
    const listInterval = async (from, to) => {
      const query = page =>
        `created=${iso(from)}..${iso(to)}&per_page=${PER_PAGE}&page=${page}`;
      const first = await client.request('/actions/runs', { query: query(1) });
      const total = Number(first?.total_count);
      if (!Number.isSafeInteger(total) || !Array.isArray(first?.workflow_runs))
        throw new CollectError('the run list was not in the expected shape');
      if (total > SEARCH_CAP) {
        // The API would silently drop everything past 1,000: halve the interval instead
        if (to - from < 1000)
          throw new CollectError(
            'more than 1000 runs were created within one second'
          );
        const mid = Math.floor((from + to) / 2000) * 1000;
        await listInterval(from, mid);
        await listInterval(mid + 1000, to);
        return;
      }
      let received = 0;
      for (let page = 1; (page - 1) * PER_PAGE < total; page++) {
        const body =
          page === 1
            ? first
            : await client.request('/actions/runs', { query: query(page) });
        if (!Array.isArray(body?.workflow_runs))
          throw new CollectError('the run list was not in the expected shape');
        received += body.workflow_runs.length;
        for (const item of body.workflow_runs) {
          const run = toRun(item, repo);
          if (!seen.has(run.id)) {
            seen.add(run.id);
            result.runs.push(run);
          }
        }
      }
      if (received < total)
        throw new CollectError(
          'the run list ended before the count the API reported'
        );
    };
    for (
      let day = Math.floor(listFrom / DAY_MS) * DAY_MS;
      day <= span.end;
      day += DAY_MS
    ) {
      await listInterval(
        Math.max(day, Math.ceil(listFrom / 1000) * 1000),
        Math.min(day + DAY_MS - 1000, Math.floor(span.end / 1000) * 1000)
      );
    }
    result.runs.sort((a, b) => a.id - b.id);

    const store = createFileStore({ client, result, repo });
    for (const run of result.runs) {
      // Dependabot's runs are read like any other (they use Dependabot secrets of the same names). A public fork's
      // pull_request run gets no secrets: nothing more is read for it.
      if (
        isPublicForkPullRequest(run, result.visibility) ||
        !overlaps(run, span.start, span.end)
      )
        continue;
      result.jobs[run.id] = await fetchRunJobs(client, run); // recorded only when every page was read
      if (!(await resolveRunFiles(run, store, result)))
        result.unfinished.push(run.id);
    }
  } catch (error) {
    result.complete = false;
    result.errors.push(
      error instanceof Error ? error.message : 'unknown error'
    );
  }
  result.apiCalls = client ? client.calls() : 0;
  result.durationMs = nowMs() - started;
  return result;
}
