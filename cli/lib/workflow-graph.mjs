// The call graph of ceviora-workflows: which workflow calls which, and what a reusable workflow inherits from its callers
// (ADR-0028 section 2). It is the lower layer of workflow-rules.mjs, so it also holds the small parts that read values
// (triggers, the pull request head, an outsider's text, expressions, `inputs`): both layers need them, and the rules
// import this file, never the other way round. Pure functions over plain data (no I/O, no YAML library).

import { posix } from 'node:path';

export const asMap = v =>
  v && typeof v === 'object' && !Array.isArray(v) ? v : null;

export function triggersOf(on) {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on.filter(t => typeof t === 'string');
  const map = asMap(on);
  return map ? Object.keys(map) : [];
}

// These run in the context of the base repository, with secrets and a write token, whatever the pull request holds
export const PRIVILEGED = [
  'pull_request_target',
  'workflow_run',
  'issue_comment',
  'pull_request_review_comment',
];

// Every pattern is bounded ({0,n}, no unbounded nesting), so a hostile workflow cannot make the scan slow
const HEAD_REF = new RegExp(
  [
    'github\\.event\\.pull_request\\.(head\\.(sha|ref|repo)|merge_commit_sha)',
    'github\\.head_ref',
    '(refs/)?pull/.{0,200}/(merge|head)',
    'github\\.event\\.workflow_run\\.(head_(sha|branch|repository)|pull_requests)',
  ].join('|'),
  'i'
);

// Fields of an event an outsider writes. `commits.*`, `commits[0]` and `pages[0]` are all matched.
const IDX = '(\\s{0,20}\\[[^\\]]{0,20}\\]|\\.\\*)';
const UNTRUSTED = new RegExp(
  [
    'github\\.event\\.(issue|pull_request|discussion)\\.(title|body)\\b',
    'github\\.event\\.pull_request\\.head\\.(ref|label|repo\\.default_branch)\\b',
    'github\\.event\\.(comment|review|review_comment)\\.body\\b',
    `github\\.event\\.pages${IDX}?\\.page_name\\b`,
    `github\\.event\\.(commits${IDX}|head_commit)\\.(message|(author|committer)\\.(name|email))\\b`,
    'github\\.event\\.workflow_run\\.(head_branch|display_title|head_commit\\.(message|(author|committer)\\.(name|email)))\\b',
    `github\\.event\\.workflow_run\\.pull_requests${IDX}?\\.head\\.(ref|label)\\b`,
    'github\\.event\\.workflow_run\\.head_repository\\.default_branch\\b',
    'github\\.head_ref\\b',
    'toJSON\\(\\s*github\\.event\\b',
  ].join('|'),
  'i'
);

/**
 * The `${{ ... }}` expressions of a text, with their 0-based line. A loop of indexOf: one pass over the text, whatever
 * it holds (a regex with a lazy match took quadratic time on a text with many unclosed `${{`).
 */
export function expressionsOf(text, max = 5000) {
  return scanExpressions(text, max).found;
}

/**
 * The runner ends an expression at the first `}}` outside a string literal (`'...'`, `''` inside is a quote). When the
 * text up to the first `}}` leaves a literal open, the offset of the real end; -1 when it does not, -2 when the text
 * ends before the literal closes.
 */
function literalEnd(text, from, end) {
  let inString = false;
  for (let i = from; i < end; i++)
    if (text.charCodeAt(i) === 39) inString = !inString;
  if (!inString) return -1;
  for (let i = end; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 39) inString = !inString;
    else if (!inString && c === 125 && text.charCodeAt(i + 1) === 125) return i;
  }
  return -2;
}

/**
 * Adds to `found` the expression that starts at `start` read to its real end, when the cut at `end` leaves a literal open
 * (marked `whole`) and this range was not read to its real end already (`state.read`); `state.closes` turns false once such a reading ran to
 * the end of the text, and no more are tried.
 */
function pushLiteralReading(text, start, end, line, state, found) {
  if (!state.closes || start < state.read) return;
  const real = literalEnd(text, start + 3, end);
  if (real === -2) state.closes = false;
  else if (real >= 0) {
    found.push({ expr: text.slice(start + 3, real).trim(), line, whole: true });
    state.read = real + 2;
  }
}

