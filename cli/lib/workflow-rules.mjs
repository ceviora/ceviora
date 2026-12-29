// Rules of `ceviora-workflows`: static checks of a parsed GitHub Actions workflow. Pure functions over plain data
// (no I/O, no YAML library), so they are easy to test. The parsing, the files and the output are in workflow-audit.mjs.
//
// A finding: { rule, severity, job, step, line, detail } (job / step are null for workflow level). Everything that comes
// from the YAML is untrusted text; it is only ever put into `detail`, and the output layer sanitizes it.

import {
  MAX_EXPRESSIONS,
  PRIVILEGED,
  asMap,
  contextRefs,
  expressionsOf,
  inputRefs,
  isUntrusted,
  localReusablePath,
  namesHead,
  normalizeExpr,
  reachable,
  scanExpressions,
  summaryOf,
  triggersOf,
  worse,
} from './workflow-graph.mjs';
import {
  commandParts,
  commandsOf,
  ENV_VALUE_LETTERS,
  EXEC_VALUE_LETTERS,
  INSTALL_MANAGERS,
  joinContinuations,
  prefixCommandsOf,
  quotedCommandsOf,
  quoteAfter,
  substitutionCommandsOf,
  WRAPPERS,
} from './workflow-shell.mjs';

export { expressionsOf, localReusablePath, reachable, summaryOf, triggersOf };
export { commandsOf };

export const SEVERITIES = ['low', 'medium', 'high', 'critical'];

/**
 * The version of these rules. Raise it whenever a rule changes what it finds: the GitHub App checks a repository again
 * when it changes, and the findings first seen under a new version are not reported as new (ADR-0028 sections 2, 4).
 */
export const WORKFLOW_RULES_VERSION = '2026-12-27.1';

export const RULES = {
  'pwn-request': {
    severity: 'critical',
    title: 'Pull request code is checked out in a privileged workflow',
    description:
      'A workflow triggered by pull_request_target, workflow_run, issue_comment or pull_request_review_comment runs ' +
      'with write permissions and secrets. Checking out the head of the pull request there (or running a script ' +
      'from an artifact of a pull request run) lets the author of the pull request run code with those rights. ' +
      'A ref that cannot be traced statically (an env or step output) is reported as medium.',
    fix:
      'Do not check out the pull request head in these workflows. Run untrusted code in a pull_request workflow, and ' +
      'pass results to a privileged workflow as an artifact that is only read as data, never run.',
  },
  'unpinned-action': {
    severity: 'high',
    title: 'Action is not pinned to a full commit SHA',
    description:
      'A tag or a branch can be moved to new code by whoever controls the action repository (or an attacker who got ' +
      'into it), and the workflow runs that code at the next trigger. actions/* and github/* are rated medium.',
    fix: 'Pin the action to the full 40 character commit SHA and keep the tag in a comment (Dependabot can update it).',
  },
  permissions: {
    severity: 'medium', // write-all is rated high
    title: 'Workflow token permissions are not restricted',
    description:
      'Without a permissions key the GITHUB_TOKEN gets the default permissions of the repository or organization, ' +
      'which can be read and write. write-all grants every scope.',
    fix: 'Set `permissions: {}` or `contents: read` at the top level, and grant write scopes per job where needed.',
  },
  'script-injection': {
    severity: 'high',
    title: 'Untrusted value is expanded into a script',
    description:
      'A ${{ }} expression is replaced by its value before the shell runs, so a title, branch name or message that ' +
      'contains shell syntax is run as code.',
    fix:
      'Pass the value through an environment variable (env: TITLE: ${{ ... }}) and use "$TITLE" in the script. ' +
      'In actions/github-script use process.env instead of an expression in the script.',
  },
  'secrets-exposure': {
    severity: 'high',
    title: 'Secrets are passed on too broadly',
    description:
      '`secrets: inherit` gives a called workflow every secret of the caller. In a pull_request_target workflow, ' +
      'secrets placed in env are visible to every step that runs, including code from the pull request.',
    fix: 'Pass only the secrets that are needed, by name, and only to the steps that need them.',
  },
  'checkout-credentials': {
    severity: 'low',
    title: 'actions/checkout keeps the token in .git/config',
    description:
      'Without persist-credentials: false the token stays on disk for the rest of the job, where every later step ' +
      '(and every action) can read it. In pull_request_target workflows this is rated high.',
    fix: 'Add `persist-credentials: false` to the checkout step.',
  },
  'self-hosted-runner': {
    severity: 'high',
    title: 'Self-hosted runner',
    description:
      'In a public repository anyone can open a pull request whose workflow runs on your machine, and a self-hosted ' +
      'runner keeps its state between jobs. Without --public the repository visibility is unknown, so this is medium.',
    fix: 'Use GitHub-hosted runners for public repositories, or ephemeral runners in an isolated network.',
  },
  'pr-target-cache': {
    severity: 'medium',
    title: 'Cache used in a pull_request_target workflow',
    description:
      'A cache written by code from a pull request can be restored by a privileged workflow (cache poisoning).',
    fix: 'Do not use actions/cache or setup-* caching in pull_request_target workflows.',
  },
  'install-scripts': {
    severity: 'medium',
    title: 'Dependencies are installed with lifecycle scripts enabled',
    description:
      'npm (and yarn classic) run the install scripts of every dependency, so one compromised package runs code in ' +
      'the job. pnpm 10 and later do not run them by default and are not reported.',
    fix: 'Use `npm ci --ignore-scripts` (then run the scripts you need explicitly), or pnpm 10.',
  },
  'npmrc-token': {
    severity: 'high',
    title: 'Plain text token in the npm / yarn configuration',
    description:
      'A registry token is written in a file that is committed. Anyone with read access to the repository can use it.',
    fix: 'Revoke the token, and read it from an environment variable instead (_authToken=${NPM_TOKEN}).',
  },
};

const asStr = v => (typeof v === 'string' ? v : null);

const HEAD_CHECKOUT_IN_SCRIPT = new RegExp(
  [
    'gh\\s+pr\\s+checkout',
    'git\\s+(fetch|checkout|switch|pull)\\b[^\\n]{0,500}(refs/)?pull/',
    'git\\s+(fetch|checkout|switch|pull)\\b[^\\n]{0,500}(head\\.sha|head\\.ref|head_ref)',
  ].join('|'),
  'i'
);

/** A script that checks out the pull request head (as written, and with `['name']` read as `.name`). */
function checksOutHead(run) {
  if (HEAD_CHECKOUT_IN_SCRIPT.test(run)) return true;
  const named = normalizeExpr(run);
  return named !== run && HEAD_CHECKOUT_IN_SCRIPT.test(named);
}

const isOff = v => v === false || String(v).toLowerCase() === 'false';

/** `actions/cache`, or a `setup-*` action with its cache on (setup-go caches unless it is turned off). */
function usesCache(step, uses) {
  if (/^actions\/cache(\/|@|$)/i.test(uses)) return true;
  if (!/\/setup-[\w-]+(@|$)/i.test(uses)) return false;
  const input = withValues(step, 'cache');
  return /^actions\/setup-go(@|$)/i.test(uses)
    ? !(namesInput(step.with, 'cache') && input.every(isOff))
    : input.some(v => !isOff(v) && String(v) !== '');
}

