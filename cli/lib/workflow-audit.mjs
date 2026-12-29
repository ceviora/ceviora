// ceviora-workflows: reads .github/workflows/*.yml|*.yaml (and .npmrc / .yarnrc.yml, package.json for the package
// manager version) and reports risky settings. Everything is local: nothing is sent to any server.
//
// The YAML is parsed by the `yaml` package (bundled into cli/dist by scripts/build-cli.mjs), in its safest mode:
// YAML 1.2 core schema, no custom tags, no merge keys, a limit on alias expansion, and a limit on the file size.
// Unreadable or unparsable input is "could not check" (exit code 2), never a pass.

import { findingKey } from './finding-key.mjs';
import { UNSAFE, logLine } from './unsafe-chars.mjs';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  LineCounter,
  YAMLMap,
  isAlias,
  isCollection,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  visit,
} from 'yaml';
import {
  RULES,
  SEVERITIES,
  checkCompositeAction,
  checkWorkflow,
  reachable,
  summaryOf,
  plainTokenLines,
} from './workflow-rules.mjs';

export const EXIT_PASS = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_UNCHECKED = 2;

export const LIMITS = {
  fileBytes: 1024 * 1024, // GitHub itself rejects workflow files far below this
  files: 500,
  aliases: 50, // yaml's own default is 100; a real workflow uses a handful
  anchorNodes: 2500, // aliases and anchored nodes together (yaml resolves each alias by a walk from the start of the document)
  aliasExpanded: 500_000, // the nodes that the aliases stand for, added up (one per node of the node an alias points to)
  titleChars: 120,
  detailChars: 200,
  bodyChars: 4000,
};

const FORMATS = ['text', 'json', 'sarif'];
const SECURITY_SEVERITY = {
  critical: '9.5',
  high: '8.0',
  medium: '5.0',
  low: '2.0',
};
const SARIF_LEVEL = {
  critical: 'error',
  high: 'error',
  medium: 'warning',
  low: 'note',
};

export const USAGE = `Usage: ceviora-workflows [--dir .github/workflows] [--format text|json|sarif] [--out <path>] [--fail-on high] [--public]

  --dir <path>      directory of the workflow files (default .github/workflows)
  --format <f>      text (default), json (issue sync input) or sarif (SARIF 2.1.0, for code scanning)
  --out <path>      write the report to a file instead of standard output
  --fail-on <sev>   exit 1 when a finding has this severity or higher: critical|high|medium|low|none (default high)
  --public          the repository is public (self-hosted runners are then rated high, not medium)

Also checked: composite actions (.github/actions/**/action.yml and action.yml in the root): unpinned actions and
script injection only.
A reusable workflow (uses: ./.github/workflows/x.yml) is judged with the privileged triggers (pull_request_target,
workflow_run, issue_comment, pull_request_review_comment) of the workflows that call it (through any number of calls).
secrets-exposure applies to it only when such a caller passes secrets. An input that such a caller sets to the pull
request head (checkout ref / repository) is critical, one that cannot be traced is medium; an input in a run script is
high when it is attacker text, medium when it cannot be traced. A ./ reference in a privileged workflow that names no
workflow file that was read (also x.yml@main) is medium (cannot trace). An outsider's text that any caller passes,
whatever its trigger, or that a default of the callee reads is high in the callee's run scripts. This is done when
--dir is the repository's .github/workflows (with another --dir a reference cannot be matched to a file).
Not supported: reusable workflows of other repositories (owner/repo/.github/workflows/x.yml@ref) are not followed.
A privileged workflow that calls a file by that full form while a file of the same path was read is medium (cannot trace).

Exit codes: 0 no finding at the threshold, 1 finding at or above the threshold, 2 the check could not be made.
Nothing is sent anywhere.`;