/**
 * `expressionsOf`, and the offset where the scan stopped (what follows it was not read). `max` counts the cuts at the first
 * `}}` (as before); the readings to a real end are added to them.
 */
export function scanExpressions(text, max = 5000) {
  const found = [];
  const literals = { read: 0, closes: true };
  let from = 0;
  let line = 0;
  let cuts = 0;
  let nl = text.indexOf('\n');
  while (cuts < max) {
    const start = text.indexOf('${{', from);
    if (start < 0) break;
    const end = text.indexOf('}}', start + 3);
    if (end < 0) break;
    while (nl !== -1 && nl < start) {
      line++;
      nl = text.indexOf('\n', nl + 1);
    }
    found.push({ expr: text.slice(start + 3, end).trim(), line });
    cuts++;
    pushLiteralReading(text, start, end, line, literals, found);
    from = end + 2;
  }
  return { found, from };
}

const RANK = { ok: 0, unknown: 1, tainted: 2 };
export const worse = (a, b) => (RANK[b] > RANK[a] ? b : a);
const OK = { ref: 'ok', text: 'ok' };
const UNKNOWN = { ref: 'unknown', text: 'unknown' };
const joinState = (a, b) => ({
  ref: worse(a.ref, b.ref),
  text: worse(a.text, b.text),
});
const INPUT_REF =
  /\binputs(?:\.([A-Za-z_][\w-]*)|\[\s*['"]([\w-]+)['"]\s*\])/gi;

// `['name']` / `["name"]` read as `.name`, so the patterns above and the head / outsider patterns need one form only
const BRACKET_NAME =
  /\s{0,20}\[\s{0,20}(?:'([A-Za-z_][\w-]{0,99})'|"([A-Za-z_][\w-]{0,99})")\s{0,20}\]/g;

export const normalizeExpr = text =>
  text.includes('[')
    ? text.replace(BRACKET_NAME, (_, a, b) => `.${a ?? b}`)
    : text;
// a pattern is tried on the text as written and on the text with `['name']` read as `.name`: never below the dot form alone
export const namesHead = text => {
  if (HEAD_REF.test(text)) return true;
  const named = normalizeExpr(text);
  return named !== text && HEAD_REF.test(named);
};
export const isUntrusted = text => {
  if (UNTRUSTED.test(text)) return true;
  const named = normalizeExpr(text);
  return named !== text && UNTRUSTED.test(named);
};

/** The names a context (`inputs`, `env`) is read by in an expression, as written, and whether it is read without naming one. */
export function contextRefs(expr, re, anyRead) {
  const names = [];
  const rest = expr.replace(re, (_, a, b) => {
    names.push(a ?? b);
    return ' ';
  });
  return { names, dynamic: anyRead.test(rest) };
}

/** The inputs an expression reads: their lower-cased names, and whether it reads some without naming them. */
export function inputRefs(expr) {
  const { names, dynamic } = contextRefs(
    normalizeExpr(expr),
    INPUT_REF,
    /\binputs\b/i
  );
  return { names: names.map(n => n.toLowerCase()), dynamic };
}

// --- reusable workflows: a callee runs under the trigger of its caller (ADR-0028 section 2) ---------------------------
// `summaryOf` keeps what that needs of a parsed workflow; `reachable` carries triggers and secrets, then inputs, to a fixed point.

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const SOLE_INPUT = new RegExp(
  `^\\$\\{\\{\\s*${INPUT_REF.source}\\s*\\}\\}$`,
  'i'
);
// past these limits of one call, every input of the callee is at least unknown
const MAX_EXPR_WITHS = 50;
const MAX_NAME_CHARS = 100;
const MAX_REFS_PER_VALUE = 20;
export const MAX_EXPRESSIONS = 5000; // what `expressionsOf` reads of one value

/** The workflow file a `uses:` names, as `.github/workflows/x.yml` (`./` and `..` resolved); else null (`@ref`, other directory). */
export function localReusablePath(uses) {
  if (typeof uses !== 'string' || uses.length > 512) return null;
  if (!uses.startsWith('./') || uses.includes('${{')) return null;
  const path = posix.normalize(uses.slice(2));
  return WORKFLOW_FILE_RE.test(path) ? path : null;
}

// `owner/repo/.github/workflows/x.yml@ref`: the repository name is not an input of the check, so a call of this form is
// not an edge of the graph; when a file of the same path was read, the calling job is reported
const FULL_FORM_RE =
  /^[\w.-]{1,100}\/[\w.-]{1,100}\/([^@\s]{1,200})@[^\s]{1,300}$/;

/** The path (`.github/workflows/x.yml`) a `uses:` of the full form `owner/repo/<path>@ref` names, else null. */
export function fullFormPath(uses) {
  if (typeof uses !== 'string' || uses.length > 512) return null;
  const path = FULL_FORM_RE.exec(uses)?.[1];
  return path !== undefined && WORKFLOW_FILE_RE.test(path) ? path : null;
}

/**
 * One `with:` value or input default, read whole: `{ ref, text, deps }` (`deps`: the caller's inputs it reads, `'*'`:
 * not named). Literal ok (`ref` tainted if it names the head); expression unknown, or tainted if it names the head
 * (`ref`) / an outsider's text (`text`); mapping unknown; `${{ inputs.X }}` alone ok, depending on the caller's X.
 */
function classifyValue(value, memo) {
  if (typeof value !== 'string')
    return {
      ...(value !== null && typeof value === 'object' ? UNKNOWN : OK),
      deps: [],
    };
  // `memo` (one per workflow): a string that YAML aliases put in many calls is classified once; results are not changed
  let state = memo.get(value);
  if (state === undefined) memo.set(value, (state = classifyString(value)));
  return state;
}

function classifyString(value) {
  const lit = (state, deps = []) => ({ ...state, deps });
  if (!value.includes('${{'))
    return lit({ ref: namesHead(value) ? 'tainted' : 'ok', text: 'ok' });
  const sole = SOLE_INPUT.exec(value.trim());
  return sole
    ? lit(OK, [(sole[1] ?? sole[2]).toLowerCase()])
    : classifyExpression(value);
}

function classifyExpression(value) {
  const { found, from } = scanExpressions(value);
  const exprs = found.map(e => e.expr);
  const refs = exprs.map(inputRefs);
  const names = new Set(refs.flatMap(r => r.names));
  // too many references, or more expressions than are read: the rest cannot be followed (`'*'` keeps the taint)
  const over =
    names.size > MAX_REFS_PER_VALUE || found.length >= MAX_EXPRESSIONS;
  // what follows the last expression read is not parsed, but an outsider's text in it still counts (one linear scan)
  const unread = found.length >= MAX_EXPRESSIONS ? value.slice(from) : '';
  return {
    ref: namesHead(value) ? 'tainted' : 'unknown',
    text:
      exprs.some(e => isUntrusted(e)) || isUntrusted(unread)
        ? 'tainted'
        : 'unknown',
    deps: over || refs.some(r => r.dynamic) ? ['*'] : [...names],
    over,
  };
}

/** The `with:` entries of a call that carry something, and whether a limit was hit. */
function withsOf(body, memo) {
  const all = Object.entries(asMap(body.with) || {}).map(([name, value]) => ({
    name,
    expression: typeof value === 'string' && value.includes('${{'),
    ...classifyValue(value, memo),
  }));
  const over = e => e.name.length > MAX_NAME_CHARS || e.over;
  return {
    entries: all
      .filter(e => e.ref !== 'ok' || e.text !== 'ok' || e.deps.length > 0)
      .map(({ name, ref, text, deps }) => ({
        name: name.toLowerCase(),
        ref,
        text,
        deps,
      })),
    limited:
      all.some(over) || all.filter(e => e.expression).length > MAX_EXPR_WITHS,
  };
}

/** A job that calls a local workflow (`target` null when the reference names no workflow file), else null. */
function callOf(job, body, memo) {
  const uses = body?.uses;
  if (typeof uses !== 'string' || !uses.startsWith('./')) return null;
  const target = localReusablePath(uses);
  if (target === null && !/\.ya?ml(@|$)/i.test(uses)) return null;
  const secrets = asMap(body.secrets);
  const passes =
    body.secrets === 'inherit' || Object.keys(secrets ?? {}).length > 0;
  return { job, target, secrets: passes, ...withsOf(body, memo) };
}

/** The defaults of `on.workflow_call.inputs`, classified like a passed value (always merged). */
function defaultsOf(on, memo) {
  const inputs = asMap(asMap(asMap(on)?.workflow_call)?.inputs) || {};
  return Object.entries(inputs).map(([name, spec]) => {
    const c = classifyValue(asMap(spec)?.default, memo);
    // an input cannot be read in a default: what it names is unknown
    return { name: name.toLowerCase(), ...(c.deps.length > 0 ? UNKNOWN : c) };
  });
}

/** What the call graph needs of a parsed workflow. */
export function summaryOf(data) {
  const root = asMap(data);
  const triggers = triggersOf(root?.on);
  const jobs = Object.entries(asMap(root?.jobs) || {});
  const memo = new Map();
  return {
    own: triggers.filter(t => PRIVILEGED.includes(t)),
    callable: triggers.includes('workflow_call'),
    calls: jobs
      .map(([job, body]) => callOf(job, asMap(body), memo))
      .filter(Boolean),
    sameRepo: jobs
      .map(([job, body]) => ({ job, path: fullFormPath(asMap(body)?.uses) }))
      .filter(c => c.path !== null),
    defaults: defaultsOf(root?.on, memo),
  };
}

/** What a workflow runs with: its own privileged triggers, and what it inherited (`here`); secrets if privileged. */
const grants = (sum, here) => ({
  triggers: [...sum.own, ...(here?.triggers ?? [])],
  secrets: sum.own.length > 0 || here?.secrets === true,
});

/** Adds triggers and secrets to what `target` inherits; true when that changed something. */
function grow(state, target, from, triggers, secrets) {
  const at = state.get(target) ?? { triggers: new Set(), secrets: false, from };
  const before = at.triggers.size + Number(at.secrets);
  triggers.forEach(t => at.triggers.add(t));
  at.secrets ||= secrets;
  state.set(target, at);
  return at.triggers.size + Number(at.secrets) > before;
}

/** Stage 1: the privileged triggers and secrets each callable workflow inherits (passes over the graph until stable). */
function privilegedClosure(graph) {
  const state = new Map();
  for (let changed = true; changed;) {
    changed = false;
    for (const [path, sum] of graph) {
      const { triggers, secrets } = grants(sum, state.get(path));
      for (const call of sum.calls)
        if (triggers.length > 0 && graph.get(call.target)?.callable)
          changed =
            grow(state, call.target, path, triggers, call.secrets && secrets) ||
            changed;
    }
  }
  return state;
}

/** The `with:` entries of the calls made by the workflows that `calls` says to read, and the callees that hit a limit. */
function edgesOf(graph, calls) {
  const edges = [];
  const floors = new Set();
  for (const [from, sum] of graph) {
    if (!calls(from, sum)) continue;
    for (const call of sum.calls) {
      if (!graph.get(call.target)?.callable) continue;
      if (call.limited) floors.add(call.target);
      for (const e of call.entries) edges.push({ ...e, from, to: call.target });
    }
  }
  return { edges, floors };
}

/**
 * Stage 2: the inputs of each workflow that `scope` reads, over the edges whose caller it says to read (the privileged
 * scope, or every workflow for an outsider's text). Levels only go up (at most 4 times per workflow and input), and a level
 * that rose reaches only the edges that read it; a value reads at most 20 names (past that they collapse to `'*'`), so the
 * work is bounded by the entries times that.
 */
function inputLevels(graph, scope) {
  const { edges, floors } = edgesOf(graph, scope.calls);
  const levels = new Map();
  const watchers = new Map();
  const queue = [];
  const read = (path, dep) => {
    // only a workflow that `scope` reads is read (`edgesOf`); in the privileged scope, one that ran on its own privileged
    // trigger alone has no inputs
    if (!scope.reads(path)) return OK;
    const base = dep === '*' || floors.has(path) ? UNKNOWN : OK;
    return joinState(levels.get(path)?.get(dep) ?? OK, base);
  };
  const raise = (path, name, state) => {
    const at = levels.get(path) ?? levels.set(path, new Map()).get(path);
    for (const key of [name, '*']) {
      const old = at.get(key) ?? OK;
      const next = joinState(old, state);
      if (next.ref === old.ref && next.text === old.text) continue;
      at.set(key, next);
      queue.push([path, key]);
    }
  };
  const evaluate = (e, deps) =>
    raise(
      e.to,
      e.name,
      deps.reduce((acc, dep) => joinState(acc, read(e.from, dep)), e)
    );
  for (const e of edges)
    for (const dep of e.deps) {
      const key = `${e.from}\0${dep}`;
      (watchers.get(key) ?? watchers.set(key, []).get(key)).push(e);
    }
  for (const path of scope.seeds)
    for (const d of graph.get(path).defaults) raise(path, d.name, d);
  edges.forEach(e => evaluate(e, e.deps));
  // a level that went up reaches only the edges that read it
  for (let i = 0; i < queue.length; i++) {
    const [path, key] = queue[i];
    for (const e of watchers.get(`${path}\0${key}`) ?? []) evaluate(e, [key]);
  }
  return { levels, floors };
}

/** Stage 2 over the workflows that inherit privilege (a privileged caller passes every kind of value). */
const privilegedScope = priv => ({
  calls: (from, sum) => sum.own.length > 0 || priv.has(from),
  reads: path => priv.has(path),
  seeds: priv.keys(),
});

/**
 * Stage 2 again over every workflow, whatever its trigger: only an outsider's text (`text` tainted) is kept, so a callee
 * that no privileged workflow calls still reads what any caller passes of it. The defaults of every workflow are taken,
 * also of one that no workflow here calls (a reusable workflow is called from other repositories, and its defaults are
 * read with the caller's event). The same limits as the first pass hold.
 */
function outsiderInputs(graph) {
  const { levels } = inputLevels(graph, {
    calls: () => true,
    reads: () => true,
    seeds: graph.keys(),
  });
  const out = new Map();
  for (const [path, at] of levels)
    out.set(
      path,
      new Set([...at].filter(([, v]) => v.text === 'tainted').map(([k]) => k))
    );
  return out;
}

const NONE = new Set();
const noneOf = (...lists) => lists.every(l => (l.length ?? l.size) === 0);

/**
 * What each workflow inherits, for each path that inherits privilege, calls a file not in the graph, or receives an
 * outsider's text in an input (`outsider`): `{ triggers, secrets, from, inputs: Map<name, { ref, text }>, floor,
 * outsider: Set<name> (inputs an outsider's text reaches from any caller), unresolved: job ids, sameRepo: job ids }`.
 * Only a workflow with `workflow_call` inherits.
 */
export function reachable(graph) {
  const sorted = new Map(
    [...graph].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  const priv = privilegedClosure(sorted);
  const { levels, floors } = inputLevels(sorted, privilegedScope(priv));
  const outsiders = outsiderInputs(sorted);
  const out = new Map();
  for (const [path, sum] of sorted) {
    const at = priv.get(path);
    const unresolved = sum.calls
      .filter(c => !sorted.has(c.target))
      .map(c => c.job);
    const sameRepo = sum.sameRepo
      .filter(c => sorted.has(c.path))
      .map(c => c.job);
    const outsider = outsiders.get(path) ?? NONE;
    if (!at && noneOf(unresolved, sameRepo, outsider)) continue;
    out.set(path, {
      triggers: at ? [...at.triggers].sort() : [],
      secrets: at?.secrets === true,
      from: at?.from ?? null,
      inputs: levels.get(path) ?? new Map(),
      floor: floors.has(path),
      outsider,
      unresolved,
      sameRepo,
    });
  }
  return out;
}