const SECRET_REF =
  /\bsecrets(?:\.(?!GITHUB_TOKEN\b)\w|\[)|\btoJSON\(\s*secrets\s*\)/i;

function steps(job) {
  const list = Array.isArray(job.steps) ? job.steps : [];
  return list
    .map((step, index) => ({ step: asMap(step), index }))
    .filter(s => s.step);
}

const keyIndexes = new WeakMap();
// the runner reads an input as INPUT_<name with spaces as `_`, upper case>
// one character at a time (as the runner's `u_toupper`): a character whose upper case is longer (`ﬆ` is `ST`) and the dotless
// `ı` stay as they are, so they never fold into the name of a safe input; `ſ` is `S`
const upperOf = c => {
  const upper = c.toUpperCase();
  return upper.length === c.length && c !== '\u0131' ? upper : c;
};
const ASCII_ONLY = /^[\x00-\x7f]*$/;
const FOLD_SHORT = 64;
const FOLD_CACHE_CHARS = 2_000_000;
const foldCache = new Map();
let foldCacheChars = 0;
/**
 * The folded form of a key. A short ASCII key folds in one native pass; any other key (a long one, or one with a character
 * the runner folds one at a time) is looked up by its own text first and folded once per key text, the memory bounded by the
 * characters it holds.
 */
function foldKey(key) {
  if (key.length <= FOLD_SHORT && ASCII_ONLY.test(key))
    return key.replace(/ /g, '_').toUpperCase();
  let folded = foldCache.get(key);
  if (folded === undefined) {
    const spaced = key.replace(/ /g, '_');
    folded = ASCII_ONLY.test(spaced)
      ? spaced.toUpperCase()
      : Array.from(spaced, upperOf).join('');
    if (foldCacheChars + key.length > FOLD_CACHE_CHARS) {
      foldCache.clear();
      foldCacheChars = 0;
    }
    foldCache.set(key, folded);
    foldCacheChars += key.length;
  }
  return folded;
}
/** The keys of a mapping by folded name (`Map<folded name, keys>`), built once per mapping: an alias costs nothing. */
function keyIndex(map) {
  let index = keyIndexes.get(map);
  if (!index) {
    index = new Map();
    for (const key of Object.keys(map)) {
      const folded = foldKey(key);
      if (!index.has(folded)) index.set(folded, []);
      index.get(folded).push(key);
    }
    keyIndexes.set(map, index);
  }
  return index;
}
/** The keys of `map` that are the name `name`, whatever their case (none when `map` is not a mapping). */
const keysNamed = (map, name) =>
  asMap(map) ? (keyIndex(map).get(foldKey(name)) ?? []) : [];

/**
 * True when a key of `map` is the name `name` up to the case of ASCII letters. The runner keeps the inputs in a dictionary that
 * does not fold `ſ` or `ı`, so a key that is the name only by those folds is another input, and the default of the action is
 * added after it and wins: a safe value is accepted only for a key like this.
 */
const namesInput = (map, name) =>
  keysNamed(map, name).some(
    k => /^[\x20-\x7e]+$/.test(k) && k.toLowerCase() === name
  );

const NPM_IGNORE_SCRIPTS = 'npm_config_ignore_scripts';
const npmConfigName = k => k.slice(11).replace(/_/g, '-').toLowerCase();
const NPM_IGNORE_NAME = npmConfigName(NPM_IGNORE_SCRIPTS);
const npmSpellingCache = new WeakMap();
/**
 * The keys of `env` that npm reads as `npm_config_ignore_scripts` (it turns the `_` after `npm_config_` into `-` and lower-cases
 * the rest; spaces are not folded), as `[key, set to true / 1, is the name itself]`: one scan per mapping.
 */
function npmSpellings(env) {
  if (!asMap(env)) return [];
  let found = npmSpellingCache.get(env);
  if (!found) {
    found = [];
    for (const k of Object.keys(env))
      if (
        k.length === NPM_IGNORE_SCRIPTS.length &&
        /^npm_config_/i.test(k) &&
        npmConfigName(k) === NPM_IGNORE_NAME
      )
        found.push([
          k,
          ['true', '1'].includes(String(env[k]).toLowerCase()),
          k.toLowerCase() === NPM_IGNORE_SCRIPTS,
        ]);
    npmSpellingCache.set(env, found);
  }
  return found;
}

/** The scope outside the workflow: it sets nothing. */
const NO_NPM_LAYER = {
  parent: null,
  own: new Map(),
  falses: 0,
  exacts: 0,
  opaque: false,
};

/** What the layers up to `layer` set of one spelling: the innermost layer that has it. */
function layerValue(layer, k) {
  for (let l = layer; l; l = l.parent) {
    const v = l.own.get(k);
    if (v !== undefined) return v;
  }
  return undefined;
}

/**
 * The counts that `env` changes of `parent` (the outer scopes): a spelling that is not true / 1 and a spelling that is the name
 * itself, the inner scope winning for the same spelling and every other spelling kept. Only the spellings of `env` are visited:
 * the outer scopes are never copied.
 */
function npmDelta(parent, env) {
  let falses = parent.falses;
  let exacts = parent.exacts;
  const own = new Map();
  for (const [k, on, isName] of npmSpellings(env)) {
    own.set(k, on);
    const old = layerValue(parent, k);
    if (old === undefined) {
      if (isName) exacts++;
      if (!on) falses++;
    } else if (old !== on) falses += old ? 1 : -1;
  }
  return { own, falses, exacts };
}

/**
 * A scope that sets `npm_config_ignore_scripts` on top of `parent` (the layer of the scope outside it, `NO_NPM_LAYER` for the workflow):
 * built once per workflow and once per job. A scope whose `env` is an expression sets nothing that can be read.
 */
function npmLayer(parent, env) {
  const { own, falses, exacts } = npmDelta(parent, env);
  return {
    parent,
    own,
    falses,
    exacts,
    opaque: parent.opaque || isOpaqueEnv(env),
  };
}

/**
 * True when every spelling of the variable that the scopes set is true / 1 (a later one may be what npm reads), the name itself
 * being one of them: `layer` is the outer scopes and `env` the step's own, which is added without copying `layer`. An `env`
 * that is an expression (of the step or the job) leaves it unread.
 */
function ignoreScriptsSet(layer, env) {
  if (layer.opaque || isOpaqueEnv(env)) return false;
  const { falses, exacts } = npmDelta(layer, env);
  return exacts > 0 && falses === 0;
}

/** True when no spelling of the variable that the scopes set (and `env`, the step's own) is off, and no env is an expression. */
function noOffSpelling(layer, env) {
  return (
    !layer.opaque && !isOpaqueEnv(env) && npmDelta(layer, env).falses === 0
  );
}

// the package managers whose installs the rule reads, one judge each (the judges are function declarations, hoisted);
// `installFacts` keeps only their commands
// with each, the flags that take the next word as their value (`npm --prefix web ci`, `pnpm -C web i`, `yarn --cwd web`;
// pnpm's `-w` / `--workspace` take none: `--workspace-root`) and the flags known to take none (a subcommand after one is the
// subcommand: `npm -s run ci` runs a script), kept in one entry so that a manager cannot lack them
// (their names, `INSTALL_MANAGERS`, are in workflow-shell.mjs: the judges must cover the same names; tests/unit/cli/workflow-install-managers.test.ts checks it)
const INSTALL_JUDGES = {
  npm: {
    judge: ({ sub, flag }) => npmInstallWithScripts(sub, flag),
    valueFlags:
      /^(?:--(?:prefix|workspace|registry|cache|loglevel|userconfig|globalconfig|omit|include|tag|before)|-[Cw])$/,
    booleanFlags:
      /^(?:-[sqdgDSOEByfr]|-dd|-ddd|-ws|--(?:silent|quiet|json|verbose|offline|prefer-offline|production|if-present|workspaces|ws|global|force|yes|dry-run|legacy-peer-deps|no-[\w-]+))$/,
  },
  yarn: {
    judge: ({ rest, sub, repo, flag }) =>
      yarnInstallWithScripts(rest, sub, { repo, flag }),
    valueFlags:
      /^--(?:cwd|cache-folder|modules-folder|mutex|network-timeout|network-concurrency|registry)$/,
    booleanFlags:
      /^(?:-[sS]|--(?:silent|quiet|json|verbose|offline|prefer-offline|production|frozen-lockfile|pure-lockfile|non-interactive|ignore-engines|force|no-[\w-]+))$/,
  },
  pnpm: {
    judge: ({ sub, setupMajor, repo, flag }) =>
      pnpmInstallWithScripts(sub, { setupMajor, repo, flag }),
    valueFlags:
      /^(?:--(?:dir|filter|registry|store-dir|reporter|loglevel|lockfile-dir|virtual-store-dir|modules-dir|cache-dir|global-dir|state-dir)|-[CF])$/,
    booleanFlags:
      /^(?:-[srw]|--(?:silent|quiet|json|verbose|offline|prefer-offline|production|recursive|workspace-root|workspace|frozen-lockfile|if-present|force|no-[\w-]+))$/,
  },
};
// the names of the judges, for the test that they are the names of `INSTALL_MANAGERS` (both ways)
export const INSTALL_JUDGE_NAMES = Object.keys(INSTALL_JUDGES);
const NPM_INSTALL = new Set([
  'ci',
  'install',
  'i',
  'add',
  'install-test',
  'it',
  'clean-install',
  'ic',
  'isntall',
]);
const hasIgnoreScripts = tokens =>
  tokens.some(t => /^--ignore-scripts(=(true|1))?$/.test(t));

/** Major version of a pnpm version string: "10.13.1", "^9", "10", "latest" (current major) */
export function pnpmMajor(version) {
  if (version === undefined || version === null) return null;
  const text = String(version).trim();
  if (/^(latest|next)/i.test(text)) return 10;
  const m = /(\d+)/.exec(text);
  return m ? Number(m[1]) : null;
}

/** The pnpm major of a job: the lowest of the spellings of `version` of every `pnpm/action-setup` step that can be read (and of package.json when one cannot), else null. */
function pnpmSetupMajor(jobSteps, repo) {
  const all = [];
  for (const { step } of jobSteps) {
    if (!/^pnpm\/action-setup(@|$)/i.test(asStr(step.uses) || '')) continue;
    const versions = withValues(step, 'version');
    if (versions.length === 0) continue;
    all.push(...versions.map(pnpmMajor));
    // only a key that is `version` up to ASCII case is the input the runner reads; another spelling leaves the default
    if (!namesInput(step.with, 'version')) all.push(null);
  }
  const majors = all.filter(m => m !== null);
  // a spelling that cannot be read (an expression, empty) may be any version: the one of package.json is a candidate too
  const manifest = packageManagerVersion(repo.packageManager, 'pnpm');
  if (majors.length < all.length && manifest !== null) majors.push(manifest);
  return majors.length > 0 ? Math.min(...majors) : null;
}

function packageManagerVersion(packageManager, name) {
  const m = new RegExp(`^${name}@(\\d+)`).exec(packageManager || '');
  return m ? Number(m[1]) : null;
}

const MAX_DETAILS = 10;

function makeAdd(file) {
  const findings = new Map();
  const add = (rule, severity, { job = null, step = null, line, detail }) => {
    // steps are identified by their index in the job, never by their (free text) name
    const keyParts = [rule, file, job ?? '-', String(step ?? '-')];
    const key = keyParts.join(':');
    const existing = findings.get(key);
    if (existing) {
      if (SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(existing.severity))
        existing.severity = severity;
      if (
        detail &&
        existing.details.length < MAX_DETAILS &&
        !existing.details.includes(detail)
      )
        existing.details.push(detail);
      return;
    }
    findings.set(key, {
      keyParts,
      rule,
      severity,
      job,
      step,
      line,
      details: detail ? [detail] : [],
    });
  };
  return { findings, add };
}

function checkUses(add, value, where) {
  const u = parseUses(value);
  if (u.kind !== 'remote' || u.pinned) return;
  const severity =
    u.owner === 'actions' || u.owner === 'github' ? 'medium' : 'high';
  add('unpinned-action', severity, {
    ...where,
    detail: `${truncate(value)} is not pinned to a commit SHA`,
  });
}

/** The values of the input `name` of a step's `with:`, whatever the case of the key: more than one when two spellings are set. */
const withValues = (step, name) =>
  keysNamed(step.with, name).map(key => step.with[key]);

/** The scripts of an `actions/github-script` step, one per spelling of `script` that is a string: `[{ text, key }]`. */
function githubScriptsOf(step) {
  const uses = asStr(step.uses);
  if (!uses || !/^actions\/github-script(@|$)/i.test(uses)) return [];
  return keysNamed(step.with, 'script')
    .filter(k => typeof step.with[k] === 'string' && step.with[k] !== '')
    .map(key => ({ text: step.with[key], key }));
}

/** The scripts of a step (`run:` and the script of `actions/github-script`) as `[kind, text, path]`. */
function scriptsOf(step, stepPath) {
  const scripts = [];
  if (asStr(step.run)) scripts.push(['run', step.run, [...stepPath, 'run']]);
  for (const { text, key } of githubScriptsOf(step))
    scripts.push(['github-script', text, [...stepPath, 'with', key]]);
  return scripts;
}

/** What one expression of a script is: an outsider's text, unknown (cannot be followed), or ok. `scope`: what callers pass. */
function scriptLevel(expr, scope) {
  const named = normalizeExpr(expr);
  if (isUntrusted(expr)) return 'tainted';
  const open = opaqueRead(named) ? 'unknown' : 'ok';
  // an input of a workflow that a privileged caller calls: what its callers pass decides
  return worse(open, inputsRead(expr, scope, 'text'));
}

/** The level of an expression with what an `env.NAME` that it reads is set to (followed through the scopes like a checkout ref). */
const withEnv = (level, envLevel, expr) =>
  level === 'tainted' || !envLevel ? level : worse(level, envLevel(expr));

function checkScript(ctx, [kind, text, path]) {
  const { add, base, loc, locInfo, judge, envLevel } = ctx;
  const { found, from } = scanExpressions(text);
  for (const { expr, line } of found) {
    const level = withEnv(judge.scriptLevel(expr), envLevel, expr);
    if (level === 'ok') continue;
    add('script-injection', level === 'tainted' ? 'high' : 'medium', {
      ...base,
      line: loc(path) + (locInfo?.isLiteral(path) ? 1 + line : 0),
      detail: `\${{ ${truncate(expr)} }} in ${kind}`,
    });
  }
  // past the expressions that are read, an outsider's text still counts
  if (found.length >= MAX_EXPRESSIONS) {
    const rest = text.slice(from);
    if (judge.isUntrusted(rest))
      add('script-injection', 'high', {
        ...base,
        line: loc(path),
        detail: `an outsider's text after the first ${MAX_EXPRESSIONS} expressions in ${kind}`,
      });
    else if (rest.includes('${{'))
      add('script-injection', 'medium', {
        ...base,
        line: loc(path),
        detail: `expressions that were not read after the first ${MAX_EXPRESSIONS} expressions in ${kind}`,
      });
  }
}

/** Checks that do not depend on the trigger, shared by workflow steps and composite action steps. */
function commonStepChecks({
  add,
  step,
  stepPath,
  base,
  loc,
  locInfo,
  judge,
  envLevel,
}) {
  const uses = asStr(step.uses);
  if (uses) checkUses(add, uses, { ...base, line: loc([...stepPath, 'uses']) });
  for (const script of scriptsOf(step, stepPath))
    checkScript({ add, base, loc, locInfo, judge, envLevel }, script);
}

const ENV_REF = /(?<![.\w-])env\.([A-Za-z_][\w-]*)/gi;
const ENV_ANY = /(?<![.\w-])env\b/i;
const STEP_REF = /(?<![.\w-])(?:steps|needs)\b/i;
const MATRIX_REF = /(?<![.\w-])matrix\b/i;
// a subscript of `github` / `github.event` that is not a literal name (checked after `normalizeExpr`)
const OPAQUE_INDEX = /(?<![.\w-])github\s{0,20}(?:\.\s{0,20}event\s{0,20})?\[/i;
// whitespace around a `.` is read by GitHub but not by the patterns above: not normalized, so the expression is unknown
const SPACED_DOT = /\s\.|\.\s/;
// an expression that reads `github` ...
const GITHUB_READ = /(?<![.\w-])github\b/i;
// ... with a subscript that is neither a literal name (already read as `.name`) nor an integer (`0`, `'0'`)
const NON_INTEGER_INDEX =
  /\[(?!\s{0,20}(?:\d{1,20}|'\d{1,20}'|"\d{1,20}")\s{0,20}\])/;
// ... or a `.*` outside `commits` / `pages` (the patterns of an outsider's text read those), or `github` alone (no property
// follows), or a property / subscript of a function result (`fromJSON(toJSON(github)).event`)
const OBJECT_FILTER = /(?<!\b(?:commits|pages))\.\s{0,20}\*/i;
const BARE_GITHUB = /(?<![.\w-])github(?![\w-])(?!\s{0,20}[.[])/i;
const RESULT_MEMBER = /\)\s{0,20}[.[]/;
// a string literal (`'github/docs'`, with `''` inside) reads nothing: it is emptied before `.*` and a bare `github` are looked for
const LITERAL = /'(?:[^']|''){0,2000}'/g;
/** An expression with its string literals emptied; as written when a quote is left over (a literal longer than the limit). */
const withoutLiterals = named => {
  const emptied = named.includes("'") ? named.replace(LITERAL, "''") : named;
  return emptied.replace(/''/g, '').includes("'") ? named : emptied;
};
const readsGithubOpaquely = named => {
  if (!GITHUB_READ.test(named)) return false;
  const code = withoutLiterals(named);
  return (
    (named.includes('[') && NON_INTEGER_INDEX.test(named)) ||
    OBJECT_FILTER.test(code) ||
    BARE_GITHUB.test(code) ||
    RESULT_MEMBER.test(named)
  );
};
// a property or subscript of a function result in an expression that reads `env` (`fromJSON(env.J).head`): it reads inside an
// env value, which is not followed
const readsEnvResult = named =>
  ENV_ANY.test(named) && RESULT_MEMBER.test(named);
/** An expression that reads a context in a form that is not followed (checked after `normalizeExpr`): the verdict is at least unknown. */
const opaqueRead = named =>
  OPAQUE_INDEX.test(named) ||
  SPACED_DOT.test(named) ||
  readsGithubOpaquely(named) ||
  readsEnvResult(named);

/**
 * What is decided of a string once for one workflow: whether it names the head or an outsider's text, and what a value
 * reads (`valueFacts`). A YAML alias puts one large value in many places, and it is read once, not once per place.
 */
function makeJudge(view, outsider) {
  const scope = { view, outsider };
  const caches = {
    envReads: new Map(),
    script: new Map(),
    checkout: new Map(),
    install: new Map(),
    githubEnv: new Map(),
  };
  const once = (cache, key, decide) => {
    let verdict = cache.get(key);
    if (verdict === undefined) cache.set(key, (verdict = decide(key)));
    return verdict;
  };
  // per kind of trace (`KINDS`): what a string says by itself, and what a value reads, each decided once
  const kinds = {};
  for (const [kind, taints] of Object.entries(KINDS)) {
    const says = new Map();
    const facts = new Map();
    kinds[kind] = {
      taints: text => once(says, text, taints),
      factsOf: raw => once(facts, raw, r => valueFacts(r, scope, kind)),
    };
  }
  return {
    kinds,
    isUntrusted: kinds.text.taints,
    checksOutHead: run => once(caches.checkout, run, checksOutHead),
    installFacts: run => once(caches.install, run, installFacts),
    namesGithubEnv: run => once(caches.githubEnv, run, namesGithubEnv),
    scriptLevel: expr => once(caches.script, expr, e => scriptLevel(e, scope)),
    envReadsOf: expr => once(caches.envReads, expr, envReads),
  };
}

// What the callers of a workflow pass, per input, in two levels (`ref`: the pull request head, `text`: an outsider's
// text), each ok < unknown < tainted; `'*'` is the worst of them (an input that is not named). `inherited`: see `reachable`.
function inputsVerdict(expr, inherited, kind) {
  const floor = inherited.floor ? 'unknown' : 'ok';
  const at = name => worse(floor, inherited.inputs.get(name)?.[kind] ?? 'ok');
  const { names, dynamic } = inputRefs(expr);
  let result = dynamic ? worse('unknown', at('*')) : 'ok';
  for (const name of names) result = worse(result, at(name));
  return result;
}

// An outsider's text that any caller passes (`inherited.outsider`: the inputs it reaches, `'*'` when any): tainted when the
// expression names one, or reads inputs without naming them (`toJSON(inputs)`)
function outsiderVerdict(expr, outsider) {
  const { names, dynamic } = inputRefs(expr);
  return (dynamic && outsider.has('*')) || names.some(n => outsider.has(n))
    ? 'tainted'
    : 'ok';
}

/** What the `inputs` an expression reads are: what a privileged caller passes (`scope.view`), and for `text` an outsider's text that any caller passes (`scope.outsider`). */
function inputsRead(expr, { view, outsider }, kind) {
  if (!/\binputs\b/i.test(expr)) return 'ok';
  const level = view ? inputsVerdict(expr, view, kind) : 'ok';
  return kind === 'text' && outsider
    ? worse(level, outsiderVerdict(expr, outsider))
    : level;
}

// env names of one value that are followed: the expressions cut at the first `}}` and the readings to a real end each keep
// their first 50 (so at most 100 are followed), and the level is `unknown` when the two sets together hold more than 50
const MAX_TRACE_NAMES = 50;
// what a trace looks for: `ref` the pull request head (a checkout), `text` an outsider's text (a script)
const KINDS = { ref: namesHead, text: isUntrusted };
/** Adds names to `seen`, which holds at most one past the limit. */
const addNames = (seen, names) => {
  for (const n of names) if (seen.size <= MAX_TRACE_NAMES) seen.add(n);
};
const MAX_MATRIX_NODES = 1000;
const isOpaqueEnv = env => env !== undefined && env !== null && !asMap(env);
const hasOwn = (map, key) => Object.prototype.hasOwnProperty.call(map, key);
const isScalarValue = v =>
  v === null || ['string', 'number', 'boolean'].includes(typeof v);

/** What a job's `strategy.matrix` can hold: tainted if a string `taints` (names the head, or is an outsider's text), unknown if one has an expression (or it is large). */
function matrixLevel(matrix, taints, exprLevel = null) {
  let nodes = 0;
  let level = 'ok';
  // an expression of a value is at least unknown; for a script (`exprLevel`), what it reads (an input an outsider's text
  // reaches) can make it tainted
  const read = v => {
    let at = 'unknown';
    if (exprLevel)
      for (const { expr } of scanExpressions(v).found)
        at = worse(at, exprLevel(expr));
    return at;
  };
  const walk = (v, depth) => {
    if (level === 'tainted') return;
    if (++nodes > MAX_MATRIX_NODES || depth > 10) {
      level = worse(level, 'unknown');
    } else if (typeof v === 'string') {
      if (taints(v)) level = 'tainted';
      else if (v.includes('${{')) level = worse(level, read(v));
    } else if (v !== null && typeof v === 'object') {
      for (const child of Object.values(v)) walk(child, depth + 1);
    }
  };
  walk(matrix, 0);
  return level;
}

/** What one expression of a value reads, added to `facts` (`seen`: the env names so far, at most one past the limit). */
function readExpression(expr, facts, seen, scope, kind) {
  const refs = contextRefs(expr, ENV_REF, ENV_ANY);
  addNames(seen, refs.names);
  if (refs.dynamic || opaqueRead(expr))
    facts.level = worse(facts.level, 'unknown');
  facts.steps ||= STEP_REF.test(expr);
  facts.matrix ||= MATRIX_REF.test(expr);
  facts.level = worse(facts.level, inputsRead(expr, scope, kind));
}

/** One scan of one value: what it says by itself, and what it reads (`kind`: the head `ref`, or an outsider's `text`). */
function valueFacts(raw, scope, kind) {
  const value = normalizeExpr(raw);
  if (KINDS[kind](raw)) return { level: 'tainted', names: [] };
  const exprs = expressionsOf(value, 50);
  const facts = {
    level: exprs.length >= 50 ? 'unknown' : 'ok', // not read to the end
    names: [],
    steps: false,
    matrix: false,
  };
  // two limits: the names of the expressions cut at the first `}}` (as main reads them) and the names of the readings to a
  // real end each keep their first 50, so neither takes the limit of the other; unknown when the two together are over 50
  const cut = new Set();
  const whole = new Set();
  for (const e of exprs)
    readExpression(e.expr, facts, e.whole ? whole : cut, scope, kind);
  const all = new Set([...cut, ...whole]);
  if (all.size > MAX_TRACE_NAMES) facts.level = worse(facts.level, 'unknown');
  facts.names = [
    ...new Set([
      ...[...cut].slice(0, MAX_TRACE_NAMES),
      ...[...whole].slice(0, MAX_TRACE_NAMES),
    ]),
  ];
  return facts;
}

/** The env names one expression of a script reads (at most 50 are followed), and `unknown` when it reads env without naming one. */
function envReads(expr) {
  const refs = contextRefs(normalizeExpr(expr), ENV_REF, ENV_ANY);
  const seen = new Set();
  addNames(seen, refs.names);
  const over = seen.size > MAX_TRACE_NAMES;
  return {
    level: refs.dynamic || over ? 'unknown' : 'ok',
    names: [...seen].slice(0, MAX_TRACE_NAMES),
  };
}

/** The first scope from `from` that has `name` in this spelling (-1: none), and whether another spelling of it exists. */
function spellings(scopes, name, from) {
  let at = -1;
  let other = false;
  for (let i = from; i < scopes.length; i++) {
    const count = keysNamed(scopes[i], name).length;
    const own = count > 0 && hasOwn(scopes[i], name);
    if (own && at < 0) at = i;
    if (count > Number(own)) other = true;
  }
  return { at, other };
}

// the file `$GITHUB_ENV` by name (`$env:GITHUB_ENV`, `%GITHUB_ENV%` too: any case) or as the expression `github.env` (`github['env']` too)
const GITHUB_ENV_WRITE =
  /GITHUB_ENV|\bgithub\s{0,20}(?:\.\s{0,20}env\b|\[\s{0,20}(?:'env'|"env")\s{0,20}\])/i;
/**
 * Whether a text names a file such as `$GITHUB_ENV`: as it is, or, when it has a line continuation, as bash reads it
 * (`$GITHUB_\` and a newline and `ENV`)
 */
const namesFile = (pattern, text) =>
  pattern.test(text) ||
  (/\\\r?\n/.test(text) && pattern.test(joinContinuations(text)));
const namesGithubEnv = text => namesFile(GITHUB_ENV_WRITE, text);
/**
 * Whether a step may write `$GITHUB_ENV`: a `run` that names it, or a `github-script` (its script is not read). A script file
 * that a `run` calls, and an action (composite, docker) that writes it are not seen: actions other than `github-script` are not read.
 * The one place this is decided (the guard of `npm_config_ignore_scripts` and the traces of a job); a `run` is read once per
 * workflow (`makeJudge`).
 */
const mayWriteGithubEnv = (step, judge) =>
  judge.namesGithubEnv(asStr(step.run) ?? '') ||
  githubScriptsOf(step).length > 0;

/**
 * The steps of a job in order: once one may have written `$GITHUB_ENV` (a `run` that names it, or a `github-script`, whose
 * script is not read), what it wrote wins over the env of the scopes, so `npm_config_ignore_scripts` in an env is not read
 * (from that step on, its own env included).
 */
function githubEnvGuard(judge) {
  let written = false;
  let named = false; // a step that may write it names `ignore-scripts` (it may have written `false`)
  return {
    see(step) {
      const writes = mayWriteGithubEnv(step, judge);
      written ||= writes;
      if (writes && !named)
        named = [joinContinuations(asStr(step.run) ?? '')]
          .concat(githubScriptsOf(step).map(g => g.text))
          .some(t => IGNORE_SCRIPTS_NAME.test(t));
    },
    ignoresScripts: (layer, env) => !written && ignoreScriptsSet(layer, env),
    // `npm config set ignore-scripts true` is below an env of `false` and a `false` that an earlier step may have written
    configSetCounts: (layer, env) => !named && noOffSpelling(layer, env),
  };
}

/** What a script adds to the two states: the head in the outputs, and the level of `$GITHUB_ENV` (`namesHead` is asked only where it is read). */
function afterScript(run, outputs, written, namesHead, env) {
  const out = namesFile(/GITHUB_OUTPUT/, run);
  return {
    outputs: outputs || (out && namesHead(run)),
    written:
      env && written !== 'tainted'
        ? worse(written, namesHead(run) ? 'tainted' : 'unknown')
        : written,
  };
}

/**
 * What a `actions/github-script` step adds: its script is not read, so it may write `$GITHUB_ENV` and its outputs
 * (`core.exportVariable`, `core.setOutput`). The head in the script is tainted; otherwise the level is at least unknown.
 */
function afterGithubScript(script, outputs, written, namesHead) {
  const head = namesHead(script);
  return {
    outputs: outputs || head,
    written: written === 'tainted' ? written : head ? 'tainted' : 'unknown',
  };
}

/**
 * The trace of the head for the checkouts of one job (`kind` `text`: of an outsider's text, for the scripts of a job). Every value is
 * scanned once, every (scope, name) resolved once per state.
 */
function jobTracer({ job, root, judge, kind }) {
  const { taints, factsOf: factsFor } = judge.kinds[kind];
  const { env: jobEnv, strategy } = job;
  // a `strategy` that is an expression may hold any matrix: it is read as the matrix (an expression is unknown)
  const matrix = asMap(strategy) ? strategy.matrix : strategy;
  const rootEnv = root.env;
  const outer = [null, asMap(jobEnv), asMap(rootEnv)];
  // an `env:` that is defined but is not a mapping (an expression) may define any name
  const opaque = [false, isOpaqueEnv(jobEnv), isOpaqueEnv(rootEnv)];
  const memo = new Map();
  const stepMemo = new Map(); // the names of the env of one step, resolved once for its expressions
  // an expression read in an env mapping (a YAML alias puts one mapping in many steps), decided once per state
  let exprMemo = new WeakMap();
  const NO_ENV = {};
  const OPAQUE_ENV = {};
  let stepAt = null;
  let outputs = false; // an earlier step wrote the head to its outputs
  let written = 'ok'; // what an earlier step may have written to $GITHUB_ENV
  let matrixResult = null;

  // a value that is not a scalar (a mapping, a sequence) is read as the text it becomes, and is at least unknown
  const NOT_READ = { level: 'unknown', names: [], steps: false, matrix: false };
  const factsOf = (map, key) => {
    const v = map[key];
    if (isScalarValue(v)) return factsFor(String(v));
    let text;
    try {
      text = String(v);
    } catch {
      return NOT_READ; // a mapping whose `toString` is not a function
    }
    const facts = factsFor(text);
    return { ...facts, level: worse(facts.level, 'unknown') };
  };
  // what the job's matrix holds, decided once (for a script, the expressions of its values are read as a script reads them)
  const matrixOf = () =>
    (matrixResult ??= matrixLevel(
      matrix,
      taints,
      kind === 'text'
        ? e => worse(judge.scriptLevel(e), needsOf(root, judge)(e).needs)
        : null
    ));
  const follow = (facts, from, stepEnv, stepOpaque = false) => {
    let result = facts.level;
    if (result === 'tainted') return result;
    if (facts.steps) result = worse(result, outputs ? 'tainted' : 'unknown');
    if (facts.matrix) result = worse(result, matrixOf());
    for (const name of facts.names) {
      if (result === 'tainted') break;
      result = worse(
        result,
        from === 0 ? atStep(name, stepEnv, stepOpaque) : atJob(name, from)
      );
    }
    return result;
  };
  // job and workflow env, which $GITHUB_ENV overrides
  const atJob = (name, from) => {
    // no scope is left outside: nothing to look up or remember
    if (from >= outer.length) return worse(written, 'unknown');
    const key = from + '\0' + name;
    let result = memo.get(key);
    if (result !== undefined) return result;
    result = written;
    const { at, other } = spellings(outer, name, from);
    if (at >= 0)
      result = worse(result, follow(factsOf(outer[at], name), at + 1));
    // the name is resolved through a scope that is not a mapping before the one that holds it
    if (at < 0 || other || opaque.slice(from, at).some(Boolean))
      result = worse(result, 'unknown');
    memo.set(key, result);
    return result;
  };
  // the env of the step itself: its own spelling wins there, and $GITHUB_ENV does not override it
  const atStep = (name, stepEnv, stepOpaque) => {
    const count = keysNamed(stepEnv, name).length;
    if (count > 0 && hasOwn(stepEnv, name))
      return worse(
        count > 1 ? 'unknown' : 'ok',
        follow(factsOf(stepEnv, name), 1)
      );
    return worse(count > 0 || stepOpaque ? 'unknown' : 'ok', atJob(name, 1));
  };
  // one name read from a step: a name the step does not set is the job's (already remembered), so only the names the step sets are
  // kept per step
  const nameInStep = (name, env, stepOpaque) => {
    if (!stepOpaque && keysNamed(env, name).length === 0) return atJob(name, 1);
    let level = stepMemo.get(name);
    if (level === undefined)
      stepMemo.set(name, (level = atStep(name, env, stepOpaque)));
    return level;
  };
  // a step that runs before the next checkout: it may write to its outputs or to $GITHUB_ENV
  const ran = step => {
    const run = asStr(step.run);
    const scripts = githubScriptsOf(step).map(x => x.text);
    const script = scripts.length > 0 ? scripts.join('\n') : null;
    if (!run && script === null) return;
    const after = run ? afterScript : afterGithubScript;
    const next = after(
      run || script,
      outputs,
      written,
      taints,
      mayWriteGithubEnv(step, judge)
    );
    if (next.outputs !== outputs || next.written !== written) {
      memo.clear();
      stepMemo.clear();
      exprMemo = new WeakMap();
    }
    ({ outputs, written } = next);
  };
  let fed = 0;
  return {
    /** The steps of the job before `index` have run: what they wrote is known to the next checkout. */
    catchUp(jobSteps, index) {
      for (; fed < jobSteps.length && jobSteps[fed].index < index; fed++)
        ran(jobSteps[fed].step);
    },
    /** The env names one expression of a script reads, resolved from this step on (`reads`: `envReads`). */
    traceEnv(reads, stepEnv, index) {
      if (stepAt !== index) {
        stepMemo.clear();
        stepAt = index;
      }
      const env = asMap(stepEnv);
      const stepOpaque = isOpaqueEnv(stepEnv);
      const key = env ?? (stepOpaque ? OPAQUE_ENV : NO_ENV);
      let seen = exprMemo.get(key);
      if (!seen) exprMemo.set(key, (seen = new Map()));
      let result = seen.get(reads);
      if (result === undefined) {
        result = reads.level;
        for (const name of reads.names) {
          if (result === 'tainted') break;
          result = worse(result, nameInStep(name, env, stepOpaque));
        }
        seen.set(reads, result);
      }
      return result;
    },
    /** What the job's matrix holds, for an expression of a script that reads `matrix` directly. */
    matrix: matrixOf,
    /** The values of one checkout, read together: the worst of their own levels, and each name they read resolved once. */
    trace(texts, stepEnv) {
      const all = texts.map(t => factsFor(t));
      const facts = {
        level: all.map(f => f.level).reduce(worse, 'ok'),
        steps: all.some(f => f.steps),
        matrix: all.some(f => f.matrix),
        names: [...new Set(all.flatMap(f => f.names))],
      };
      return follow(facts, 0, asMap(stepEnv), isOpaqueEnv(stepEnv));
    },
  };
}

// the inputs an outsider's text reaches from any caller (`reachable().outsider`), when the workflow inherits anything
const outsiderOf = inherited => inherited?.outsider;

/** The triggers a workflow runs under (its own and the privileged ones it inherits) and what the checks need of them. */
function triggerContext(root, inherited) {
  const own = triggersOf(root.on);
  const inheritedPrivileged = inherited?.triggers ?? [];
  const triggers = [...new Set([...own, ...inheritedPrivileged])];
  const privilegedTriggers = triggers.filter(t => PRIVILEGED.includes(t));
  const callee = inheritedPrivileged.length > 0;
  const via = callee
    ? ` (inherited from ${truncate(String(inherited.from))})`
    : '';
  return {
    triggers,
    privilegedTriggers,
    // secrets exist in a callee only when its own trigger is privileged or a privileged caller passes them
    secretsPrivileged:
      own.some(t => PRIVILEGED.includes(t)) || (callee && inherited.secrets),
    trigText: `${privilegedTriggers.join(' / ')} workflow${via}`,
    view: callee ? inherited : null,
    outsider: outsiderOf(inherited),
  };
}

/** A privileged trigger, or a callee of one: what a job check needs of the workflow around it. */
function workflowContext({
  add,
  root,
  loc,
  locInfo,
  options,
  repo,
  inherited,
}) {
  const {
    triggers,
    privilegedTriggers,
    secretsPrivileged,
    trigText,
    view,
    outsider,
  } = triggerContext(root, inherited);
  return {
    add,
    root,
    loc,
    locInfo,
    options,
    repo,
    secretsPrivileged,
    trigText,
    privileged: privilegedTriggers.length > 0,
    prTarget: triggers.includes('pull_request_target'),
    workflowRun: triggers.includes('workflow_run'),
    judge: makeJudge(view, outsider),
    topPermissions: root.permissions,
    // what the workflow sets of `npm_config_ignore_scripts`, once: a job adds its own spellings on top
    rootIgnoreScripts: npmLayer(NO_NPM_LAYER, root.env),
    // the jobs a caller could not follow, as sets (asked once per job)
    unresolved: new Set(inherited?.unresolved ?? []),
    sameRepo: new Set(inherited?.sameRepo ?? []),
  };
}

/** The rules of the workflow itself (not of a job): the top-level permissions and the env. */
function checkWorkflowLevel(ctx) {
  const { add, root, loc, secretsPrivileged, trigText } = ctx;
  // --- permissions (workflow level) -----------------------------------------------------------------------------
  if (ctx.topPermissions === 'write-all') {
    add('permissions', 'high', {
      line: loc(['permissions']),
      detail: 'permissions: write-all at the top level',
    });
  }

  // --- env of the workflow (privileged triggers) --------------------------------------------------------------
  if (secretsPrivileged && secretNames(root.env).length) {
    add('secrets-exposure', 'high', {
      line: loc(['env']),
      detail: `secrets in workflow env (${secretNames(root.env).join(', ')}) in a ${trigText}`,
    });
  }
}

/** A local reusable workflow that was not read, and a file of this repository called by its full form. */
function checkJobReusable(ctx, jobId, job) {
  const { add, loc, trigText } = ctx;
  const kinds = [
    [
      ctx.unresolved,
      'the local reusable workflow',
      'is not a workflow file that was read: could not verify it is safe in a',
    ],
    [
      ctx.sameRepo,
      'the reusable workflow',
      'is a file of this repository called by its full form: it is not followed, could not verify it is safe in a',
    ],
  ];
  for (const [jobs, what, why] of kinds)
    if (jobs.has(jobId))
      add('pwn-request', 'medium', {
        job: jobId,
        line: loc(['jobs', jobId, 'uses']),
        detail: `${what} ${truncate(String(job.uses))} ${why} ${trigText}`,
      });
}

/** permissions, `uses` pinning and `secrets: inherit` of a job. */
function checkJobPermissionsAndUses(ctx, jobId, job, jobPath) {
  const { add, loc } = ctx;
  // --- permissions (job level) ---------------------------------------------------------------------------------
  if (job.permissions === 'write-all') {
    add('permissions', 'high', {
      job: jobId,
      line: loc([...jobPath, 'permissions']),
      detail: 'permissions: write-all',
    });
  } else if (
    ctx.topPermissions === undefined &&
    job.permissions === undefined
  ) {
    add('permissions', 'medium', {
      job: jobId,
      line: loc(jobPath),
      detail: 'neither the workflow nor the job sets permissions',
    });
  }

  // --- reusable workflow call: pinning and `secrets: inherit` --------------------------------------------------------
  if (typeof job.uses === 'string')
    checkUses(add, job.uses, {
      job: jobId,
      line: loc([...jobPath, 'uses']),
    });
  if (job.secrets === 'inherit') {
    add('secrets-exposure', 'high', {
      job: jobId,
      line: loc([...jobPath, 'secrets']),
      detail: 'secrets: inherit',
    });
  }
}

/** self-hosted runners and the env of the job. */
function checkJobRunnerAndEnv(ctx, jobId, job, jobPath) {
  const { add, loc, options, trigText } = ctx;
  // --- self-hosted ----------------------------------------------------------------------------------------------
  const runner = selfHostedKind(job);
  if (runner === 'self-hosted') {
    add('self-hosted-runner', options.public ? 'high' : 'medium', {
      job: jobId,
      line: loc([...jobPath, 'runs-on']),
      detail: options.public
        ? 'self-hosted runner in a public repository'
        : 'self-hosted runner (repository visibility unknown, use --public)',
    });
  } else if (runner === 'group') {
    add('self-hosted-runner', 'medium', {
      job: jobId,
      line: loc([...jobPath, 'runs-on']),
      detail:
        'runner group (it can hold self-hosted runners, check which machines it has)',
    });
  }

  // --- env of the job (privileged triggers) ---------------------------------------------------------------------
  if (ctx.secretsPrivileged && secretNames(job.env).length) {
    add('secrets-exposure', 'high', {
      job: jobId,
      line: loc([...jobPath, 'env']),
      detail: `secrets in job env (${secretNames(job.env).join(', ')}) in a ${trigText}`,
    });
  }
}

/** The checkout of the pull request head, by `actions/checkout` and by a script. */
function checkPwnRequest(ctx, sc, step, isCheckout) {
  const { add, loc, judge, trigText } = ctx;
  const { jobSteps, tracer, stepPath, at } = sc;
  if (isCheckout) {
    const refs = withValues(step, 'ref');
    const repos = withValues(step, 'repository');
    const values = [...refs, ...repos].map(String);
    const refText = values.join(' ').trim();
    tracer.catchUp(jobSteps, sc.index);
    // each value is read on its own (a large value shared by an alias is read once), then the values are traced
    // together; an input set in two spellings is unknown
    const traced = tracer.trace(values, step.env);
    const verdict =
      refs.length > 1 || repos.length > 1 ? worse(traced, 'unknown') : traced;
    if (verdict === 'tainted') {
      add(
        'pwn-request',
        'critical',
        at({
          line: loc([...stepPath, 'with']),
          detail: `actions/checkout of the pull request head in a ${trigText} (ref: ${truncate(refText)})`,
        })
      );
    } else if (verdict === 'unknown') {
      add(
        'pwn-request',
        'medium',
        at({
          line: loc([...stepPath, 'with']),
          detail: `the ref of this checkout (${truncate(refText)}) comes from an env or a step output that cannot be traced: could not verify that it is not the pull request head`,
        })
      );
    }
  }
  if (asStr(step.run) && judge.checksOutHead(step.run)) {
    add(
      'pwn-request',
      'critical',
      at({
        line: loc([...stepPath, 'run']),
        detail: `a script checks out the pull request head in a ${trigText}`,
      })
    );
  }
}

/** An artifact of a pull request run is untrusted data: running a script from it runs the author's code. */
function checkDownloadedArtifact(ctx, sc, step, uses) {
  const { state, stepPath, at } = sc;
  if (
    uses &&
    /download-artifact/i.test(uses) &&
    ['run-id', 'run_id', 'workflow', 'workflow_conclusion'].some(
      k => withValues(step, k).length > 0
    )
  ) {
    state.downloadedArtifact = true;
  } else if (
    state.downloadedArtifact &&
    !state.downloadReported &&
    asStr(step.run)
  ) {
    state.downloadReported = true;
    ctx.add(
      'pwn-request',
      'high',
      at({
        line: ctx.loc([...stepPath, 'run']),
        detail:
          'a script runs after an artifact of the triggering run was downloaded (the artifact comes from the pull request, treat it as data)',
      })
    );
  }
}

function checkCheckoutCredentials(ctx, sc, step) {
  const persist = withValues(step, 'persist-credentials');
  if (!(namesInput(step.with, 'persist-credentials') && persist.every(isOff))) {
    ctx.add(
      'checkout-credentials',
      ctx.prTarget ? 'high' : 'low',
      sc.at({
        line: ctx.loc([...sc.stepPath, 'uses']),
        detail: 'persist-credentials is not false',
      })
    );
  }
}

/** Secrets in the env and the inputs of a step (privileged triggers). */
function checkStepSecrets(ctx, sc, step) {
  const { add, loc, trigText } = ctx;
  const inEnv = secretNames(step.env);
  if (inEnv.length) {
    add(
      'secrets-exposure',
      'high',
      sc.at({
        line: loc([...sc.stepPath, 'env']),
        detail: `secrets in step env (${inEnv.join(', ')}) in a ${trigText}`,
      })
    );
  }
  const inWith = secretNames(step.with);
  if (inWith.length) {
    add(
      'secrets-exposure',
      'high',
      sc.at({
        line: loc([...sc.stepPath, 'with']),
        detail: `secrets passed as step inputs (${inWith.join(', ')}) in a ${trigText}`,
      })
    );
  }
}

// any spelling of the setting a script or an env can carry (npm reads `_` and `-` the same, in any case)
// npm expands a long flag that is cut short (`--no-ignore-script`, `--ignore-scr=false`), so the name is read to `ignore[-_]scr`
const IGNORE_SCRIPTS_NAME = /ignore[-_]scr/i;
const IGNORE_SCRIPTS_NAMES = /ignore[-_]scr/gi;
// the setting is read as stopped by a config set only when it is the first line of the script (not after `false &&`, in an
// `if`, `&`, a heredoc or a string that spans lines, or with `sudo` or `HOME=` in front: the raw line is read, not the commands)
// Blank and comment lines are skipped; bash splits words only at spaces and tabs (not at a no-break space), so only those count.
const CONFIG_SET_LINE =
  /^[ \t]*npm[ \t]+config[ \t]+set[ \t]+ignore-scripts[ \t]+true[ \t]*$/;
const firstLineIsConfigSet = run => {
  const first = run
    .split(/\r?\n/)
    .find(line => !/^[ \t]*$/.test(line) && !/^[ \t]*#/.test(line));
  return first !== undefined && CONFIG_SET_LINE.test(first);
};
// a script that points npm at another config file (`userconfig`), may move `HOME` (where npm reads `.npmrc`: the word `HOME`
// other than a read of `$HOME` / `${HOME…}`, so `HOME+=`, `printf -v HOME` and `$env:HOME =` count; `${HOME:=…}` and an
// assignment of `USERPROFILE` too), or runs a package manager as another user (`HOME` and the config differ) is not trusted to
// have the env or `config set` in effect
const USERCONFIG_NAME = /userconfig/i;
const HOME_WORD = /(?<![\w$]|\$\{)HOME\b/;
const HOME_SET = /\$\{HOME:?=|\bUSERPROFILE[ \t]*=(?!=)/i;
// the user is switched for an install when, in one command (split as `commandsOf` does), `sudo` or `doas` is followed by a
// package manager, a shell or a heredoc (`sudo bash <<EOF`, `sudo bash x.sh`), or `su` / `runuser` (which start a shell) is
// there; `sudo apt-get install …`, `sudo ln -s` or `| sudo tee` alone do not move the config of a later `npm ci`
const WORD_L = '(?<![\\w.$-])';
const WORD_R = '(?![\\w./-])';
// the commands that switch the user, by what they do: `runs` the command after them (a `WRAPPERS` key of
// workflow-shell.mjs, which reads their options), or starts a `shell`
export const USER_SWITCHES = {
  sudo: 'runs',
  su: 'shell',
  doas: 'runs',
  runuser: 'shell',
};
const switchNames = kind =>
  Object.keys(USER_SWITCHES)
    .filter(name => kind === undefined || USER_SWITCHES[name] === kind)
    .join('|');
const ANY_SWITCH = new RegExp(`${WORD_L}(?:${switchNames()})${WORD_R}`);
const STARTS_SHELL = new RegExp(
  `${WORD_L}(?:${switchNames('shell')})${WORD_R}`
);
const RUNS_COMMAND = new RegExp(
  `${WORD_L}(?:${switchNames('runs')})${WORD_R}(.*)$`,
  's'
);
const UNDER_SWITCH = new RegExp(
  `${WORD_L}(?:${INSTALL_MANAGERS.join('|')})${WORD_R}|(?<![\\w.-])(?:bash|sh|zsh|dash|ksh|ash|fish|pwsh)(?![\\w.-])|(?<!<)<<(?!<)`
);
// a package manager spelled as its script or a variable that names it: `node …/npm/bin/npm-cli.js`, `npm.cmd`, `${NPM:-npm}`,
// `$PNPM_BIN`
const SPELLED_MANAGER =
  /(?:npm|pnpm|yarn)(?:-cli)?\.(?:c?js|cmd|exe)(?![\w.-])|\$\{?(?:npm|pnpm|yarn)(?:_bin|_path|_cmd)?(?!\w)|:-(?:npm|pnpm|yarn)\}/i;
// the text after a user switch or a launcher starts an install there: a package manager, a shell or a heredoc
const startsInstallIn = rest =>
  UNDER_SWITCH.test(rest) || SPELLED_MANAGER.test(rest);
// (the quick check is on the script with its continuations removed: `su\` and a newline and `do` is `sudo`)
const switchesInstallUser = run => {
  if (!ANY_SWITCH.test(joinContinuations(run))) return false;
  for (const part of commandParts(run)) {
    if (STARTS_SHELL.test(part)) return true;
    const m = RUNS_COMMAND.exec(part);
    if (m !== null && startsInstallIn(m[1])) return true;
  }
  return false;
};
// a command that a launcher runs elsewhere (a container, another host, a new root) gets no env of the job: `docker` /
// `podman` / `docker compose` / `docker-compose` with `run` or `exec`, `kubectl exec`, `ssh`, `chroot`, followed in the same
// command by a package manager, a shell or a heredoc. The env setting is not read as stopping it (the step is read as
// touched). Each word is read once: the first place a command starts under a launcher is found, and the rest after it is
// read once (a later launcher's rest is a part of it).
const RUN_OR_EXEC = /^(?:run|exec)$/;
const LAUNCHERS = {
  docker: RUN_OR_EXEC,
  podman: RUN_OR_EXEC,
  'docker-compose': RUN_OR_EXEC,
  kubectl: /^exec$/,
  ssh: null,
  chroot: null,
};
const LAUNCH_FRONT = /^(?:(?:[A-Za-z_]\w*=)?"?(?:\$\(|`)|[^\s()]*\))+/;
const ANY_LAUNCHER = new RegExp(
  `${WORD_L}(?:${Object.keys(LAUNCHERS).join('|')})${WORD_R}`
);
/**
 * The words of each command of a script (split as `commandParts` splits it), or none when a quick check of the names that
 * matter fails on the script with its continuations removed and its quotes and backslashes taken out (`"e"nv`, `\\docker`)
 */
// (a generator: the words of a part are made only when the scan comes to it, and a scan that has found what it looks
// for stops there)
function* wordsOfParts(script, names) {
  if (!names.test(joinContinuations(script).replace(/["'\\]/g, ''))) return;
  for (const part of commandParts(script)) yield part.trim().split(/\s+/);
}
// where a command starts under a launcher in the words of one command (-1: none)
function launchStart(words) {
  // the verbs of the launchers seen in front, each kept once (a few patterns: `LAUNCHERS`), so a word is tested
  // against a few at most: `docker --context $(kubectl …) run`
  const verbs = new Set();
  for (let i = 0; i < words.length; i++) {
    for (const v of verbs) if (v.test(words[i])) return i + 1;
    // (a launcher behind `$(`, a backquote or a case label is named too: `X=$(ssh host npm ci)`, `"$(ssh …`,
    // `a)ssh h npm ci`; an assignment whose value is a name, as in `GIT_SSH_COMMAND="ssh -i key"`, is no launcher)
    const name = commandName(words[i].replace(LAUNCH_FRONT, ''));
    if (!Object.hasOwn(LAUNCHERS, name)) continue;
    if (LAUNCHERS[name] === null) return i + 1;
    verbs.add(LAUNCHERS[name]);
  }
  return -1;
}
const launchesElsewhere = run => {
  for (const words of wordsOfParts(run, ANY_LAUNCHER)) {
    const at = launchStart(words);
    if (at >= 0 && startsInstallIn(words.slice(at).join(' '))) return true;
  }
  return false;
};
// `env -i`, `env -`, `env --ignore-environment` (or a unique start of it) and `exec -c` run a command without the
// environment: an env setting does not reach it
const ENV_CLEARS = new RegExp(`^-[^-${ENV_VALUE_LETTERS}]*i`);
const EXEC_CLEARS = new RegExp(`^-[^-${EXEC_VALUE_LETTERS}]*c`);
const CLEARS_ENV = {
  env: t =>
    t === '-' ||
    (t.length >= 10 && '--ignore-environment'.startsWith(t)) ||
    ENV_CLEARS.test(t),
  exec: t => EXEC_CLEARS.test(t),
};
const NAMES_CLEARS_ENV = new RegExp(
  `(?:${Object.keys(CLEARS_ENV).join('|')})(?![\\w.-])`
);
// the command name as the shell runs it: `\\env`, `'env'`, `"e"nv`, `/usr/bin/env`, `(env` and `((env` (groups opened in
// front of it; unlike `openedGroup` of workflow-shell.mjs, `((` is taken off too: `((env -i npm ci ) )` is two subshells) are `env`; an option is
// no name
const commandName = w =>
  w.startsWith('-')
    ? w
    : w
        .replace(/^[({]+/, '')
        .replace(/["'\\]/g, '')
        .split('/')
        .pop();
/**
 * True when a command of the script runs `env` / `exec` with an option that clears the environment. Each word is read once:
 * the options of a name are read from it to their end (their values skipped), and the next name is looked for after them.
 */
function clearsEnv(script) {
  for (const words of wordsOfParts(script, NAMES_CLEARS_ENV)) {
    let i = 0;
    while (i < words.length) {
      const name = commandName(words[i++]);
      if (!Object.hasOwn(CLEARS_ENV, name)) continue;
      for (; words[i]?.startsWith('-'); i++) {
        if (CLEARS_ENV[name](words[i])) return true;
        if (WRAPPERS[name].test(words[i])) i++;
      }
    }
  }
  return false;
}
// read on the script with its continuations removed, as bash reads it (`HO\` and a newline and `ME=x` sets `HOME`)
const movesNpmConfig = script => {
  const run = joinContinuations(script);
  return (
    USERCONFIG_NAME.test(run) ||
    HOME_WORD.test(run) ||
    HOME_SET.test(run) ||
    switchesInstallUser(script) ||
    launchesElsewhere(script) ||
    clearsEnv(script)
  );
};
const isConfigSetIgnoreScripts = t =>
  t.length >= 5 &&
  t[0] === 'npm' &&
  t[1] === 'config' &&
  t[2] === 'set' &&
  t[3] === 'ignore-scripts' &&
  t[4] === 'true';

// npm expands a flag cut short to the one name it starts (`--no-ig`, `--ignore=false`, `-ig=false`; not `--no-i`, which it cannot
// tell from other settings, and not in upper case): a flag of an npm command that is a prefix of `ignore-scripts` names the setting
const ABBREVIATED_FLAG = /^--?(?:no-)?([A-Za-z_-]{2,14})(?:=|$)/;
// the shell takes quotes and backslashes out of a word (`"--no-ig"`, `--no-i""g`) before npm reads it
const abbreviatesIgnoreScripts = token => {
  const m = ABBREVIATED_FLAG.exec(
    token.replace(/^\$(?=['"])/, '').replace(/['"\\]/g, '')
  );
  return (
    m !== null &&
    'ignore-scripts'.startsWith(m[1].replace(/_/g, '-')) &&
    !IGNORE_SCRIPTS_NAME.test(token) // already counted by its text
  );
};
const abbreviations = tokens =>
  tokens[0] === 'npm'
    ? tokens.slice(1).filter(abbreviatesIgnoreScripts).length
    : 0;

// the word after a flag may be `false` once the shell or GitHub has read it: quotes and `\` are taken out, the word is read
// up to a redirection, `&` or a parenthesis, and its literal before the first character the shell expands (`$`, a
// backquote, a brace, a glob) begins `false` (`"false"`, `\false`, `$VAR`, `${{ inputs.x }}`, `{false,}`, `fals?`,
// `false>log`; not `typescript@${TS}` or `> install.log`)
const EXPANDS = /[$`{*?[]/;
// a redirection, `&` or a parenthesis ends the word: `false>log` is `false`, and `>log` or `&` alone is no word
const ENDS_WORD = /[<>&()]/;
const mayBeFalse = token => {
  if (token === undefined) return false;
  // a word that opens a pwsh subexpression or array (`("false")`, `( "false" )`, `@("false")`, `("fal"+"se")`) has a value
  // that is not read here: it may be false
  if (/^@?\(/.test(token)) return true;
  const plain = token.replace(/['"\\]/g, '');
  const cut = plain.search(ENDS_WORD);
  const word = cut < 0 ? plain : plain.slice(0, cut);
  const at = word.search(EXPANDS);
  return at < 0 ? word === 'false' : 'false'.startsWith(word.slice(0, at));
};
// `--ignore-scripts` of an install stops the scripts when no other token of the command names the setting (`--no-ignore-script`,
// a cut-short negation, `--ignore-scripts=false`) and the word after the last such flag may not be `false` (npm takes the
// last one, and npm 11 reads `--ignore-scripts false` as false)
// a redirection is not a word of the command: `--ignore-scripts 2>&1 false` and `> log false` give npm `false` (one alone,
// such as `>` or `2>`, takes the next word as its target)
const REDIRECT = /^(?:\d*|&)[<>]/;
const REDIRECT_ALONE = /^(?:\d*|&)(?:<<<|<<-?|<|>>?|<>|>\||[<>]&)$/;
// the target of a redirection whose quote is left open or that has a `\` is more than one word here (`> "a b" false`,
// `>"a b" false`): what comes after it is not known, and is read as a word that may be false; a quoted one-word target
// (`> "$LOG"`) is not
const REDIRECT_OP = /^(?:\d*|&)(?:<<<|<<-?|>>?|<>|>\||[<>]&?)/;
// counting quotes does not see an escaped quote or one quote inside the other kind (`"x\" y"`, `"a'"'b c'`): a target with
// a quote right after a backslash or a backquote (the escape of pwsh), or with both kinds of quote, is read as split too
// (fail-closed); a Windows path (`> C:\logs\x.log`, `> "$env:RUNNER_TEMP\npm.log"`) is one word
const splitTarget = target =>
  /\\$/.test(target) ||
  /[\\`]["']/.test(target) ||
  (target.includes('"') && target.includes("'")) ||
  (target.match(/"/g) ?? []).length % 2 === 1 ||
  (target.match(/'/g) ?? []).length % 2 === 1;
const MAY_BE_FALSE = '$';
// the redirection at `at` (`2>&1`, `> log`, `>log`): whether it stands alone (its target is the next word), and its target
const redirectAt = (tokens, at) => {
  const alone = REDIRECT_ALONE.test(tokens[at]);
  return {
    alone,
    target: alone
      ? (tokens[at + 1] ?? '')
      : tokens[at].replace(REDIRECT_OP, ''),
  };
};
const wordAfter = (tokens, i) => {
  let at = i;
  while (at < tokens.length && REDIRECT.test(tokens[at])) {
    const { alone, target } = redirectAt(tokens, at);
    if (splitTarget(target)) return MAY_BE_FALSE;
    at += alone ? 2 : 1;
  }
  return tokens[at];
};
// the end of the flags: `--` or any longer run of dashes, quoted or not; `$'--'` is `--` in bash but not in dash or pwsh, so
// it only ever ends the flags in the direction that counts fewer of them (`asDollar`)
const endsFlags =
  ({ asDollar }) =>
  t =>
    /^-{2,}$/.test(
      (asDollar ? t.replace(/^\$(?=['"])/, '') : t).replace(/['"\\]/g, '')
    );
/**
 * What the `--ignore-scripts` of an install does: `stops`, `none` (no such flag, or another token names the setting), or
 * `maybe-false` (the last such flag is followed by a word that may be `false`).
 */
const flagVerdict = tokens => {
  if (tokens.some(t => IGNORE_SCRIPTS_NAME.test(t) && !hasIgnoreScripts([t])))
    return 'none';
  if (abbreviations(tokens) > 0) return 'none';
  // npm reads no flag after the end of the flags: a safe spelling there stops nothing (a negation there is still counted
  // above). With `$'--'` read both ways, the flag stops the scripts only when it does in both.
  const verdicts = [true, false].map(asDollar => {
    const end = tokens.findIndex(endsFlags({ asDollar }));
    const flags = end < 0 ? tokens : tokens.slice(0, end);
    const last = flags.findLastIndex(t => hasIgnoreScripts([t]));
    if (last < 0) return 'none';
    return mayBeFalse(wordAfter(flags, last + 1)) ? 'maybe-false' : 'stops';
  });
  if (verdicts.every(v => v === 'stops')) return 'stops';
  return verdicts.includes('maybe-false') ? 'maybe-false' : 'none';
};
// how an install that runs scripts is described: no flag, or a flag whose value may be false (fixed text, no word of the
// script, which may hold a secret or an outsider's text)
const unstopped = flag =>
  flag === 'maybe-false'
    ? 'with --ignore-scripts followed by a word that may be false'
    : 'without --ignore-scripts';

/**
 * How many times a script names the setting beyond the two safe forms (`--ignore-scripts` as a flag, the command
 * `npm config set ignore-scripts true`): a comment, an echo, `npm_config_ignore_scripts=false npm ci`, `export ...=false`.
 */
function otherNamings(run, commands) {
  let safe = 0;
  let cut = 0; // flags that are cut short, which the text pattern does not see
  for (const t of commands) {
    cut += abbreviations(t);
    if (isConfigSetIgnoreScripts(t)) safe++;
    // (a flag is a safe naming only where it stops the scripts: `npm --ignore-scripts false ci` names the setting)
    else if (hasIgnoreScripts(t) && flagVerdict(t) === 'stops')
      safe += t.filter(x => hasIgnoreScripts([x])).length;
  }
  // counted on the text that `commandsOf` reads (continuations removed), so a flag joined across lines is not counted safe
  // without being counted at all
  return (
    (joinContinuations(run).match(IGNORE_SCRIPTS_NAMES) ?? []).length -
    safe +
    cut
  );
}

// what the rule reads of a script by itself, decided once per script text (`makeJudge`): an alias puts one script in many steps.
// The script is read in more than one way (workflow-shell.mjs): `commandsOf`, and with its quotes where they can be read
// (`quotedCommandsOf`); the union is taken: an install or a touch of the setting that any reading finds counts, and the
// script is read as stopped by a first `npm config set` only when every reading says so. The commands inside a command
// substitution (`substitutionCommandsOf`) and after a prefix that hides a command (`prefixCommandsOf`) add installs and
// cut-short flags only.
function installFacts(run) {
  // (the quoted reading is null when it reads the script as `commandsOf` does)
  const quoted = quotedCommandsOf(run);
  const readings =
    quoted === null ? [commandsOf(run)] : [commandsOf(run), quoted];
  // a script that touches the setting in any other way may undo it: the env and `npm config set` are not read as stopped
  // (the commands of these two readings add installs and cut-short flags only)
  const added = [...substitutionCommandsOf(run), ...prefixCommandsOf(run)];
  const touched =
    readings.some(commands => otherNamings(run, commands) > 0) ||
    added.some(tokens => abbreviations(tokens) > 0) ||
    movesNpmConfig(run);
  const isManager = tokens => INSTALL_MANAGERS.includes(tokens[0]);
  const seen = new Set();
  return {
    touched,
    // a script that writes or removes a `.npmrc` may drop what the config set wrote (the env outranks `.npmrc`, so it stays)
    configSetFirst:
      !touched &&
      !/npmrc/i.test(run) &&
      firstLineIsConfigSet(run) &&
      readings.every(
        commands => commands.length > 0 && isConfigSetIgnoreScripts(commands[0])
      ),
    // only a command of a package manager that `INSTALL_JUDGES` reads can be an install: the others are not kept (a command
    // that two readings read the same way is kept once)
    installs: [...readings.flat(), ...added].filter(tokens => {
      if (!isManager(tokens)) return false;
      // (an injective key: a word may hold any character)
      const key = JSON.stringify(tokens);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

function checkInstallScripts(ctx, sc, step) {
  const { touched, configSetFirst, installs } = ctx.judge.installFacts(
    step.run
  );
  if (!touched && sc.githubEnv.ignoresScripts(sc.ignoreScriptsBase, step.env))
    return;
  // a config set that is the first command stops every command after it, unless the project `.npmrc` (which outranks the
  // user config it writes; read by the CLI only) names the setting with another value
  if (
    configSetFirst &&
    !ctx.repo.npmrcUndoesConfigSet &&
    sc.githubEnv.configSetCounts(sc.ignoreScriptsBase, step.env)
  )
    return;
  for (const tokens of installs) {
    const detail = installWithScripts(tokens, {
      setupMajor: sc.setupMajor,
      repo: ctx.repo,
    });
    if (detail)
      ctx.add(
        'install-scripts',
        'medium',
        sc.at({ line: ctx.loc([...sc.stepPath, 'run']), detail })
      );
  }
}

// `needs` read in an expression: the outputs named as `needs.<job>.outputs.<name>` are followed to the value that job sets,
// `needs.<job>.result` is ok, any other read of `needs` is unknown
const NEEDS_ANY = /(?<![.\w-])needs\b/i;
const NEEDS_OUTPUT =
  /(?<![.\w-])needs\.([A-Za-z_][\w-]*)\.outputs\.([A-Za-z_][\w-]*)/gi;
const NEEDS_RESULT =
  /(?<![.\w-])needs\.[A-Za-z_][\w-]*\.result\b(?!\s{0,20}[.[])/gi;
const MAX_NEEDS_OUTPUTS = 50;
/**
 * The value of the one key of `map` that is `name` whatever its case (GitHub reads the names of `needs` and of `outputs` so),
 * undefined when there is none, more than one, or `map` is not a mapping.
 */
const soleValue = (map, name) => {
  const keys = keysNamed(map, name);
  return keys.length === 1 ? map[keys[0]] : undefined;
};
// a value that reads `needs` in one of its expressions (a word `needs` in a string literal or outside `${{ }}` reads nothing)
const readsNeeds = text =>
  expressionsOf(text).some(({ expr }) => NEEDS_ANY.test(withoutLiterals(expr)));

/**
 * What a script that reads `needs.<job>.outputs.<name>` directly gets, from the value that job sets (read as a value of a
 * script, once per output): an outsider's text is tainted, a value that reads only `steps` is ok (as a step output read
 * directly in the same job), and a value that reads env, `matrix` or `needs` again, or an output that cannot be found (no such
 * job, a job that `uses:` a workflow, two names that differ only in case), is unknown. A name is found whatever its case.
 */
function needsReader(root, judge) {
  const memo = new Map();
  const output = (j, o) => {
    const job = asMap(soleValue(root.jobs, j));
    if (!job || job.uses !== undefined) return 'unknown';
    const v = soleValue(job.outputs, o);
    if (v === undefined || !isScalarValue(v)) return 'unknown';
    const text = String(v);
    const facts = judge.kinds.text.factsOf(text);
    if (facts.level === 'tainted') return 'tainted';
    const opaque =
      facts.names.length > 0 || facts.matrix || readsNeeds(normalizeExpr(text));
    return opaque ? worse(facts.level, 'unknown') : facts.level;
  };
  // what one expression reads of `needs`, and whether it reads `matrix`: decided once per expression text (a YAML alias puts
  // one large expression in many steps)
  const byExpr = new Map();
  const read = expr => {
    const named = withoutLiterals(normalizeExpr(expr));
    if (!NEEDS_ANY.test(named)) return 'ok';
    const refs = [];
    const rest = named
      .replace(NEEDS_OUTPUT, (_, j, o) => (refs.push([j, o]), ' '))
      .replace(NEEDS_RESULT, ' ');
    let level =
      NEEDS_ANY.test(rest) || refs.length > MAX_NEEDS_OUTPUTS
        ? 'unknown'
        : 'ok';
    for (const [j, o] of refs.slice(0, MAX_NEEDS_OUTPUTS)) {
      if (level === 'tainted') break;
      const key = j + '\0' + o;
      let at = memo.get(key);
      if (at === undefined) memo.set(key, (at = output(j, o)));
      level = worse(level, at);
    }
    return level;
  };
  return expr => {
    let facts = byExpr.get(expr);
    if (facts === undefined)
      byExpr.set(
        expr,
        (facts = {
          needs: read(expr),
          matrix: MATRIX_REF.test(withoutLiterals(expr)),
        })
      );
    return facts;
  };
}
// one reader per judge and workflow: what it decides depends on both (the judge holds the trigger and the inputs of a caller),
// so the same parsed workflow checked again with another caller gets a new one
const NEEDS_READERS = new WeakMap();
const needsOf = (root, judge) => {
  let byRoot = NEEDS_READERS.get(judge);
  if (!byRoot) NEEDS_READERS.set(judge, (byRoot = new WeakMap()));
  let reader = byRoot.get(root);
  if (!reader) byRoot.set(root, (reader = needsReader(root, judge)));
  return reader;
};

/**
 * What an expression of a script can be: an outsider's text, unknown, or ok. The `env.NAME` it reads are followed through the
 * step, job and workflow env by a second tracer of the job (made on the first read of env), which also treats a step that may
 * write `$GITHUB_ENV` as the checkout trace does; a `needs.<job>.outputs.<name>` it reads is what that job sets
 * (`needsReader`), and a `matrix` it reads is what the job's matrix holds.
 */
function scriptEnvLevel({ job, root, judge, jobSteps }) {
  let tracer = null;
  const needs = needsOf(root, judge);
  return (step, index, expr) => {
    // an expression that reads `needs.<job>.outputs.<name>` itself: what that job sets
    const { needs: fromNeeds, matrix: direct } = needs(expr);
    const reads = judge.envReadsOf(expr);
    const noEnv = reads.level === 'ok' && reads.names.length === 0;
    // an expression that reads `matrix` itself (`direct`) is what the job's matrix holds, as when it is read through an env
    if (noEnv && !direct) return fromNeeds;
    tracer ??= jobTracer({ job, root, judge, kind: 'text' });
    tracer.catchUp(jobSteps, index);
    const level = noEnv ? 'ok' : tracer.traceEnv(reads, step.env, index);
    return worse(fromNeeds, direct ? worse(level, tracer.matrix()) : level);
  };
}

/** One step of a job: the rules that read a step, in a fixed order. */
function checkStep(ctx, jobContext, { step, index }) {
  const { jobId, jobPath } = jobContext;
  const stepPath = [...jobPath, 'steps', index];
  const base = { job: jobId, step: index };
  const at = extra => ({ ...base, ...extra });
  const sc = { ...jobContext, index, stepPath, at };
  const uses = asStr(step.uses);
  jobContext.githubEnv.see(step);

  commonStepChecks({
    envLevel: expr => jobContext.envLevel(step, index, expr),
    add: ctx.add,
    step,
    stepPath,
    base,
    loc: ctx.loc,
    locInfo: ctx.locInfo,
    judge: ctx.judge,
  });

  const isCheckout = uses !== null && /^actions\/checkout(@|$)/i.test(uses);

  // --- pwn request ---------------------------------------------------------------------------------------------
  if (ctx.privileged) checkPwnRequest(ctx, sc, step, isCheckout);
  if (ctx.workflowRun) checkDownloadedArtifact(ctx, sc, step, uses);

  // --- checkout credentials ------------------------------------------------------------------------------------
  if (isCheckout) checkCheckoutCredentials(ctx, sc, step);

  // --- secrets in env and inputs (privileged triggers) ----------------------------------------------------------
  if (ctx.secretsPrivileged) checkStepSecrets(ctx, sc, step);

  // --- cache in pull_request_target ----------------------------------------------------------------------------
  if (ctx.prTarget && uses && usesCache(step, uses)) {
    ctx.add(
      'pr-target-cache',
      'medium',
      at({
        line: ctx.loc([...stepPath, 'uses']),
        detail: `${truncate(uses)} in a pull_request_target workflow`,
      })
    );
  }

  // --- install scripts -----------------------------------------------------------------------------------------
  if (asStr(step.run)) checkInstallScripts(ctx, sc, step);
}

/** One job: its own rules, then its steps. */
function checkJob(ctx, jobId, rawJob) {
  const job = asMap(rawJob);
  if (!job) return;
  const jobPath = ['jobs', jobId];
  const jobSteps = steps(job);

  if (ctx.privileged) checkJobReusable(ctx, jobId, job);
  checkJobPermissionsAndUses(ctx, jobId, job, jobPath);
  checkJobRunnerAndEnv(ctx, jobId, job, jobPath);

  // what changes across the steps of a job lives in `state` or in a closure: a step gets a shallow copy of this, so a
  // primitive set on the copy is gone in the next step
  const jobContext = {
    jobId,
    jobPath,
    jobSteps,
    // what the workflow and the job set of `npm_config_ignore_scripts`; a step adds its own on top (the inner scope wins)
    ignoreScriptsBase: npmLayer(ctx.rootIgnoreScripts, job.env),
    // the pnpm major this job sets up (pnpm/action-setup), else the one of package.json
    setupMajor: pnpmSetupMajor(jobSteps, ctx.repo),
    githubEnv: githubEnvGuard(ctx.judge),
    tracer: jobTracer({
      job,
      root: ctx.root,
      judge: ctx.judge,
      kind: 'ref',
    }),
    envLevel: scriptEnvLevel({
      job,
      root: ctx.root,
      judge: ctx.judge,
      jobSteps,
    }),
    state: { downloadedArtifact: false, downloadReported: false },
  };
  for (const entry of jobSteps) checkStep(ctx, jobContext, entry);
}

/**
 * @param {object} input
 * @param {string} input.file    path shown in findings
 * @param {object} input.data    the workflow, as plain data
 * @param {(path: Array<string|number>) => number} input.loc   line of a path (of its key)
 * @param {{ isLiteral: (path: Array<string|number>) => boolean }} [input.locInfo]
 * @param {{ public?: boolean }} input.options
 * @param {{ packageManager?: string|null, hasYarnrcYml?: boolean }} [input.repo]
 * @param {object|null} [input.inherited]  what this workflow inherits from its callers (`reachable`); null for none
 */
export function checkWorkflow({
  file,
  data,
  loc,
  locInfo,
  options,
  repo = {},
  inherited = null,
}) {
  const { findings, add } = makeAdd(file);
  const root = asMap(data);
  if (!root) return [];
  const ctx = workflowContext({
    add,
    root,
    loc,
    locInfo,
    options,
    repo,
    inherited,
  });
  checkWorkflowLevel(ctx);
  const jobs = asMap(root.jobs) || {};
  for (const [jobId, rawJob] of Object.entries(jobs))
    checkJob(ctx, jobId, rawJob);
  return [...findings.values()];
}

/**
 * A composite action (action.yml of .github/actions/** or of the repository root). Only the checks that do not depend
 * on a trigger apply: the steps run with the rights of whatever workflow calls the action.
 */
export function checkCompositeAction({ file, data, loc, locInfo }) {
  const { findings, add } = makeAdd(file);
  const runs = asMap(asMap(data)?.runs);
  if (!runs || runs.using !== 'composite' || !Array.isArray(runs.steps))
    return [];
  const judge = makeJudge(null);
  runs.steps.forEach((raw, index) => {
    const step = asMap(raw);
    if (!step) return;
    commonStepChecks({
      add,
      step,
      stepPath: ['runs', 'steps', index],
      base: { step: index },
      loc,
      locInfo,
      judge,
    });
  });
  return [...findings.values()];
}

export function parseUses(value) {
  const text = value.trim();
  if (text.startsWith('./') || text.startsWith('../')) return { kind: 'local' };
  if (text.startsWith('docker://')) {
    return /@sha256:[0-9a-f]{64}$/i.test(text)
      ? { kind: 'docker', pinned: true }
      : { kind: 'remote', owner: 'docker', pinned: false };
  }
  const at = text.lastIndexOf('@');
  const ref = at < 0 ? '' : text.slice(at + 1);
  const name = at < 0 ? text : text.slice(0, at);
  return {
    kind: 'remote',
    owner: name.split('/')[0].toLowerCase(),
    pinned: /^[0-9a-f]{40}$/i.test(ref),
  };
}

/** 'self-hosted' | 'group' | null */
function selfHostedKind(job) {
  const runsOn = job['runs-on'];
  if (runsOn === undefined) return null;
  const text = JSON.stringify(runsOn).toLowerCase();
  // runs-on: ${{ matrix.os }} with a self-hosted entry in the matrix
  if (
    text.includes('self-hosted') ||
    (text.includes('${{') &&
      JSON.stringify(asMap(job.strategy)?.matrix ?? '')
        .toLowerCase()
        .includes('self-hosted'))
  )
    return 'self-hosted';
  const map = asMap(runsOn);
  if (map && map.group !== undefined) return 'group';
  return null;
}

/** Names of the entries of an env / with map that read a secret (GITHUB_TOKEN excepted). */
function secretNames(map) {
  const m = asMap(map);
  if (!m) return [];
  return Object.entries(m)
    .filter(([, value]) => typeof value === 'string' && SECRET_REF.test(value))
    .map(([name]) => truncate(name, 40));
}

function npmInstallWithScripts(sub, flag) {
  if (!sub || !NPM_INSTALL.has(sub) || flag === 'stops') return null;
  return `npm ${sub} ${unstopped(flag)}`;
}

// `yarn --version` / `yarn -v` / `yarn --help` print and install nothing
const PRINTS_ONLY = /^(?:--version|-v|--help|-h)$/;
const yarnInstalls = (rest, sub) =>
  sub ? ['install', 'add'].includes(sub) : !rest.some(t => PRINTS_ONLY.test(t));
function yarnInstallWithScripts(rest, sub, { repo, flag }) {
  if (!yarnInstalls(rest, sub)) return null;
  if (flag === 'stops') return null;
  // yarn berry (2+): not reported. --immutable and .yarnrc.yml are berry; --frozen-lockfile is classic.
  if (rest.includes('--immutable') || repo.hasYarnrcYml) return null;
  const berry = (packageManagerVersion(repo.packageManager, 'yarn') ?? 1) >= 2;
  if (berry && !rest.includes('--frozen-lockfile')) return null;
  return `yarn (classic) install ${unstopped(flag)}`;
}

function pnpmInstallWithScripts(sub, { setupMajor, repo, flag }) {
  if (!sub || !['install', 'i', 'add'].includes(sub) || flag === 'stops')
    return null;
  const major =
    setupMajor ?? packageManagerVersion(repo.packageManager, 'pnpm');
  if (major === null || major >= 10) return null;
  return `pnpm ${major} ${sub} ${unstopped(flag)} (pnpm 10 skips dependency scripts by default)`;
}

// subcommands that are not an install, read as they are after no flag or after a flag that takes no value
const NOT_INSTALL_SUB = new Set([
  'run',
  'run-script',
  'exec',
  'x',
  'dlx',
  'test',
  'start',
  'publish',
  'pack',
  'version',
  'view',
  'help',
  'config',
  'cache',
  'audit',
  'why',
  'ls',
  'list',
  'outdated',
]);
/**
 * The subcommand of a package manager command: the first word that is not a flag, skipping the value of a flag of that
 * manager that takes one (and the `true` / `false` after `--ignore-scripts`). A word after a flag this list does not know
 * may be its value and is passed over, unless it is an install subcommand, or another subcommand after a flag known to take
 * no value (`npm --foo bar ci` may be an install, `npm -s run ci` is not, `npm --otp run ci` may be); an install subcommand
 * that only the value of a flag holds is the subcommand when no other comes (fail-closed).
 */
function subOf(pm, rest) {
  const { valueFlags, booleanFlags } = INSTALL_JUDGES[pm];
  let first;
  let asValue;
  for (let i = 0; i < rest.length;) {
    const t = rest[i];
    if (t.startsWith('-') || REDIRECT.test(t)) {
      const words = flagWords(valueFlags, rest, i);
      asValue ??= rest.slice(i + 1, i + words).find(w => NPM_INSTALL.has(w));
      i += words;
      continue;
    }
    if (isSubcommandAfter(t, rest[i - 1], booleanFlags)) return t;
    first ??= t;
    i++;
  }
  return first ?? asValue;
}
/**
 * How many words the flag at `i` takes: itself, and the next one when it is the flag's value. A redirection and its target
 * are no word of the command either (`yarn > log` is `yarn`).
 */
function flagWords(valueFlags, rest, i) {
  const t = rest[i];
  if (REDIRECT.test(t)) return redirectWords(rest, i);
  if (valueFlags.test(t)) return 2;
  const boolean = /^(["']?)(?:true|false|1|0)\1$/.test(rest[i + 1] ?? '');
  return hasIgnoreScripts([t]) && !t.includes('=') && boolean ? 2 : 1;
}
/**
 * How many words a redirection at `i` takes with its target: the target alone or attached, and the words up to where a
 * quote it leaves open closes (`> "a b" ci` takes `"a` and `b"`; an install word among them may be the subcommand).
 */
function redirectWords(rest, i) {
  const { alone, target } = redirectAt(rest, i);
  let n = alone ? 2 : 1;
  // (the operator of an attached target holds no quote: `2>"a` opens the quote of `"a`)
  let quote = quoteAfter(null, target);
  while (quote !== null && i + n < rest.length)
    quote = quoteAfter(quote, rest[i + n++]);
  return Math.min(n, rest.length - i);
}
/** True when the word `t` after the word `prev` is the subcommand, not the value of a flag `prev`. */
const isSubcommandAfter = (t, prev, booleanFlags) =>
  NPM_INSTALL.has(t) ||
  !mayBeFlagValue(prev) ||
  (NOT_INSTALL_SUB.has(t) && booleanFlags.test(prev));
// a word after a flag that does not hold its value (`--foo bar`) may be that flag's value
const mayBeFlagValue = prev =>
  prev !== undefined && prev.startsWith('-') && !prev.includes('=');

function installWithScripts(tokens, { setupMajor, repo }) {
  const [pm, ...rest] = tokens;
  const sub = subOf(pm, rest);
  const flag = flagVerdict(tokens);
  return INSTALL_JUDGES[pm].judge({ rest, sub, setupMajor, repo, flag });
}

export function truncate(text, max = 120) {
  const s = String(text);
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

/**
 * Lines of an .npmrc / .yarnrc.yml that hold a plain text token. Returns line numbers only: the value is never kept,
 * so it cannot end up in any output.
 */
export function plainTokenLines(content, kind) {
  const lines = [];
  content.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) return;
    const key =
      kind === 'npmrc'
        ? /(?:^|:)_(?:authToken|auth|password)\s*=\s*/g
        : /^(?:npmAuthToken|npmAuthIdent)\s*:\s*/g;
    // The value goes on to the end of the line, so it starts after what else ends a line (a lone CR, U+2028, U+2029).
    // (Not `(.*)$` in the expression: it would read the rest of the line again from every key, in quadratic time.)
    const lastBreak = Math.max(
      ...['\r', '\u2028', '\u2029'].map(mark => line.lastIndexOf(mark))
    );
    let found = key.exec(line);
    while (found && key.lastIndex <= lastBreak) found = key.exec(line);
    if (!found) return;
    const value = line
      .slice(key.lastIndex)
      .replace(/\s#.*$/, '')
      .trim()
      .replace(/^["']|["']$/g, '');
    if (value && !value.startsWith('${')) lines.push(i + 1);
  });
  return lines;
}
