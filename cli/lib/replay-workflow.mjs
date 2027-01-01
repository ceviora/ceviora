// What a workflow file says about secrets, permissions and the actions it uses, per job, with local reusable workflows
// and composite actions resolved (`uses: ./.github/workflows/x.yml` with `secrets: inherit` or an explicit map;
// `uses: ./dir` and `uses: owner/repo@ref` whose action.yml is composite). Pure: the file contents come from the
// caller's `io`. Only secret NAMES are read (`secrets.X`); a value does not exist here. The YAML is parsed with the same
// strict parser as ceviora-workflows (parseWorkflow), which scripts/build-cli.mjs bundles with `yaml`.
//
// `io` is { workflow(path), localAction(dir), externalAction({repo, path, ref}) }. Each returns the file's text, null
// (it does not exist) or undefined (it was not collected). The collector runs the same analysis with an `io` that
// records what was asked for and undefined, and fetches it: what the card needs is what the analysis asks for.

import { parseWorkflow } from './workflow-audit.mjs';
import {
  MAX_REUSABLE_DEPTH,
  SHA40,
  WORKFLOW_PATH_BODY,
} from './replay-shared.mjs';
import {
  MAX_ACTION_DEPTH,
  MAX_ACTION_READS,
  OWNER,
  REPO_NAME,
  isSafeDir,
  isSafeRef,
  normalizeDir,
} from './replay-paths.mjs';

export const MAX_WORKFLOW_BYTES = 1024 * 1024;
/** Jobs expanded for one run, reusable workflows included. A chain of calls cannot make the analysis explode. */
export const MAX_EXPANDED_JOBS = 500;

