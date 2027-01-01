// The incident card (ADR-0025): from a collection (replay-collect.mjs), an incident definition (replay-incident.mjs)
// and an injected clock, which runs were affected, which secret names those runs' jobs used, what was left out and why,
// and what to revoke and check. A pure function: the same input gives the same output. Names and metadata only: no
// secret value, no value hash, no actor, no log is ever part of the input.

import {
  externalActionFiles,
  firstFile,
  isRepoName,
  localActionFiles,
} from './replay-paths.mjs';
import { parsePackageLock, parsePnpmLock, parseYarnLock } from './lockfile.mjs';
import {
  EXTERNAL_INSTALL,
  NODE_TOOLING,
  analyzeWorkflow,
  apiJobsFor,
  normalizeSecretName,
  COMPUTED_ENVIRONMENT,
} from './replay-workflow.mjs';
import {
  DAY_MS,
  LOOKBACK_DAYS,
  LOCKFILES,
  SHA40,
  WORKFLOW_PATH,
  isPublicForkPullRequest,
  overlaps,
  stripControl,
} from './replay-shared.mjs';
import { logLine } from './unsafe-chars.mjs';

export const CARD_SCHEMA = 'ceviora-incident-card/1';
const GITHUB_TOKEN_NAME = 'GITHUB_TOKEN';
const ID_TOKEN = 'id-token: write';
const MAX_EVIDENCE = 20;
/** Reasons that explain something about a run without asking the reader to judge it by hand. */
const INFO_REASONS = new Set(['dependabot-secrets']);
const UNCERTAIN_EVENTS = new Set(['pull_request_target', 'workflow_run']);
const LOCK_PARSERS = {
  'package-lock.json': parsePackageLock,
  'pnpm-lock.yaml': parsePnpmLock,
  'yarn.lock': parseYarnLock,
};
export const BUNDLE_NOTE =
  'Not visible to this tool: the dependencies inside a JavaScript or Docker action are not read (a permanent limit).';
const PARTIAL_WARNING =
  'DEFINITION IS PARTIAL: "0 affected" does not mean you were not affected';
/** What a job with `id-token: write` could get. There is no secret to rotate: it is another question than the list. */
const CLOUD_ACCESS =
  'it could ask for short-lived credentials with OIDC. They are not in the lists above. In the cloud account or registry that trusts it, look at what its role may do and at what was done with it from the start of the period on';
/** What the variants of a definition mean, for the text. */
const ABILITIES = {
  readsRunnerMemory: 'reads the memory of the runner',
  wiper: 'deletes files',
  selfPropagating: 'publishes itself with the tokens it finds',
};
const ACTIVITY_ITEMS = [
  'Pushes and merges to every branch during the period: look for commits you did not make',
  'Releases, tags and deployments created during the period',
  'Packages published (npm and others) during the period, and repositories created under your accounts',
  'Changes to .github/workflows during the period: a new workflow can read secrets and send them out',
];

const bump = (counts, key, n = 1) => {
  if (n > 0) counts[key] = (counts[key] ?? 0) + n;
};
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const runTime = run => Date.parse(run.createdAt);
const lastTime = run => Date.parse(run.updatedAt ?? run.createdAt);

// ---------------------------------------------------------------------------------------------- the input

/** Reasons the collection cannot be trusted to hold every run of the incident. Fail closed. */
function checkCollection(collection, incident) {
  const errors = [...(collection.errors ?? [])];
  const startMs = Date.parse(incident.period.start);
  const endMs = Date.parse(incident.period.end);
  const from = Date.parse(collection.window?.start);
  const to = Date.parse(collection.window?.end);
  const collectedAt = Date.parse(collection.collectedAt);
  if (collection.complete !== true && errors.length === 0)
    errors.push('the collection is marked incomplete');
  if (collection.incidentId !== incident.id)
    errors.push('the collection was made for another incident');
  if (!isRepoName(collection.repository))
    errors.push('the collection does not name its repository');
  if (Number.isNaN(from) || Number.isNaN(to))
    errors.push('the collection does not say which window it covers');
  else if (
    from > startMs - LOOKBACK_DAYS * DAY_MS || // re-runs: a run can be re-run up to 30 days after it was created
    to < Math.min(endMs, Number.isNaN(collectedAt) ? endMs : collectedAt - 1000)
  ) {
    errors.push('the collected window does not cover the incident period');
  }
  const repoCreated = Date.parse(collection.repoCreatedAt);
  if (
    collection.retention?.olderRunFound !== true &&
    !(repoCreated > startMs)
  ) {
    errors.push(
      'no run older than the incident was found: the run history may not reach back to its start (GitHub keeps run records for a limited time)'
    );
  }
  if (incident.match.partial === true)
    errors.push(
      'the package list in the definition is partial: "0 affected" does not mean you were not affected'
    );
  return errors;
}

function makeContext(collection, incident) {
  const files = collection.files ?? {};
  const contents = collection.contents ?? {};
  return {
    incident,
    visibility: collection.visibility ?? null,
    jobsByRun: collection.jobs ?? {},
    // What the collector read beyond the root lockfiles and the workflows: composite actions and lockfiles in directories
    coverage: {
      actions: collection.coverage?.actions === true,
      lockfileDirs: collection.coverage?.lockfileDirs === true,
    },
    startMs: Date.parse(incident.period.start),
    endMs: Date.parse(incident.period.end),
    /** The text of a file by its key: undefined = never fetched, null = absent, string = content. */
    getKey: key => {
      if (!Object.hasOwn(files, key)) return undefined;
      const id = files[key];
      return id === null || !Object.hasOwn(contents, id)
        ? id === null
          ? null
          : undefined
        : contents[id];
    },
    unfinished: new Set(collection.unfinished ?? []),
    /** The text of a file at a commit (see getKey). */
    get(sha, path) {
      return this.getKey(`${sha}:${path}`);
    },
  };
}

// ---------------------------------------------------------------------------------------------- one run