export function parseArgs(argv) {
  const options = {
    dir: '.github/workflows',
    format: 'text',
    out: null,
    failOn: 'high',
    public: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--dir') options.dir = value();
    else if (arg === '--format') {
      options.format = value();
      if (!FORMATS.includes(options.format))
        throw new Error('--format must be text, json or sarif');
    } else if (arg === '--out') options.out = value();
    else if (arg === '--fail-on') {
      options.failOn = value();
      if (options.failOn !== 'none' && !SEVERITIES.includes(options.failOn)) {
        throw new Error(
          '--fail-on must be critical, high, medium, low or none'
        );
      }
    } else if (arg === '--public') options.public = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown option ${arg}`);
  }
  return options;
}

// --- parsing ----------------------------------------------------------------------------------------------------

/**
 * Throws when a mapping key appears twice in a mapping before the first other error of the parser (the duplicate is then
 * the error that is reported). The parser's own `uniqueKeys` compares each key with all the keys before it (quadratic),
 * so it is off and this is one pass per mapping. Scalar keys are equal as the parser has them (`===`: a number and a
 * string differ, null equals null, `.nan` never equals); an alias is not.
 */
function rejectDuplicateKey(doc) {
  const before = doc.errors[0]?.pos?.[0] ?? Infinity;
  let first = null;
  visit(doc, {
    Map(_, map) {
      const seen = new Set();
      for (const { key } of map.items) {
        if (!isScalar(key) || Number.isNaN(key.value)) continue;
        if (!seen.has(key.value)) seen.add(key.value);
        else if (first === null || (key.range?.[0] ?? 0) < first)
          first = key.range?.[0] ?? 0;
      }
    },
  });
  if (first !== null && first < before)
    throw new Error('YAML error DUPLICATE_KEY');
}

const aliasError = () =>
  new Error('too many YAML aliases (possible alias expansion attack)');

/** Takes the anchored collections that are not on `path` off `open` (their last node was before node number `end`), with their size. */
function closeEnded(open, path, end) {
  while (open.length > 0) {
    const top = open[open.length - 1];
    if (path[top.depth] === top.node) return;
    top.size = end - top.start;
    open.pop();
  }
}

/**
 * Throws the alias-expansion error when the document (1) has an alias inside an anchored collection, (2) has more than
 * `LIMITS.anchorNodes` alias nodes and anchored nodes together, or (3) has aliases that stand for more than
 * `LIMITS.aliasExpanded` nodes in all. yaml resolves an alias by a walk from the start of the document, so its cost grows
 * with the aliases times the document; this is one pass. A node is what `visit` calls (a pair, a key and a value count).
 * An alias points to the last anchor of its name before it.
 */
function rejectAliasBomb(doc) {
  const state = {
    refs: 0,
    expanded: 0,
    open: [], // the anchored collections on the path to the node being visited
    last: new Map(), // anchor name -> its latest record
  };
  let seen = 0;
  visit(doc, (_, node, path) => {
    seen++;
    closeEnded(state.open, path, seen - 1);
    if (isAlias(node)) useAlias(state, node);
    else if (node?.anchor !== undefined)
      addAnchor(state, node, { depth: path.length, start: seen - 1 });
  });
}

function countRef(state) {
  if (++state.refs > LIMITS.anchorNodes) throw aliasError();
}

function useAlias(state, alias) {
  if (state.open.length > 0) throw aliasError();
  countRef(state);
  state.expanded += state.last.get(alias.source)?.size ?? 0;
  if (state.expanded > LIMITS.aliasExpanded) throw aliasError();
}

function addAnchor(state, node, { depth, start }) {
  countRef(state);
  const record = { node, depth, start, size: 1 };
  state.last.set(node.anchor, record);
  if (isCollection(node)) state.open.push(record);
}

/**
 * Parse one workflow safely. Throws an Error whose message holds no text of the file (a YAML error message quotes the
 * source, and a workflow can hold a secret), only the code and the position.
 */
export function parseWorkflow(source, { maxAliasCount = LIMITS.aliases } = {}) {
  if (Buffer.byteLength(source) > LIMITS.fileBytes)
    throw new Error(`file is larger than ${LIMITS.fileBytes} bytes`);
  const lineCounter = new LineCounter();
  const doc = parseDocument(source, {
    version: '1.2',
    schema: 'core', // no !!js/* or other custom tags
    customTags: [],
    merge: false,
    uniqueKeys: false, // checked by `rejectDuplicateKey`
    maxAliasCount,
    lineCounter,
    prettyErrors: false,
  });
  rejectDuplicateKey(doc);
  if (doc.errors.length) {
    const e = doc.errors[0];
    const pos = e.linePos?.[0];
    throw new Error(
      `YAML error ${e.code}${pos ? ` at line ${pos.line}, column ${pos.col}` : ''}`
    );
  }
  // A tag this parser does not know (!!js/function, a local !tag) is not a plain value: do not guess what it means
  const tagWarning = doc.warnings.find(w => w.code === 'TAG_RESOLVE_FAILED');
  if (tagWarning) {
    const pos = tagWarning.linePos?.[0];
    throw new Error(
      `YAML tag that is not supported (TAG_RESOLVE_FAILED)${pos ? ` at line ${pos.line}` : ''}`
    );
  }
  rejectAliasBomb(doc);
  let data;
  try {
    data = doc.toJS({ maxAliasCount });
  } catch (e) {
    // "Excessive alias count indicates a resource exhaustion attack"
    throw new Error(
      e instanceof ReferenceError
        ? aliasError().message
        : 'YAML could not be read'
    );
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('not a workflow (the top level is not a mapping)');
  return { doc, lineCounter, data };
}

/** The first pair of each scalar key (by the parser's `===`) of a mapping, built once per mapping. */
const pairIndexes = new WeakMap();
function pairFor(map, key) {
  let index = pairIndexes.get(map);
  if (index === undefined || index.size !== map.items.length) {
    const first = new Map();
    for (const pair of map.items) {
      // a NaN key is never equal to anything (the parser's own lookup never finds it)
      if (!isScalar(pair?.key) || Number.isNaN(pair.key.value)) continue;
      if (!first.has(pair.key.value)) first.set(pair.key.value, pair);
    }
    index = { size: map.items.length, first };
    pairIndexes.set(map, index);
  }
  return index.first.get(key);
}

/** One step down a path, as `Collection.getIn` takes it (a plain mapping is looked up by its index, not by a scan). */
function child(node, key) {
  if (isMap(node) && node.get === YAMLMap.prototype.get)
    return pairFor(node, key)?.value ?? undefined;
  return isCollection(node) ? node.get(key, true) : undefined;
}

/** Line helpers over the parsed document. A path is a list of keys / indexes into the workflow. */
export function locator(doc, lineCounter) {
  // `doc.getIn(path, true)`, with a mapping looked up through its index: yaml scans a mapping for each key
  const nodeAt = path => {
    try {
      if (path.length === 0) return doc.contents;
      let node = doc.contents;
      for (const key of path) {
        if (!isCollection(node)) return undefined;
        node = child(node, key);
      }
      return node;
    } catch {
      return undefined;
    }
  };
  const lineOf = offset => lineCounter.linePos(offset).line;
  const loc = path => {
    for (let n = path.length; n >= 0; n--) {
      const sub = path.slice(0, n);
      // prefer the key of the entry (the `jobs:` line, not its first child)
      if (n > 0) {
        const parent = n === 1 ? doc.contents : nodeAt(sub.slice(0, -1));
        const last = sub[n - 1];
        if (isMap(parent)) {
          const pair = pairFor(parent, last);
          if (pair?.key?.range) return lineOf(pair.key.range[0]);
        } else if (isSeq(parent) && parent.items[last]?.range) {
          return lineOf(parent.items[last].range[0]);
        }
      }
      const node = n === 0 ? doc.contents : nodeAt(sub);
      if (node?.range) return lineOf(node.range[0]);
    }
    return 1;
  };
  const isLiteral = path => {
    const node = nodeAt(path);
    return isScalar(node) && node.type === 'BLOCK_LITERAL';
  };
  return { loc, isLiteral };
}

// --- running ----------------------------------------------------------------------------------------------------

function toPosix(p) {
  return p.split('\\').join('/').replace(/^\.\//, '');
}

function readLimited(path) {
  const st = lstatSync(path);
  if (!st.isFile()) throw new Error('not a regular file');
  if (st.size > LIMITS.fileBytes)
    throw new Error(`file is larger than ${LIMITS.fileBytes} bytes`);
  return readFileSync(path, 'utf8');
}

function readRepoInfo(root) {
  const info = { packageManager: null, hasYarnrcYml: false };
  try {
    const pkg = JSON.parse(readLimited(join(root, 'package.json')));
    if (typeof pkg.packageManager === 'string')
      info.packageManager = pkg.packageManager;
  } catch {
    // no package.json, or not valid: the package manager is then unknown
  }
  try {
    info.hasYarnrcYml = lstatSync(join(root, '.yarnrc.yml')).isFile();
  } catch {
    // none
  }
  info.npmrcUndoesConfigSet = npmrcUndoesConfigSet(root);
  return info;
}

/**
 * True when the project `.npmrc` (which outranks the user config that `npm config set` writes) names `ignore-scripts` with
 * any value other than true, or is there but cannot be read; false when there is none. Only this one fact is kept.
 */
function npmrcUndoesConfigSet(root) {
  const path = join(root, '.npmrc');
  let text;
  try {
    text = readLimited(path);
  } catch {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }
  // an allowlist: every line that names the setting in any way (npm's ini splits lines at any CR or LF, and reads quoted
  // keys and `[]`) must be exactly `ignore-scripts=true`, the value quoted or not; a key with an escape (a quoted key is
  // read with JSON.parse) or a `${VAR}` (expanded by npm) may name it without spelling it, and also undoes it
  return text
    .split(/[\r\n]+/)
    .some(
      line =>
        (/ignore[-_]scr/i.test(line) ||
          (!/^\s*[;#]/.test(line) && /\\|\$\{/.test(line.split('=')[0]))) &&
        !/^\s*ignore-scripts\s*=\s*(["']?)true\1\s*$/.test(line)
    );
}

function parseEntry(entry) {
  try {
    const parsed = parseWorkflow(entry.text());
    return {
      parsed,
      summary: entry.kind === 'workflow' ? summaryOf(parsed.data) : null,
    };
  } catch (e) {
    return { error: e.message };
  }
}

function judge({ entry, options, repo, keep }, parsed, inherited) {
  try {
    const { loc, isLiteral } = locator(parsed.doc, parsed.lineCounter);
    const check =
      entry.kind === 'action' ? checkCompositeAction : checkWorkflow;
    const findings = check({
      file: entry.file,
      data: parsed.data,
      loc,
      locInfo: { isLiteral },
      options,
      repo,
      ...(inherited ? { inherited } : {}),
    });
    return { ok: true, kept: keep({ entry, data: parsed.data, findings }) };
  } catch {
    return { ok: false, error: 'the file could not be analyzed' };
  }
}

/**
 * The one way the CLI and the GitHub App check files (ADR-0028 section 2). `entries` are `{ path, file, kind, text }`:
 * `path` is the file's place in the repository (`.github/workflows/x.yml`; null when it is not part of a call graph),
 * `file` how it is shown, `kind` 'workflow' or 'action', `text()` its contents (read again when it has to be). A workflow
 * is judged with what it inherits from the workflows that call it, known only when all of them were read:
 * - a file that cannot be called and calls nothing is judged at once, and its document dropped;
 * - the others (a callee, or a workflow with a local call or with a call of a file of this repository by its full form)
 *   are parsed once for the graph and parsed again after it, and
 *   judged once, with their inheritance. A failure of that second read or parse makes the file not ok.
 * `keep({ entry, data, findings })` turns what was found into what the caller wants, while the document is alive.
 * Returns `[{ ok, error, summary, kept }]` in the order of `entries`.
 */
export function checkFiles({ entries, options, repo, keep }) {
  const ctx = { options, repo, keep };
  const results = entries.map(entry => {
    const p = parseEntry(entry);
    if (p.error !== undefined)
      return { ok: false, error: p.error, summary: null };
    const { summary } = p;
    const waits =
      summary &&
      (summary.callable ||
        summary.calls.length > 0 ||
        summary.sameRepo.length > 0);
    return waits && entry.path !== null
      ? { waiting: true, summary }
      : { ...judge({ ...ctx, entry }, p.parsed, null), summary };
  });
  const graph = new Map();
  entries.forEach((entry, i) => {
    if (results[i].summary && entry.path !== null)
      graph.set(entry.path, results[i].summary);
  });
  const inheritance = reachable(graph);
  return results.map((r, i) => {
    if (!r.waiting) return r;
    const entry = entries[i];
    const p = parseEntry(entry);
    if (p.error !== undefined)
      return { ok: false, error: p.error, summary: r.summary };
    const inherited = inheritance.get(entry.path) ?? null;
    return {
      ...judge({ ...ctx, entry }, p.parsed, inherited),
      summary: r.summary,
    };
  });
}

/**
 * Audit a directory. Returns { findings, errors, files } and never throws for a bad file: that file is an error.
 * `errors` non-empty means the check was not complete (exit code 2).
 */
export function auditDirectory(dir, options = {}) {
  const findings = [];
  const errors = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return {
      findings,
      errors: [
        `cannot read the directory ${toPosix(dir)} (${e.code ?? 'error'})`,
      ],
      files: 0,
    };
  }
  const names = entries
    .filter(e => /\.ya?ml$/.test(e.name))
    .map(e => e.name)
    .sort();
  if (names.length === 0) {
    return {
      findings,
      errors: [`no .yml / .yaml files in ${toPosix(dir)}`],
      files: 0,
    };
  }
  if (names.length > LIMITS.files) {
    return {
      findings,
      errors: [`more than ${LIMITS.files} workflow files in ${toPosix(dir)}`],
      files: 0,
    };
  }

  // .npmrc / .yarnrc.yml and package.json are read from the repository root: two levels above .github/workflows
  const abs = resolve(dir);
  const isWorkflowsDir =
    basename(abs) === 'workflows' && basename(dirname(abs)) === '.github';
  const root = isWorkflowsDir ? dirname(dirname(abs)) : process.cwd();
  const repo = readRepoInfo(root);

  // how a file is written in the report: relative to the --dir the user gave
  const shownRoot = root === process.cwd() ? '' : relativeRoot(dir);
  // workflows (their call graph is the repository's only when --dir is its .github/workflows, so that a
  // `./.github/workflows/x.yml` reference names a file), then the composite actions
  const actions = findActionFiles(root);
  if (actions.truncated)
    errors.push('too many files under .github/actions to check');
  const toEntry = (path, file, kind, key) => ({
    path: key,
    file,
    kind,
    repoPath: toPosix(relative(root, resolve(path))),
    text: () => readLimited(path),
  });
  const files = [
    ...names.map(name =>
      toEntry(
        join(dir, name),
        toPosix(join(dir, name)),
        'workflow',
        isWorkflowsDir ? `.github/workflows/${name}` : null
      )
    ),
    ...actions.files.map(path =>
      toEntry(
        path,
        toPosix(join(shownRoot, relative(root, path))),
        'action',
        null
      )
    ),
  ];
  const checked = checkFiles({
    entries: files,
    options,
    repo,
    keep: ({ entry, findings: found }) =>
      found.map(f => ({
        ...f,
        file: entry.file,
        repoPath: entry.repoPath,
        key: findingKey(f.keyParts),
      })),
  });
  checked.forEach((r, i) => {
    if (r.ok) findings.push(...r.kept);
    else errors.push(`${files[i].file}: ${r.error}`);
  });

  for (const [name, kind] of [
    ['.npmrc', 'npmrc'],
    ['.yarnrc.yml', 'yarnrc'],
  ]) {
    const path = join(root, name);
    let content;
    try {
      content = readLimited(path);
    } catch (e) {
      if (e.code !== 'ENOENT')
        errors.push(
          `${name}: ${e.code === undefined ? e.message : `cannot read (${e.code})`}`
        );
      continue;
    }
    const shown = toPosix(join(shownRoot, name));
    for (const line of plainTokenLines(content, kind)) {
      findings.push({
        repoPath: name,
        key: findingKey(['npmrc-token', shown, '-', String(line)]),
        rule: 'npmrc-token',
        severity: RULES['npmrc-token'].severity,
        file: shown,
        job: null,
        step: null,
        line,
        details: ['a plain text token (the value is not shown)'],
      });
    }
  }

  findings.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.rule.localeCompare(b.rule) ||
      a.key.localeCompare(b.key)
  );
  return {
    findings,
    errors,
    files: names.length + actions.files.length,
  };
}

/** Composite action files: action.yml under .github/actions (a bounded walk, symlinks not followed) and in the root. */
function findActionFiles(root) {
  const files = [];
  let visited = 0;
  let truncated = false;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // no such directory: nothing to check
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (++visited > 5000 || files.length >= LIMITS.files) {
        truncated = true;
        return;
      }
      const path = join(dir, e.name);
      if (e.isDirectory() && depth < 6) walk(path, depth + 1);
      else if (e.isFile() && /^action\.ya?ml$/.test(e.name)) files.push(path);
    }
  };
  walk(join(root, '.github', 'actions'), 0);
  for (const name of ['action.yml', 'action.yaml']) {
    try {
      if (lstatSync(join(root, name)).isFile()) files.push(join(root, name));
    } catch {
      // none
    }
  }
  return { files, truncated };
}

// the repository root, as written relative to the --dir the user gave (../.. for .github/workflows)
function relativeRoot(dir) {
  return join(dir, '..', '..');
}

// --- text from untrusted input ---------------------------------------------------------------------------------------

/** One line of printable text: the characters of unsafe-chars.mjs (terminal escapes, bidi controls, line breaks, invisible characters) removed, a runner's `##[` / leading `::` broken (`logLine`, SEC-2), shortened. */
export function plain(value, max = LIMITS.detailChars) {
  const text = logLine(
    String(value).replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim()
  );
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** `plain`, plus what GitHub would act on: HTML, @mentions, #123 links, [links](..), URLs, code spans. */
export function markdownSafe(value, max = LIMITS.detailChars) {
  // One pass with a table: replacing one character after another would escape the `#` of an `&#64;` just written
  return plain(value, max).replace(
    /[&<>@#`[\]]|:\/\//g,
    ch => MARKDOWN_ESCAPES[ch]
  );
}

const MARKDOWN_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '@': '&#64;',
  '#': '&#35;',
  '`': '&#96;',
  '[': '&#91;',
  ']': '&#93;',
  '://': ':&#47;&#47;',
};

function location(f, safe) {
  const parts = [`${safe(f.file, 200)}:${f.line}`];
  if (f.job !== null) parts.push(`job ${safe(f.job, 80)}`);
  if (f.step !== null) parts.push(`step ${f.step}`);
  return parts.join(', ');
}

// --- output -----------------------------------------------------------------------------------------------------

export function toIssues(findings) {
  return findings.map(f => {
    const rule = RULES[f.rule];
    const safe = markdownSafe;
    const lines = [
      `**Rule:** \`${f.rule}\` (${f.severity})`,
      `**Where:** ${location(f, safe)}`,
      '',
      rule.description,
    ];
    if (f.details.length) lines.push('', ...f.details.map(d => `- ${safe(d)}`));
    lines.push('', `**Fix:** ${rule.fix}`);
    const body = lines.join('\n');
    return {
      source: 'workflows',
      key: f.key,
      title: `${rule.title}: ${safe(f.file, LIMITS.titleChars)}${f.job !== null ? ` (${safe(f.job, 40)})` : ''}`,
      body:
        body.length > LIMITS.bodyChars
          ? `${body.slice(0, LIMITS.bodyChars)}...`
          : body,
      severity: f.severity,
      group: f.rule,
    };
  });
}

export function formatText(findings, errors, files) {
  const out = [];
  for (const f of findings) {
    out.push(
      `${f.severity.toUpperCase().padEnd(8)} ${f.rule}  ${location(f, plain)}`
    );
    out.push(`         ${RULES[f.rule].title}`);
    for (const d of f.details) out.push(`         - ${plain(d)}`);
    out.push(`         fix: ${RULES[f.rule].fix}`);
  }
  for (const e of errors) out.push(`ERROR    ${plain(e, 300)}`);
  const counts = SEVERITIES.slice()
    .reverse()
    .map(s => `${findings.filter(f => f.severity === s).length} ${s}`)
    .join(', ');
  out.push(
    `${files} workflow file(s) checked: ${findings.length} finding(s) (${counts})${errors.length ? `, ${errors.length} error(s)` : ''}`
  );
  return `${out.join('\n')}\n`;
}

export function sarifUri(repoPath) {
  return repoPath.split('/').map(encodeURIComponent).join('/');
}

export function formatSarif(findings) {
  const ids = Object.keys(RULES);
  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'ceviora-workflows',
            rules: ids.map(id => ({
              id,
              name: id,
              shortDescription: { text: RULES[id].title },
              fullDescription: { text: RULES[id].description },
              help: {
                text: `${RULES[id].description}\n\nFix: ${RULES[id].fix}`,
              },
              defaultConfiguration: { level: SARIF_LEVEL[RULES[id].severity] },
              properties: {
                'security-severity': SECURITY_SEVERITY[RULES[id].severity],
                tags: ['security'],
              },
            })),
          },
        },
        results: findings.map(f => ({
          ruleId: f.rule,
          ruleIndex: ids.indexOf(f.rule),
          level: SARIF_LEVEL[f.severity],
          message: {
            text: `${RULES[f.rule].title}${f.details.length ? `: ${f.details.map(d => markdownSafe(d)).join('; ')}` : ''}`,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: {
                  // relative to the repository root, each segment encoded, as SARIF wants a URI reference
                  uri: sarifUri(f.repoPath ?? f.file),
                  uriBaseId: '%SRCROOT%',
                },
                region: { startLine: f.line },
              },
            },
          ],
          partialFingerprints: { 'ceviora/key': f.key },
          properties: { 'security-severity': SECURITY_SEVERITY[f.severity] },
        })),
      },
    ],
  };
  return `${JSON.stringify(sarif, null, 2)}\n`;
}