const SECRET_DOT = /\bsecrets\.([A-Za-z_][A-Za-z0-9_-]*)/g;
const SECRET_INDEX =
  /\bsecrets\[\s*\\?['"]([A-Za-z_][A-Za-z0-9_-]*)\\?['"]\s*\]/g;
const SECRET_DYNAMIC = /toJSON\(\s*secrets\s*\)|\bsecrets\[\s*(?!\\?['"])/i;
const REUSABLE_PATH = new RegExp(`^${WORKFLOW_PATH_BODY}$`);

export const NODE_TOOLING = /\b(npm|npx|pnpm|yarn|node|bun|bunx)\b/;
/** Installs that do not come from the lockfile: the lockfile cannot say what they fetched. */
export const EXTERNAL_INSTALL = [
  /\b(npx|bunx)[ \t]+(?!--no-install)\S/,
  /\b(pnpm|yarn|bun)[ \t]+dlx\b/,
  /\bnpm[ \t]+exec\b/,
  /\b(npm|pnpm|yarn)[ \t]+(update|up|upgrade)\b/,
  /\b(npm|pnpm|yarn|bun)[ \t]+(i|install|add)[ \t]+(?:-\S+[ \t]+)*[@\w]/,
];
/** A script line longer than this is not scanned: a node tool in it runs somewhere that cannot be known. */
const MAX_LINE = 4096;
/** Directories (not the root) where node tools run, for one run's analysis; more than this and the rest is unknown. */
export const MAX_NODE_DIRS = 20;
const COMMAND_BREAKS = /&&|\|\||[;\n|()]/g;
const DIR_FLAGS = new Set(['--prefix', '--cwd', '--dir', '-C']);

export const normalizeSecretName = name => name.toUpperCase();

/** Classifies one `uses:` value. Anything that would become part of a URL is checked, or it is `dynamic`. */
export function classifyUses(value) {
  if (typeof value !== 'string' || value.includes('${{'))
    return { kind: 'dynamic' };
  if (value.startsWith('docker://')) return { kind: 'docker' };
  if (value.startsWith('./')) {
    const path = value.slice(2);
    if (REUSABLE_PATH.test(path)) return { kind: 'local-reusable', path };
    return { kind: 'local-action', dir: normalizeDir(path) };
  }
  const m = /^([^/@\s]+)\/([^/@\s]+)((?:\/[^@\s]*)?)@(\S+)$/.exec(value);
  if (!m) return { kind: 'dynamic' };
  const path = m[3].slice(1);
  const ok =
    OWNER.test(m[1]) &&
    REPO_NAME.test(m[2]) &&
    isSafeRef(m[4]) &&
    (path === '' || isSafeDir(path));
  if (!ok) return { kind: 'dynamic' };
  return {
    kind: path.startsWith('.github/workflows/')
      ? 'external-reusable'
      : 'action',
    repo: `${m[1]}/${m[2]}`.toLowerCase(),
    path,
    ref: m[4],
  };
}

function secretNames(value) {
  const text = JSON.stringify(value) ?? '';
  const names = new Set();
  for (const re of [SECRET_DOT, SECRET_INDEX])
    for (const m of text.matchAll(re)) names.add(normalizeSecretName(m[1]));
  return { names, dynamic: SECRET_DYNAMIC.test(text) };
}

function writePermissions(permissions) {
  if (permissions === 'write-all') return ['write-all'];
  if (permissions === null || typeof permissions !== 'object') return [];
  return Object.entries(permissions)
    .filter(([, level]) => level === 'write')
    .map(([scope]) => `${scope}: write`);
}

/** Stands for the environment of a job whose name the workflow computes. No environment can have this name. */
export const COMPUTED_ENVIRONMENT = '${{ ... }}';
const environmentOf = job => {
  const value = job?.environment;
  const env = value !== null && typeof value === 'object' ? value.name : value;
  if (env === undefined || env === null) return null;
  if (typeof env === 'object') return COMPUTED_ENVIRONMENT;
  const name = String(env); // YAML reads 2024 and true as a number and a boolean
  return name.includes('${{') ? COMPUTED_ENVIRONMENT : name;
};

function readYaml(text) {
  if (typeof text !== 'string' || text.length > MAX_WORKFLOW_BYTES) return null;
  try {
    const { data } = parseWorkflow(text);
    return data && typeof data === 'object' && !Array.isArray(data)
      ? data
      : null;
  } catch {
    return null;
  }
}

function readWorkflow(text) {
  const doc = readYaml(text);
  return doc?.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs)
    ? doc
    : null;
}

function newEntry(key, name) {
  return {
    key,
    name,
    environments: new Set(),
    writePermissions: new Set(),
    permissionsSpecified: false,
    secrets: new Set(),
    dynamicSecrets: false,
    uses: [],
    scripts: [],
    nodeDirs: new Set(), // directories (not the root) where a node tool runs: their lockfiles are read
    actionDirs: new Set(), // those of them that hold a local JavaScript / Docker action
    subdirNode: false, // a node tool runs in a directory that cannot be known (an expression, an absolute path)
    unresolved: new Set(),
  };
}

const quoted = value => value.replace(/^(["'])(.*)\1$/, '$2');
const joinDir = (base, rel) =>
  normalizeDir(base === '' ? rel : `${base}/${rel}`);

/**
 * A directory as a shell or a workflow writes it, relative to `base` ('' = the root; null = cannot be known):
 * the result is '' (the root), a safe relative directory, or null. A variable, an expression, `~`, an absolute path,
 * `..`, a flag or a second word cannot be followed: null.
 */
function resolveDir(base, value) {
  if (base === null || typeof value !== 'string') return null;
  const text = quoted(value.trim());
  if (text === '' || text === '-' || /[$`~\\]|^\/|(^|\/)\.\.(\/|$)/.test(text))
    return null;
  const rel = normalizeDir(text);
  return rel === null ? null : joinDir(base, rel);
}

/** The next directory after `cd <arg>` from `cwd` (null = unknown; a bare `cd` goes home). */
const afterCd = (cwd, arg) => (arg === undefined ? null : resolveDir(cwd, arg));

/** Where a node tool command runs: the current directory, moved by --prefix / --cwd / --dir / -C (null = unknown). */
function toolDir(cwd, command) {
  const tokens = command.split(/\s+/);
  let dir = cwd;
  for (let i = 0; i < tokens.length; i++) {
    const eq = /^(--prefix|--cwd|--dir)=(.*)$/.exec(tokens[i]);
    if (eq) dir = resolveDir(dir, eq[2]);
    else if (DIR_FLAGS.has(tokens[i])) dir = resolveDir(dir, tokens[++i]);
  }
  return dir;
}

const SHELL_KEYWORDS = /^(?:(?:then|do|else|elif|time|!|\{)[ \t]+)+/;
const MOVE_INSIDE = /(?:^|[\s;&|({])(?:cd|pushd|popd)(?:[\s;)]|$)/;

/**
 * The directories where a step runs a node tool: { dirs: Set (not the root), unknown: boolean }. The step starts in its
 * `working-directory` (step, job `defaults.run`, workflow `defaults.run`); each `cd` moves on from where the last one
 * left off, so `working-directory: a` then `cd b` is `a/b`. A form that cannot be joined (a variable, `..`, `pushd`,
 * `cd` inside a subshell followed by more commands, a line over MAX_LINE) is unknown, never guessed.
 */
function stepNodeDirs(step, job, top) {
  const found = { dirs: new Set(), unknown: false };
  const script = step?.run;
  if (typeof script !== 'string' || !NODE_TOOLING.test(script)) return found;
  const wd =
    step['working-directory'] ??
    job?.defaults?.run?.['working-directory'] ??
    top?.defaults?.run?.['working-directory'];
  let cwd = '';
  if (wd !== undefined)
    cwd =
      typeof wd === 'string'
        ? resolveDir('', wd.trim() === '' ? '.' : wd)
        : null;
  if (script.split('\n').some(line => line.length > MAX_LINE)) {
    found.unknown = true;
    return found;
  }
  let moved = false;
  let from = 0;
  const visit = (text, brk) => {
    let command = text.trim();
    // `then cd web`, `{ cd web; }`, `do cd`: a cd after a shell keyword may or may not run, so where the tool after it
    // runs is unknown. A cd / pushd / popd anywhere but at the start of a command is unknown too.
    const keyword = SHELL_KEYWORDS.exec(command);
    if (keyword) command = command.slice(keyword[0].length);
    const cd = /^cd(?:[ \t]+(.*))?$/.exec(command);
    if (
      (keyword && /^(cd|pushd|popd)\b/.test(command)) ||
      (!/^(cd|pushd|popd)\b/.test(command) && MOVE_INSIDE.test(command))
    ) {
      moved = true;
      cwd = null;
    } else if (cd) {
      moved = true;
      cwd = afterCd(cwd, cd[1]);
    } else if (/^(pushd|popd)\b/.test(command)) {
      moved = true;
      cwd = null;
    } else if (command !== '' && NODE_TOOLING.test(command)) {
      const dir = toolDir(cwd, command);
      if (dir === null) found.unknown = true;
      else if (dir !== '') found.dirs.add(dir);
    }
    if (brk === ')' && moved) cwd = null; // what follows a subshell may or may not be where the cd left us
  };
  for (const m of script.matchAll(COMMAND_BREAKS)) {
    visit(script.slice(from, m.index), m[0]);
    from = m.index + m[0].length;
  }
  visit(script.slice(from), '');
  return found;
}

/** Adds a directory to the entry within the per-run limit; past it, the entry's directories are unknown. */
function addDir(entry, ctx, dir) {
  if (!ctx.dirs.has(dir) && ctx.dirs.size >= MAX_NODE_DIRS) {
    entry.subdirNode = true;
    return;
  }
  ctx.dirs.add(dir);
  entry.nodeDirs.add(dir);
}

function addStep(entry, step, job, top, ctx) {
  if (step?.uses !== undefined) entry.uses.push(classifyUses(step.uses));
  if (typeof step?.run === 'string') entry.scripts.push(step.run);
  const { dirs, unknown } = stepNodeDirs(step, job, top);
  dirs.forEach(d => addDir(entry, ctx, d));
  if (unknown) entry.subdirNode = true;
}

function analyzeJob(key, job, top, ctx, trail) {
  const entry = newEntry(key, typeof job?.name === 'string' ? job.name : key);
  ctx.budget.jobs += 1;
  if (!job || typeof job !== 'object') return entry;
  const own = secretNames({ job, env: top.env });
  own.names.forEach(n => entry.secrets.add(n));
  entry.dynamicSecrets = own.dynamic;
  const env = environmentOf(job);
  if (env) entry.environments.add(env);
  const permissions = job.permissions ?? top.permissions;
  entry.permissionsSpecified = permissions !== undefined;
  writePermissions(permissions).forEach(p => entry.writePermissions.add(p));
  for (const step of Array.isArray(job.steps) ? job.steps : []) {
    addStep(entry, step, job, top, ctx);
  }
  for (const use of [...entry.uses]) expandAction(entry, use, ctx, []);
  if (job.uses === undefined) return entry;
  const target = classifyUses(job.uses);
  entry.uses.push(target);
  if (target.kind === 'dynamic') entry.unresolved.add('dynamic-uses');
  else if (target.kind === 'external-reusable') {
    entry.unresolved.add('external-reusable');
    if (job.secrets === 'inherit')
      entry.unresolved.add('external-reusable-inherits-secrets');
  } else if (target.kind === 'local-reusable')
    expandReusable(entry, job, target.path, ctx, trail);
  return entry;
}

function expandReusable(entry, job, path, ctx, trail) {
  if (trail.length >= MAX_REUSABLE_DEPTH || trail.includes(path)) {
    entry.unresolved.add(
      trail.includes(path) ? 'reusable-unresolved' : 'workflow-too-complex'
    );
    return;
  }
  if (!ctx.parsed.has(path)) {
    const text = ctx.io.workflow?.(path);
    ctx.parsed.set(
      path,
      typeof text === 'string' && text.length > MAX_WORKFLOW_BYTES
        ? 'too-large'
        : readWorkflow(text)
    );
  }
  const callee = ctx.parsed.get(path);
  if (callee === 'too-large')
    return void entry.unresolved.add('workflow-too-complex');
  if (!callee) return void entry.unresolved.add('reusable-unresolved');
  const children = Object.entries(callee.jobs);
  if (ctx.budget.jobs + children.length > MAX_EXPANDED_JOBS)
    return void entry.unresolved.add('workflow-too-complex');
  for (const [childKey, childJob] of children) {
    const child = analyzeJob(
      childKey,
      childJob,
      {
        env: callee.env,
        permissions: callee.permissions,
        defaults: callee.defaults,
      },
      ctx,
      [...trail, path]
    );
    entry.uses.push(...child.uses);
    entry.scripts.push(...child.scripts);
    child.nodeDirs.forEach(d => entry.nodeDirs.add(d));
    child.actionDirs.forEach(d => entry.actionDirs.add(d));
    if (child.subdirNode) entry.subdirNode = true;
    child.unresolved.forEach(u => entry.unresolved.add(u));
    child.environments.forEach(e => entry.environments.add(e));
    child.writePermissions.forEach(p => entry.writePermissions.add(p));
    // Only `secrets: inherit` hands the callee the repository's secrets under their own names. With an explicit map the
    // names inside the callee are its own inputs, and the values passed in are already named in this job.
    if (job.secrets === 'inherit') {
      child.secrets.forEach(s => entry.secrets.add(s));
      if (child.dynamicSecrets) entry.dynamicSecrets = true;
    }
  }
}

/**
 * Opens the action a step uses when its action.yml is composite, and adds its steps (`uses` and `run`) to the job.
 * JavaScript and Docker actions keep their code in a bundle or an image: that is not read (a permanent limit).
 * Depth and count are limited; a file that cannot be read or is over the limit leaves the use unresolved.
 */
function expandAction(entry, use, ctx, trail, mutable = false) {
  const external = use.kind === 'action';
  if (!external && use.kind !== 'local-action') return;
  const read = external ? ctx.io.externalAction : ctx.io.localAction;
  if (!read) return; // resolution is off: the caller decides what that means
  const reason = external
    ? 'external-action-not-opened'
    : 'local-action-not-opened';
  const id = external ? `${use.repo}/${use.path}@${use.ref}` : `./${use.dir}`;
  if (!external && use.dir === null) return void entry.unresolved.add(reason);
  if (trail.includes(id) || trail.length >= MAX_ACTION_DEPTH)
    return void entry.unresolved.add(reason);
  if (!ctx.actions.has(id)) {
    if (ctx.actions.size >= MAX_ACTION_READS)
      return void entry.unresolved.add(reason);
    const text = external ? read(use) : read(use.dir);
    ctx.actions.set(
      id,
      text === undefined || text === null ? null : readYaml(text)
    );
  }
  const doc = ctx.actions.get(id);
  if (!doc?.runs) return void entry.unresolved.add(reason);
  use.resolved = true;
  if (doc.runs.using !== 'composite') {
    // A local JavaScript or Docker action may carry a lockfile of its own: it is read like any directory's
    if (!external && use.dir) {
      addDir(entry, ctx, use.dir);
      entry.actionDirs.add(use.dir);
    }
    return;
  }
  // The ref of another repository's action is a tag or a branch unless it is a commit: what it is made of can change
  // after the run, and a pin inside it proves nothing
  const moving = mutable || (external && !SHA40.test(use.ref));
  if (external && !SHA40.test(use.ref))
    entry.unresolved.add('external-action-ref-mutable');
  const before = entry.uses.length;
  for (const step of Array.isArray(doc.runs.steps) ? doc.runs.steps : []) {
    addStep(entry, step, null, null, ctx);
  }
  for (const inner of entry.uses.slice(before)) {
    if (moving) inner.viaMutable = true;
    expandAction(entry, inner, ctx, [...trail, id], moving);
  }
}

/**
 * Per job of a workflow file: the secret names it uses (with the callee's, for `secrets: inherit`), whether it reads
 * them dynamically, its environments, its write permissions, every `uses` and `run` it contains (composite actions
 * and reusable workflows included), the directories where node tools run, and why it cannot be fully judged.
 * `io` is a function (the reusable-workflow resolver only) or { workflow, localAction, externalAction }.
 * Returns null when the file is not a workflow that can be parsed.
 */
export function analyzeWorkflow(text, io) {
  const doc = readWorkflow(text);
  if (!doc) return null;
  const ctx = {
    io: typeof io === 'function' ? { workflow: io } : io,
    parsed: new Map(),
    actions: new Map(),
    budget: { jobs: 0 },
    dirs: new Set(),
  };
  const top = {
    env: doc.env,
    permissions: doc.permissions,
    defaults: doc.defaults,
  };
  return Object.entries(doc.jobs).map(([key, job]) =>
    analyzeJob(key, job, top, ctx, [])
  );
}

/** The API jobs (by display name) that belong to a workflow job: `build`, `build (18)`, `caller / build`. */
export function apiJobsFor(entry, apiJobs) {
  const names = new Set([entry.key, entry.name]);
  return apiJobs.filter(j => {
    for (const n of names)
      if (
        j.name === n ||
        j.name.startsWith(`${n} (`) ||
        j.name.startsWith(`${n} / `)
      )
        return true;
    return false;
  });
}