/** [from, to] of a job attempt, or null when the API gave no time. */
function jobSpan(job, run) {
  const from = Date.parse(job.startedAt);
  if (Number.isNaN(from)) return null;
  const to = Date.parse(job.completedAt);
  // A job with no end time is not a point: it lasted at least until the run's last update
  return { from, to: Math.max(from, Number.isNaN(to) ? lastTime(run) : to) };
}

/**
 * Did the run execute during the period? By its jobs (each attempt has its own times): a run whose metadata was updated
 * long after it ran is not in a period it did not run in. A job without a time falls back to the run's own times.
 */
function runInPeriod(run, ctx) {
  const jobs = ctx.jobsByRun[run.id] ?? [];
  const spans = jobs.map(j => jobSpan(j, run));
  const timed = spans.filter(Boolean);
  if (timed.some(j => j.from <= ctx.endMs && j.to >= ctx.startMs)) return true;
  return (
    (timed.length < jobs.length || jobs.length === 0) &&
    overlaps(run, ctx.startMs, ctx.endMs)
  );
}

/** The last time something of the run happened that the card lists: its jobs' end, else the run's last update. */
function lastActivity(run, ctx) {
  const spans = (ctx.jobsByRun[run.id] ?? [])
    .map(j => jobSpan(j, run))
    .filter(Boolean);
  return spans.length > 0 ? Math.max(...spans.map(j => j.to)) : lastTime(run);
}

function newFinding() {
  return {
    affected: false,
    safePin: false,
    reasons: new Set(),
    evidence: [],
    jobs: [],
    environments: new Set(),
    permissions: [],
    unspecified: [],
    skippedJobs: 0,
    noSecretJobs: 0,
    tokenJobs: 0,
  };
}

/** The lockfile components of a run's commit (and of a pull request's base commit): { specs, unreadable, notJudged, present }. */
/** The importers of a pnpm-lock.yaml: the workspace directories it lists. */
function pnpmImporters(text) {
  const out = new Set();
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^importers:/.test(line)) inside = true;
    else if (inside && /^\S/.test(line)) break;
    else if (inside && line.length < 500) {
      const m = /^ {2}(?:'([^']+)'|"([^"]+)"|([^\s'"][^:]*)):\s*$/.exec(line);
      if (m) out.add(m[1] ?? m[2] ?? m[3]);
    }
  }
  return out;
}