export function exitCodeFor(findings, errors, failOn) {
  if (errors.length) return EXIT_UNCHECKED;
  if (failOn === 'none') return EXIT_PASS;
  const threshold = SEVERITIES.indexOf(failOn);
  return findings.some(f => SEVERITIES.indexOf(f.severity) >= threshold)
    ? EXIT_FINDINGS
    : EXIT_PASS;
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const out = io.out ?? (s => process.stdout.write(s));
  const err = io.err ?? (s => process.stderr.write(s));
  let options;
  try {
    options = parseArgs(argv);
  } catch (e) {
    err(`ceviora-workflows: ${e.message}\n\n${USAGE}\n`);
    return EXIT_UNCHECKED;
  }
  if (options.help) {
    out(`${USAGE}\n`);
    return EXIT_PASS;
  }

  const { findings, errors, files } = auditDirectory(options.dir, options);
  const report =
    options.format === 'json'
      ? `${JSON.stringify(toIssues(findings), null, 2)}\n`
      : options.format === 'sarif'
        ? formatSarif(findings)
        : formatText(findings, errors, files);

  if (options.out) {
    try {
      writeFileSync(options.out, report);
    } catch (e) {
      err(
        `ceviora-workflows: cannot write ${plain(options.out, 200)} (${e.code ?? 'error'})\n`
      );
      return EXIT_UNCHECKED;
    }
    err(
      `ceviora-workflows: ${findings.length} finding(s) written to ${plain(options.out, 200)}\n`
    );
  } else {
    out(report);
  }
  // text already lists the errors; for json / sarif standard output stays a clean document, so they go to stderr
  if (options.format !== 'text' || options.out)
    for (const e of errors) err(`ceviora-workflows: ${plain(e, 300)}\n`);

  return exitCodeFor(findings, errors, options.failOn);
}