/** The workspace directories a (berry) yarn.lock lists: `"name@workspace:dir":`. */
function yarnWorkspaces(text) {
  const out = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (line.length > 2000 || !/^[^\s#]/.test(line) || !line.endsWith(':'))
      continue;
    for (const raw of line.slice(0, -1).split(',')) {
      const m = /@workspace:([^"]+)"?$/.exec(raw.trim());
      if (m) out.add(m[1]);
    }
  }
  return out;
}

/**
 * Is the directory a workspace member the root lockfile describes? Only then does the root lockfile say what is
 * installed there: npm lists it under `packages["<dir>"]`, pnpm under `importers`, berry yarn as `@workspace:<dir>`.
 */
function inWorkspace(ctx, sha, dir) {
  const npm = ctx.get(sha, 'package-lock.json');
  if (typeof npm === 'string') {
    try {
      const packages = JSON.parse(npm)?.packages;
      if (
        packages &&
        typeof packages === 'object' &&
        Object.hasOwn(packages, dir)
      )
        return true;
    } catch {
      // not JSON: the lockfile is reported as unreadable elsewhere
    }
  }
  const pnpm = ctx.get(sha, 'pnpm-lock.yaml');
  if (typeof pnpm === 'string' && pnpmImporters(pnpm).has(dir)) return true;
  const yarn = ctx.get(sha, 'yarn.lock');
  return typeof yarn === 'string' && yarnWorkspaces(yarn).has(dir);
}

/**
 * The packages the lockfiles of a run's commit (and a pull request's base) name, for the root and for each directory
 * a node tool runs in. `unreadDirs`: directories whose lockfiles were never collected. `noLockfileDirs`: directories
 * that were read, have no lockfile of their own and are not a workspace member of the root lockfile: the root lockfile
 * says nothing about what is installed there (a directory that holds a local action is left out: its code is its own).
 */
function lockfileState(run, ctx, dirs = [], actionDirs = new Set()) {
  const shas = [run.headSha];
  const state = {
    specs: new Set(),
    unreadable: false,
    notJudged: false,
    present: false,
    baseUnknown: false,
    unreadDirs: new Set(),
    noLockfileDirs: new Set(),
  };
  const where = ['', ...(ctx.coverage.lockfileDirs ? dirs : [])];
  if (run.event === 'pull_request') {
    if (run.baseSha) shas.push(run.baseSha);
    else state.baseUnknown = true;
  }
  for (const sha of shas) {
    for (const dir of where) {
      let own = false;
      for (const name of LOCKFILES) {
        const content = ctx.get(sha, dir ? `${dir}/${name}` : name);
        if (content === undefined && dir !== '') state.unreadDirs.add(dir); // asked for, never collected
        if (typeof content !== 'string') continue;
        state.present = true;
        own = true;
        try {
          const { components, skipped } = LOCK_PARSERS[name](content, {
            anyRegistry: true,
          });
          for (const c of components) state.specs.add(`${c.name}@${c.version}`);
          // a git or tarball entry, a registry URL whose name cannot be read, or one that is not a package
          // has no readable version: it cannot be judged
          const unjudged =
            skipped.git +
            skipped.tarball +
            skipped.invalid +
            skipped.privateRegistry;
          if (unjudged > 0) state.notJudged = true;
        } catch {
          state.unreadable = true;
        }
      }
      if (
        dir !== '' &&
        sha === run.headSha &&
        !own &&
        !state.unreadDirs.has(dir) &&
        !actionDirs.has(dir) &&
        !inWorkspace(ctx, sha, dir)
      ) {
        state.noLockfileDirs.add(dir);
      }
    }
  }
  return state;
}

const npmHits = (lock, rule) =>
  [...lock.specs].filter(spec => rule.npm.includes(spec)).sort();

/** Is a `uses` reference to the incident's action affected? 'affected' | 'safe' (pinned elsewhere) | 'unaffected'. */
function judgeAction(use, rule) {
  if (use.kind !== 'action' || use.repo !== rule.repo) return null;
  if (SHA40.test(use.ref))
    return rule.maliciousShas.includes(use.ref.toLowerCase())
      ? 'affected'
      : 'safe';
  return rule.mutableRefsAffected || rule.refs.includes(use.ref)
    ? 'affected'
    : 'unaffected';
}

const patternMatches = (patterns, name) =>
  patterns.some(p =>
    p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p
  );

/** Which jobs of the workflow are affected by the incident, and why. Sets `affected`, `evidence` and some reasons. */
function matchEntries(run, entries, ctx, f) {
  const keys = new Set();
  const { kind, match } = ctx.incident;
  if (kind === 'npm-campaign') {
    const dirs = [...new Set(entries.flatMap(e => [...e.nodeDirs]))].sort();
    const actionDirs = new Set(entries.flatMap(e => [...e.actionDirs]));
    const lock = lockfileState(run, ctx, dirs, actionDirs);
    if (lock.unreadable) f.reasons.add('lockfile-unreadable');
    if (lock.notJudged) f.reasons.add('lockfile-entries-not-judged');
    if (lock.baseUnknown) f.reasons.add('pull-request-base-unknown');
    const hits = npmHits(lock, match);
    if (hits.length) {
      f.affected = true;
      f.evidence.push(...hits.slice(0, MAX_EVIDENCE));
      for (const e of entries) keys.add(e.key); // the job that installs is not known: all jobs
    } else {
      const scripts = entries.flatMap(e => e.scripts);
      if (scripts.some(s => EXTERNAL_INSTALL.some(re => re.test(s))))
        f.reasons.add('lockfile-external-install');
      if (!lock.present && scripts.some(s => NODE_TOOLING.test(s)))
        f.reasons.add('no-lockfile');
    }
    if (lock.noLockfileDirs.size > 0) f.reasons.add('no-lockfile'); // not a workspace member: the root lockfile is not its lockfile
    // A directory the collector did not read (an older collection, a directory it could not name) stays a question
    const unread = ctx.coverage.lockfileDirs ? [...lock.unreadDirs] : dirs;
    for (const dir of unread) {
      f.reasons.add(
        actionDirs.has(dir)
          ? 'local-action-not-opened'
          : 'subdir-lockfile-unread'
      );
    }
    if (entries.some(e => e.subdirNode))
      f.reasons.add('subdir-lockfile-unread');
  } else if (kind === 'action') {
    for (const e of entries) {
      for (const use of e.uses) {
        if (use.kind === 'dynamic') f.reasons.add('dynamic-uses');
        const verdict = judgeAction(use, match.action);
        if (verdict === 'affected') {
          f.affected = true;
          keys.add(e.key);
          f.evidence.push(`${use.repo}@${use.ref}`);
        } else if (verdict === 'safe' && !use.viaMutable) f.safePin = true; // a pin inside an action that can change proves nothing
      }
    }
  } else {
    for (const e of entries)
      if ([...e.secrets].some(n => patternMatches(match.secretNames, n)))
        keys.add(e.key);
    f.affected = keys.size > 0;
    if (entries.some(e => e.dynamicSecrets)) f.reasons.add('dynamic-secrets');
  }
  return keys;
}

/** Whether a job ran during the window: every attempt that started in it must be skipped for the job to be left out. */
function jobState(entry, apiJobs, ctx) {
  const matched = apiJobsFor(entry, apiJobs);
  if (matched.length === 0) return 'unmatched';
  const inWindow = matched.filter(j => {
    const at = Date.parse(j.startedAt);
    return Number.isNaN(at) || (at >= ctx.startMs && at <= ctx.endMs);
  });
  return (inWindow.length ? inWindow : matched).every(
    j => j.conclusion === 'skipped'
  )
    ? 'skipped'
    : 'ran';
}

/** The jobs in scope with the secret names they use, what the GITHUB_TOKEN could do, and what was left out. */
function scopeJobs(run, entries, keys, ctx, f) {
  const apiJobs = ctx.jobsByRun[run.id] ?? [];
  for (const e of entries.filter(x => keys.has(x.key))) {
    const state = jobState(e, apiJobs, ctx);
    if (state === 'skipped') {
      f.skippedJobs += 1;
      continue;
    }
    if (state === 'unmatched') f.reasons.add('job-unmatched');
    if (e.secrets.has(GITHUB_TOKEN_NAME)) f.tokenJobs += 1;
    if (e.dynamicSecrets) f.reasons.add('dynamic-secrets');
    if (e.writePermissions.size)
      f.permissions.push({
        workflowPath: run.workflowPath,
        job: e.key,
        permissions: [...e.writePermissions].sort(),
      });
    if (!e.permissionsSpecified)
      f.unspecified.push({ workflowPath: run.workflowPath, job: e.key });
    const names = [...e.secrets].filter(n => n !== GITHUB_TOKEN_NAME).sort();
    e.environments.forEach(env => f.environments.add(env)); // for the upper bound, also of a job without secrets
    if (names.length === 0 && !e.dynamicSecrets) {
      f.noSecretJobs += 1;
      continue;
    }
    f.jobs.push({
      key: e.key,
      environments: [...e.environments].sort(),
      secrets: names,
      ...(run.dependabot ? { dependabotSecrets: true } : {}),
    });
  }
  if (run.dependabot && f.jobs.some(j => j.secrets.length))
    f.reasons.add('dependabot-secrets'); // Dependabot secrets of the same names
  if (run.fork && run.event === 'pull_request')
    f.reasons.add('fork-pull-request'); // secrets reach a fork's run only by a setting
}

/** What this tool cannot see in a run, whether or not the run is affected: fail closed, never drop it silently. */
const VENDOR_IRRELEVANT = new Set([
  'local-action-not-opened',
  'external-action-not-opened',
  'external-action-ref-mutable',
]);

function noteLimits(run, entries, ctx, f) {
  if (UNCERTAIN_EVENTS.has(run.event)) f.reasons.add('workflow-ref-uncertain'); // the workflow that ran is not the one at head_sha
  if (ctx.unfinished.has(run.id)) f.reasons.add('files-not-all-read'); // the collector's rounds ran out
  const vendor = ctx.incident.kind === 'vendor'; // what an action runs does not matter for a vendor incident
  for (const e of entries)
    e.unresolved.forEach(r => {
      if (!(vendor && VENDOR_IRRELEVANT.has(r))) f.reasons.add(r);
    });
  // Without the collector's reading of actions, a local action is not opened (an older collection)
  if (
    !vendor &&
    !ctx.coverage.actions &&
    entries.some(e => e.uses.some(u => u.kind === 'local-action'))
  )
    f.reasons.add('local-action-not-opened');
}

/** The files the analysis may open for a run: reusable workflows, and (when they were collected) composite actions. */
function runIo(run, ctx) {
  const workflow = path => ctx.get(run.headSha, path);
  if (!ctx.coverage.actions) return workflow;
  return {
    workflow,
    localAction: dir =>
      firstFile(localActionFiles(run.headSha, dir), ctx.getKey),
    externalAction: use => firstFile(externalActionFiles(use), ctx.getKey),
  };
}

/** The directories a run's workflow runs node tools in (and which of them hold a local action). */
function workflowDirs(run, ctx) {
  const text = WORKFLOW_PATH.test(run.workflowPath)
    ? ctx.get(run.headSha, run.workflowPath)
    : undefined;
  const entries =
    typeof text === 'string'
      ? (analyzeWorkflow(text, runIo(run, ctx)) ?? [])
      : [];
  return {
    dirs: [...new Set(entries.flatMap(e => [...e.nodeDirs]))].sort(),
    actionDirs: new Set(entries.flatMap(e => [...e.actionDirs])),
  };
}

function analyzeRun(run, ctx) {
  const f = newFinding();
  if (UNCERTAIN_EVENTS.has(run.event)) f.reasons.add('workflow-ref-uncertain');
  const text = WORKFLOW_PATH.test(run.workflowPath)
    ? ctx.get(run.headSha, run.workflowPath)
    : undefined;
  if (typeof text !== 'string') {
    f.reasons.add('workflow-unreadable');
    return f;
  }
  const entries = analyzeWorkflow(text, runIo(run, ctx));
  if (!entries) {
    f.reasons.add('workflow-unparseable');
    return f;
  }
  noteLimits(run, entries, ctx, f);
  const keys = matchEntries(run, entries, ctx, f);
  if (f.affected) scopeJobs(run, entries, keys, ctx, f);
  return f;
}

// ---------------------------------------------------------------------------------------------- all runs

/** Every run is affected, to check by hand, or left out with a counted reason. */
function classifyRuns(collection, ctx) {
  const out = {
    runs: [],
    excluded: { runs: {}, jobs: {}, names: {} },
    secrets: new Map(),
    permissions: new Map(),
    unspecified: new Map(),
    environments: new Set(),
    lastMs: ctx.endMs,
  };
  const npm = ctx.incident.kind === 'npm-campaign';
  for (const run of [...(collection.runs ?? [])].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id
  )) {
    let f = null;
    if (runInPeriod(run, ctx)) {
      if (isPublicForkPullRequest(run, ctx.visibility))
        bump(out.excluded.runs, 'fork'); // gets no secrets in a public repository
      else f = analyzeRun(run, ctx);
    } else if (npm && runTime(run) > ctx.endMs) {
      // The lockfile that pulls the version in can land after the period: the run is not in it, but worth a look
      const { dirs, actionDirs } = workflowDirs(run, ctx);
      const hits = npmHits(
        lockfileState(run, ctx, dirs, actionDirs),
        ctx.incident.match
      );
      if (hits.length) {
        f = newFinding();
        f.reasons.add('lockfile-hit-after-period');
        f.evidence.push(...hits.slice(0, MAX_EVIDENCE));
      } else bump(out.excluded.runs, 'outside-window');
    } else bump(out.excluded.runs, 'outside-window');
    if (!f) continue;
    bump(out.excluded.jobs, 'job-skipped', f.skippedJobs);
    bump(out.excluded.jobs, 'job-without-secrets', f.noSecretJobs);
    bump(out.excluded.names, 'github-token', f.tokenJobs);
    if (!f.affected && f.reasons.size === 0) {
      bump(out.excluded.runs, f.safePin ? 'pinned-safe-sha' : 'not-affected');
      continue;
    }
    out.runs.push({
      id: run.id,
      attempt: run.attempt,
      workflowPath: run.workflowPath,
      event: run.event,
      commit: run.headSha,
      createdAt: run.createdAt,
      status: f.affected ? 'affected' : 'needs-review',
      reasons: [...f.reasons].sort(),
      evidence: f.evidence,
      jobs: f.jobs,
    });
    out.lastMs = Math.max(out.lastMs, lastActivity(run, ctx));
    f.environments.forEach(e => out.environments.add(e));
    for (const job of f.jobs) {
      for (const name of job.secrets) {
        const seen = out.secrets.get(name) ?? {
          name,
          runIds: new Set(),
          firstSeen: run.createdAt,
          lastSeen: run.createdAt,
          stores: new Set(),
          environments: new Set(),
        };
        job.environments.forEach(e => seen.environments.add(e));
        seen.runIds.add(run.id);
        seen.lastSeen =
          run.createdAt > seen.lastSeen ? run.createdAt : seen.lastSeen;
        seen.stores.add(job.dependabotSecrets ? 'dependabot' : 'actions');
        out.secrets.set(name, seen);
      }
    }
    for (const p of f.permissions)
      addCount(
        out.permissions,
        `${p.workflowPath}\u0000${p.job}\u0000${p.permissions.join(',')}`,
        p
      );
    for (const p of f.unspecified)
      addCount(out.unspecified, `${p.workflowPath}\u0000${p.job}`, p);
  }
  return out;
}

function addCount(map, key, value) {
  map.set(key, { ...value, runs: (map.get(key)?.runs ?? 0) + 1 });
}

// ---------------------------------------------------------------------------------------------- scope

const INVENTORY_KEYS = [
  'repository',
  'environments',
  'organization',
  'dependabot',
];
const INVENTORY_FORM =
  'use {"repository": [...], "environments": {"<name>": [...]}, "organization": [...], "dependabot": [...]}, each list from the GitHub "list secrets" output';

/**
 * Why an inventory cannot be used, or null. A file of another form (the output of `gh api .../actions/secrets` as it is)
 * would read as an empty list, and the card would say that no other secret could have been read.
 */
export function inventoryProblem(inventory) {
  const isObject = v =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(inventory)) return `it is not an object: ${INVENTORY_FORM}`;
  const keys = Object.keys(inventory);
  if (keys.length === 0 || keys.some(k => !INVENTORY_KEYS.includes(k)))
    return `it has no known list, or an unknown key: ${INVENTORY_FORM}`;
  const isList = v => {
    const items = isObject(v) ? v.secrets : v;
    return (
      Array.isArray(items) && items.every(s => typeof s?.name === 'string')
    );
  };
  if (inventory.environments !== undefined && !isObject(inventory.environments))
    return `"environments" is not an object of lists: ${INVENTORY_FORM}`;
  const lists = [
    ...keys.filter(k => k !== 'environments').map(k => inventory[k]),
    ...Object.values(inventory.environments ?? {}),
  ];
  if (!lists.every(isList))
    return `a list is not a list of {"name", "updated_at"}: ${INVENTORY_FORM}`;
  // The API answers with 30 names at a time: one page is not the whole list, and the names that are missing would be the
  // ones nobody rotates.
  const cut = lists.find(v => v?.total_count > (v?.secrets?.length ?? 0));
  return cut
    ? `a list is cut off: it holds ${cut.secrets.length} of ${cut.total_count} names; ask for ?per_page=100 and join the "secrets" of every page`
    : null;
}

function normalizeInventory(inventory) {
  if (!inventory) return null;
  const list = value => {
    const items = Array.isArray(value)
      ? value
      : Array.isArray(value?.secrets)
        ? value.secrets
        : [];
    return items
      .filter(s => typeof s?.name === 'string')
      .map(s => ({
        name: normalizeSecretName(s.name),
        updatedAt:
          typeof s.updated_at === 'string' &&
          !Number.isNaN(Date.parse(s.updated_at))
            ? new Date(s.updated_at).toISOString()
            : null,
      }));
  };
  const environments = {};
  for (const [name, value] of Object.entries(inventory.environments ?? {}))
    environments[name] = list(value);
  return {
    // a key without a value (null, when the command that made the list failed) is no list
    given: new Set(Object.keys(inventory).filter(k => inventory[k] != null)),
    repository: list(inventory.repository),
    organization: list(inventory.organization),
    dependabot: list(inventory.dependabot),
    environments,
  };
}

/** The names of environments are not case-sensitive on GitHub. */
const sameEnvironment = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The lists that `source` and the environments of the jobs ask for and that the inventory does not have. */
function missingLists(inv, source, environments) {
  const missing = [];
  if (source !== 'actions' && !inv.given.has('dependabot'))
    missing.push('Dependabot');
  if (source === 'dependabot') return missing;
  if (!inv.given.has('repository')) missing.push('repository');
  for (const env of [...environments].sort()) {
    // nothing tells which environment it was, nor whether the inventory has a list for it
    if (env === COMPUTED_ENVIRONMENT)
      missing.push('an environment whose name the workflow computes');
    else if (!Object.keys(inv.environments).some(e => sameEnvironment(e, env)))
      missing.push(`environment ${env}`);
  }
  return missing;
}

const sourceOf = stores => (stores.size > 1 ? 'both' : [...stores][0]);

/** Did Dependabot start one of `runs`, the runs on the card? Those get its secrets, not the ones of Actions. */
function isAnyByDependabot(collection, runs) {
  const ids = new Set(runs.map(r => r.id));
  return collection.runs.some(r => r.dependabot && ids.has(r.id));
}

/** The lists to look at for a secret of the upper bound: those of every kind of run that is on the card. */
const possibleSource = classified =>
  classified.byDependabot ? 'both' : 'actions';

const ORGANIZATION_DEPENDABOT = 'Dependabot secrets of the organization';
/**
 * Can the organization have a Dependabot secret that the inventory does not show? GitHub lists those apart from the ones
 * of the repository, and the inventory cannot say which of them "dependabot" holds. An empty "organization" list says
 * that there is no organization to ask.
 */
const isDependabotOpen = (inv, source) =>
  source !== 'actions' &&
  !(inv.given.has('organization') && inv.organization.length === 0);

/** What an inventory cannot tell about the organization, or null. */
function noteOn(inv, isDependabot) {
  if (!inv) return null;
  if (!inv.given.has('organization'))
    return 'The inventory has no "organization" list. In a repository of an organization, pass it: a secret of the same name there was not checked.';
  if (!isDependabot) return null;
  return isDependabotOpen(inv, 'both')
    ? 'A run on this card was started by Dependabot. Join the Dependabot secrets of the organization to the "dependabot" list: the card cannot tell whether they are in it.'
    : 'The "organization" list is empty: the card takes the repository for one of a personal account. In an organization, join its Dependabot secrets to the "dependabot" list: a name that is only there is shown as deleted.';
}

/** `certain` (the names the jobs used) and `possible` (the upper bound, from an inventory, for a variant that reads memory). */
function computeScope(classified, incident, inv) {
  const certain = [...classified.secrets.values()]
    .map(s => ({
      name: s.name,
      runs: s.runIds.size,
      firstSeen: s.firstSeen,
      lastSeen: s.lastSeen,
      source: sourceOf(s.stores),
    }))
    .sort(byName);
  const hasAffected = classified.runs.some(r => r.status === 'affected');
  let possible = null;
  let possibleNote = null;
  if (!incident.variants.readsRunnerMemory)
    possibleNote =
      'this variant is not known to read runner memory: only the referenced secrets are in scope';
  else if (!inv)
    possibleNote =
      'the variant reads runner memory: pass --inventory (names of repository / environment / organization secrets) for the upper bound';
  else if (!hasAffected) possible = [];
  else {
    const known = new Set(certain.map(s => s.name));
    const lists = [inv.repository, inv.organization];
    const source = possibleSource(classified);
    if (source === 'both') lists.push(inv.dependabot);
    for (const [env, list] of Object.entries(inv.environments))
      if (
        classified.environments.has(COMPUTED_ENVIRONMENT) ||
        [...classified.environments].some(e => sameEnvironment(e, env))
      )
        lists.push(list);
    possible = [...new Set(lists.flat().map(s => s.name))]
      .filter(n => !known.has(n))
      .sort()
      .map(name => {
        const { updatedAt, undated } = lastUpdate(inv, name, source);
        return { name, updatedAt: undated.length ? null : updatedAt };
      });
    const missing = missingLists(inv, source, classified.environments);
    if (missing.length)
      possibleNote = `the inventory has no list for ${missing.join(', ')}: secrets that are only there are missing here`;
  }
  const inventoryNote = noteOn(inv, classified.byDependabot);
  return { certain, possible, possibleNote, inventoryNote };
}

// ---------------------------------------------------------------------------------------------- verification

/**
 * The oldest `updated_at` among the stores a name can live in, because the stalest copy decides, and the places of the
 * copies without a time (`undated`): each of those can be older still.
 */
function lastUpdate(inv, name, source) {
  const stores = [];
  if (source !== 'actions') stores.push(['Dependabot', inv.dependabot]);
  if (source !== 'dependabot')
    stores.push(
      ['repository', inv.repository],
      ['organization', inv.organization],
      ...Object.entries(inv.environments).map(([env, list]) => [
        `environment ${env}`,
        list,
      ])
    );
  const copies = stores.flatMap(([place, list]) =>
    list.filter(s => s.name === name).map(s => ({ place, at: s.updatedAt }))
  );
  const times = copies.filter(c => c.at).map(c => Date.parse(c.at));
  return {
    copies: copies.length,
    updatedAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
    undated: copies.filter(c => !c.at).map(c => c.place),
  };
}

function buildVerification(classified, scope, incident, inv) {
  const rotation = (name, source, environments, isUsed = false) => {
    if (!inv) return { updatedAt: null, rotatedAfterPeriod: null };
    const { copies, updatedAt, undated } = lastUpdate(inv, name, source);
    // one copy that is too old is enough to say "not rotated"; "rotated" takes the time of every copy
    if (updatedAt !== null && Date.parse(updatedAt) <= classified.lastMs)
      return { updatedAt, rotatedAfterPeriod: false };
    const unknownIn = [
      ...new Set([...undated, ...missingLists(inv, source, environments)]),
    ];
    // both kinds of run used it, and what Dependabot gave them is in no list: that can be a copy of the organization
    if (
      isUsed &&
      source === 'both' &&
      isDependabotOpen(inv, source) &&
      !inv.dependabot.some(s => s.name === name)
    )
      unknownIn.push(ORGANIZATION_DEPENDABOT);
    if (unknownIn.length)
      return { updatedAt: null, rotatedAfterPeriod: null, unknownIn };
    if (copies > 0) return { updatedAt, rotatedAfterPeriod: true };
    // the name is in none of the lists: it is gone, unless a list of the organization can have it
    const open = [
      ...(source !== 'dependabot' && !inv.given.has('organization')
        ? ['organization']
        : []),
      ...(isDependabotOpen(inv, source) ? [ORGANIZATION_DEPENDABOT] : []),
    ];
    return {
      updatedAt: null,
      rotatedAfterPeriod: null,
      ...(open.length ? { unknownIn: open } : { absent: true }),
    };
  };
  const ordered = map =>
    [...map.values()].sort((a, b) =>
      a.workflowPath + a.job < b.workflowPath + b.job ? -1 : 1
    );
  const items = [
    ...scope.certain.map(s => ({
      type: 'secret',
      tier: 'certain',
      name: s.name,
      source: s.source,
      ...rotation(
        s.name,
        s.source,
        classified.secrets.get(s.name).environments,
        true
      ),
    })),
    ...(scope.possible ?? []).map(({ name }) => {
      const source = possibleSource(classified);
      return {
        type: 'secret',
        tier: 'possible',
        name,
        source,
        ...rotation(name, source, classified.environments),
      };
    }),
    ...ordered(classified.permissions).map(p => ({
      type: 'token-permissions',
      ...p,
    })),
    ...ordered(classified.permissions)
      .filter(p => p.permissions.some(x => x === ID_TOKEN || x === 'write-all'))
      .map(({ workflowPath, job, runs }) => ({
        type: 'cloud-access',
        workflowPath,
        job,
        runs,
      })),
    ...ordered(classified.unspecified).map(p => ({
      type: 'token-permissions-default',
      ...p,
    })),
    ...ACTIVITY_ITEMS.map(text => ({ type: 'period-activity', text })),
  ];
  if (incident.variants.wiper)
    items.push({
      type: 'warning',
      text: 'A wiper variant: remove the malicious package and clean the machines and runners first, and keep copies of what you need, before revoking (revocation can trigger the wipe)',
    });
  if (incident.variants.selfPropagating)
    items.push({
      type: 'warning',
      text: 'A self-propagating variant: any token found on an affected runner may already have published packages or created repositories',
    });
  return items;
}

/**
 * The variants that a definition sets to be careful, not because a source says so for this incident. The definition says
 * it in `unverified`: "variants.<name> is true as a precaution", or that it is an assumption.
 */
export const precautionsOf = incident =>
  Object.keys(ABILITIES).filter(
    name =>
      incident.variants[name] &&
      incident.unverified.some(
        u =>
          u.startsWith(`variants.${name}`) &&
          /as a precaution|is an assumption/.test(u)
      )
  );

// ---------------------------------------------------------------------------------------------- the card

/**
 * The card. `now` is a Date or epoch ms (injected). `inventory` is optional: { repository, organization, dependabot,
 * environments } with the names and updated_at of the secrets (the API lists nothing else).
 * status: 'incomplete' (do not rely on it), 'needs-review' (complete, but some runs need a look by hand), 'complete'.
 */
export function buildCard({ collection, incident, now, inventory = null }) {
  const nowMs = typeof now === 'number' ? now : now.getTime();
  const errors = checkCollection(collection, incident);
  const ctx = makeContext(collection, incident);
  const classified = classifyRuns(collection, ctx);
  // also when its jobs refer to no secret: the upper bound is about what else the runner could hold
  classified.byDependabot = isAnyByDependabot(collection, classified.runs);
  const inv = normalizeInventory(inventory);
  const scope = computeScope(classified, incident, inv);
  const verification = buildVerification(classified, scope, incident, inv);
  const runs = classified.runs;
  const needsReview = runs.filter(r =>
    r.reasons.some(x => !INFO_REASONS.has(x))
  ).length;
  // asked for with an inventory, and no answer: not the same as "nothing left to do"
  const updateUnknown = inv
    ? verification.filter(
        v => v.type === 'secret' && v.rotatedAfterPeriod === null && !v.absent
      ).length
    : 0;
  const status = errors.length
    ? 'incomplete'
    : needsReview || updateUnknown
      ? 'needs-review'
      : 'complete';
  return {
    schema: CARD_SCHEMA,
    status,
    errors,
    generatedAt: new Date(nowMs).toISOString(),
    repository: collection.repository,
    visibility: collection.visibility,
    incident: {
      id: incident.id,
      title: incident.title,
      kind: incident.kind,
      drill: incident.drill,
      partial: incident.match.partial === true,
      period: incident.period,
      variants: incident.variants,
      precautions: precautionsOf(incident),
      sources: incident.sources,
      advisories: incident.advisories,
      unverified: incident.unverified,
    },
    namesHidden: false,
    notes: incident.kind === 'vendor' ? [] : [BUNDLE_NOTE],
    runs,
    scope,
    excluded: classified.excluded,
    steps: incident.steps,
    verification,
    metrics: {
      durationMs: { collect: collection.durationMs ?? null, card: null },
      apiCalls: collection.apiCalls ?? null,
      runs: {
        collected: (collection.runs ?? []).length,
        affected: runs.filter(r => r.status === 'affected').length,
        needsReview,
      },
      scope: {
        certain: scope.certain.length,
        possible: scope.possible === null ? null : scope.possible.length,
        updateUnknown,
      },
      excluded: classified.excluded,
    },
  };
}

/** Names out, counts in: for a public repository and for CI logs (ADR-0024 C1). Returns a new object. */
export function redactNames(card) {
  const out = structuredClone(card);
  out.namesHidden = true;
  const secrets = out.verification.filter(v => v.type === 'secret');
  out.scope.certain = { count: card.scope.certain.length };
  out.scope.possible =
    card.scope.possible === null ? null : { count: card.scope.possible.length };
  for (const run of out.runs)
    run.jobs = run.jobs.map(j => ({
      key: j.key,
      environments: j.environments,
      secretCount: j.secrets.length,
      ...(j.dependabotSecrets ? { dependabotSecrets: true } : {}),
    }));
  const tally = tier => secrets.filter(v => v.tier === tier);
  out.verification = [
    ...(secrets.length
      ? [
          {
            type: 'secrets',
            certain: tally('certain').length,
            possible: tally('possible').length,
            rotatedAfterPeriod: secrets.filter(
              v => v.rotatedAfterPeriod === true
            ).length,
            notRotatedOrUnknown: secrets.filter(
              v => v.rotatedAfterPeriod !== true
            ).length,
            unknown: secrets.filter(v => v.unknownIn).length,
            unknownIn: [...new Set(secrets.flatMap(v => v.unknownIn ?? []))],
            absent: secrets.filter(v => v.absent).length,
          },
        ]
      : []),
    ...out.verification.filter(v => v.type !== 'secret'),
  ];
  return out;
}

export function shouldHideNames({ visibility, env, showNames }) {
  if (showNames) return false;
  if (env.CI === 'true' || env.CI === '1') return true;
  return visibility !== 'private' && visibility !== 'internal'; // public, or not known: fail closed
}

/** What the card says about one secret of the check list. */
function secretLine(v) {
  const from = v.source === 'dependabot' ? ', Dependabot' : '';
  const line = text => `  - secret ${v.name} (${v.tier}${from}): ${text}`;
  if (v.absent)
    return line(
      v.source === 'dependabot'
        ? 'no Dependabot secret of this name in the inventory (deleted, or never set)'
        : 'in none of the lists of the inventory (deleted, or never set)'
    );
  if (v.rotatedAfterPeriod === null)
    return line(
      `updated_at unknown${v.unknownIn ? ` (${v.unknownIn.join(', ')}): check it there` : ''}`
    );
  return line(
    `${v.rotatedAfterPeriod ? 'updated on GitHub' : 'NOT updated since'} ${v.updatedAt}`
  );
}

/** The same for the counts that stand in for the names. */
function secretCountLines(v) {
  const absent = v.absent
    ? ` (${v.absent} in none of the lists that their runs use: deleted, or never set)`
    : '';
  const lines = [
    `  - ${v.certain + v.possible} secret(s): ${v.rotatedAfterPeriod} updated on GitHub after the incident, ${v.notRotatedOrUnknown} not or unknown${absent}`,
  ];
  if (v.unknown)
    lines.push(
      `    updated_at unknown for ${v.unknown} (${v.unknownIn.join(', ')}): --show-names on a trusted machine names them`
    );
  return lines;
}

/** The lines of one item of the check list. */
function verificationLines(v) {
  const where = `${v.workflowPath} / ${v.job} (${v.runs} run(s))`;
  switch (v.type) {
    case 'secret':
      return [secretLine(v)];
    case 'secrets':
      return secretCountLines(v);
    case 'cloud-access':
      return [`  - ${where} had ${ID_TOKEN}: ${CLOUD_ACCESS}`];
    case 'token-permissions': {
      const permissions = v.permissions.filter(x => x !== ID_TOKEN); // see cloud-access
      return permissions.length === 0
        ? []
        : [
            `  - GITHUB_TOKEN had ${permissions.join(', ')} in ${where}: check what it could change`,
          ];
    }
    case 'token-permissions-default':
      return [
        `  - GITHUB_TOKEN permissions are not set in ${where}: check the repository's default permissions (read-only or read and write)`,
      ];
    default:
      return [`  - ${v.text}`];
  }
}

export function renderText(card) {
  const L = [];
  const { incident } = card;
  if (incident.partial) L.push(PARTIAL_WARNING, '');
  L.push(
    `${incident.drill ? 'DRILL: ' : ''}${incident.title} (${incident.id})`
  );
  L.push(
    `Repository ${card.repository} (${card.visibility ?? 'visibility unknown'}), period ${incident.period.start} .. ${incident.period.end}`
  );
  if (card.status === 'incomplete')
    L.push(
      '',
      'STATUS: INCOMPLETE. This card may miss runs; do not rely on it.',
      ...card.errors.map(e => `  - ${e}`)
    );
  if (card.status === 'needs-review')
    L.push(
      '',
      `STATUS: NEEDS REVIEW. ${[
        card.metrics.runs.needsReview
          ? 'Some runs cannot be judged from the files; check them by hand.'
          : '',
        card.metrics.scope.updateUnknown
          ? `Whether ${card.metrics.scope.updateUnknown} secret(s) were updated is not known; see "updated_at unknown" below.`
          : '',
      ]
        .filter(Boolean)
        .join(' ')}`
    );
  const abilities = Object.keys(ABILITIES).filter(a => incident.variants[a]);
  if (abilities.length)
    L.push(
      '',
      'What the malicious code does, according to this definition:',
      ...abilities.map(
        a =>
          `  - ${ABILITIES[a]}: ${incident.precautions.includes(a) ? 'assumed as a precaution, no source used for this definition says it' : 'taken from the sources of this definition (see the notes below)'}`
      )
    );
  if (incident.unverified.length)
    L.push(
      '',
      'Unverified values in this definition:',
      ...incident.unverified.map(u => `  - ${u}`)
    );
  for (const note of card.notes ?? []) L.push('', note);
  if (card.scope.inventoryNote) L.push('', card.scope.inventoryNote);
  const m = card.metrics.runs;
  L.push(
    '',
    `Runs: ${m.collected} collected, ${m.affected} affected, ${m.needsReview} to check by hand`
  );
  for (const r of card.runs) {
    L.push(
      `  [${r.status}] run ${r.id} ${r.workflowPath} (${r.event}) ${r.commit.slice(0, 10)} ${r.createdAt}${r.reasons.length ? ` -> ${r.reasons.join(', ')}` : ''}`
    );
    for (const j of r.jobs)
      L.push(
        `      job ${j.key}${j.environments.length ? ` [env ${j.environments.join(',')}]` : ''}${j.dependabotSecrets ? ' [Dependabot secrets of the same names]' : ''}: ${j.secrets ? (j.secrets.length ? j.secrets.join(', ') : '-') : `${j.secretCount} secret name(s)`}`
      );
  }
  const names = list =>
    Array.isArray(list)
      ? list.map(s => s.name).join(', ') || '-'
      : `${list.count} (names hidden: public repository or CI; --show-names to print them)`;
  L.push(
    '',
    `Secrets in scope, referenced (certain): ${names(card.scope.certain)}`
  );
  L.push(
    card.scope.possible === null
      ? `Secrets in scope, could have been read (upper bound): not computed. ${card.scope.possibleNote}`
      : `Secrets in scope, could have been read (upper bound): ${names(card.scope.possible)}${card.scope.possibleNote ? ` (${card.scope.possibleNote})` : ''}`
  );
  L.push('', `Left out: ${JSON.stringify(card.excluded)}`);
  L.push('', 'Revoke, in this order (nothing is revoked automatically):');
  card.steps.forEach((s, i) =>
    L.push(`  ${i + 1}. ${s.text}${s.link ? ` ${s.link}` : ''}`)
  );
  L.push('', 'Check that it is done:');
  const lastSecret = card.verification.findLast(
    v => v.type === 'secret' || v.type === 'secrets'
  );
  for (const v of card.verification) {
    L.push(...verificationLines(v));
    if (v === lastSecret)
      L.push(
        '  - old values: NOT CHECKED. An update on GitHub does not revoke the old value. Confirm that at the service that issued it'
      );
  }
  L.push(
    '',
    'Sources:',
    ...incident.sources.map(s => `  ${s.url} (retrieved ${s.retrievedAt})`)
  );
  if (incident.advisories?.length)
    L.push('', `Advisories: ${incident.advisories.join(', ')}`);
  // One line per entry: a value (a job key, an environment, an error) that carries a newline or a runner command can
  // not add a line or a command (SEC-1, TPA-1). stripControl stays as the outer net.
  return `${stripControl(L.map(logLine).join('\n'))}\n`;
}
