// `ceviora-issues sync`: turns findings (cli/lib/findings.mjs) into GitHub Issues, from inside the CI job, with the
// job's own GITHUB_TOKEN. The Ceviora server never holds a GitHub secret. No dependencies, no install scripts.
//
//   ceviora-issues sync --input findings.json --source <dependencies|workflows|secrets> [--allow-public] [--bot-login <login>]
//
// Rules (ADR-0023, ADR-0024; PTL decisions C1-C6):
//   C1  Issues are created only when the API says the repository is `private` (`internal`, unknown, or a failed lookup:
//       no). A public one needs --allow-public. Only counts are logged. The event payload is not trusted for this.
//   C2  only runs on the default branch (push / schedule) create Issues. Failing to sync never changes the exit code.
//   C3  the markers in an Issue body are untrusted: only Issues labelled `ceviora` AND created by the bot are read.
//   C4  open / close follows this run's findings alone. An input that is missing or invalid closes nothing.
//   C5  grouped findings share one Issue (a table); at most 20 create / reopen / close / update per run.
//   C6  GITHUB_TOKEN goes only to GITHUB_API_URL (https, api.github.com or the GHES server host), no redirect is
//       followed, and it is never printed.
//
// Exit codes: 0 done / skipped / sync failed (warning only), 2 wrong usage.

import { createHash } from 'node:crypto';
import { GithubApiError, githubRequest } from './github-http.mjs';
import { UNSAFE, UNSAFE_CLASS } from './unsafe-chars.mjs';
import { readFileSync } from 'node:fs';
import {
  KEY_PATTERN,
  SEVERITIES,
  SOURCES,
  FindingsError,
  validateFindings,
} from './findings.mjs';

export const LABEL = 'ceviora';
const AUTO_CLOSE_SOURCES = ['dependencies', 'workflows'];
export const DEFAULT_BOT_LOGIN = 'github-actions[bot]';
export const MAX_OPERATIONS = 20;
export const MAX_ISSUE_BODY = 60_000;
const MAX_FIELD = 2_000;
const MAX_GROUP_ROWS = 100;
const TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const DEFAULT_API = 'https://api.github.com';
const EXIT_OK = 0;
const EXIT_USAGE = 2;

export { GithubApiError };

// A body keeps its line breaks and tabs (`\r` is folded into `\n` first); every other unsafe character goes
const UNSAFE_KEEPING_LINES = new RegExp(`(?![\\t\\n])[${UNSAFE_CLASS}]`, 'gu');

// ---------------------------------------------------------------------------------------------- text

/**
 * Makes a string safe to put in a GitHub Markdown body: no HTML (so no forged `<!-- ceviora:` marker either), no
 * @mention (a notification to whoever the text names), no control or bidi characters, and a length limit.
 */
export function sanitizeText(value, max = MAX_FIELD) {
  let text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(UNSAFE_KEEPING_LINES, '');
  const truncated = text.length > max;
  if (truncated) text = text.slice(0, max);
  text = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    // Markdown syntax (images, links, code fences, #123 references, tables) becomes literal text
    .replace(/[\\`*_[\]()!#|~]/g, '\\$&')
    // a zero-width space after the @ ends the mention
    .replace(/@/g, '@\u200b');
  return truncated ? `${text} ... (truncated)` : text;
}

const cell = (value, max = 300) => sanitizeText(value, max).replace(/\n/g, ' ');
const plainTitle = value =>
  String(value ?? '')
    .replace(UNSAFE, ' ')
    .trim()
    .slice(0, 200);

const keyMarker = key => `<!-- ceviora:key=${key} -->`;
const sourceMarker = source => `<!-- ceviora:source=${source} -->`;
const digestMarker = digest => `<!-- ceviora:digest=${digest} -->`;
const sha256 = text => createHash('sha256').update(text).digest('hex');

/** The markers of an Issue body. Only meaningful for an Issue that passed the label and author checks. */
export function parseMarkers(body) {
  const text = String(body ?? '');
  const key = /^<!-- ceviora:key=(\S+) -->$/m.exec(text)?.[1] ?? null;
  const source = /^<!-- ceviora:source=(\S+) -->$/m.exec(text)?.[1] ?? null;
  const digest =
    /^<!-- ceviora:digest=([0-9a-f]{64}) -->$/m.exec(text)?.[1] ?? null;
  return { key: key && KEY_PATTERN.test(key) ? key : null, source, digest };
}

const rank = severity => SEVERITIES.indexOf(severity);
const worst = list =>
  list.reduce((a, b) => (rank(b.severity) < rank(a.severity) ? b : a)).severity;
const bySeverityThenKey = (a, b) =>
  rank(a.issue.severity) - rank(b.issue.severity) ||
  a.issue.key.localeCompare(b.issue.key);

/** Title, body and digest (of title + body without the digest line) of one Issue. */
function finish(key, title, lines) {
  const body = lines.join('\n').slice(0, MAX_ISSUE_BODY);
  const digest = sha256(`${title}\n${body}`);
  // the digest marker goes right after the two identifying markers (lines 0 and 1)
  const parts = body.split('\n');
  parts.splice(2, 0, digestMarker(digest));
  return { key, title, body: parts.join('\n'), digest };
}

/**
 * The closing guidance in an Issue body. A secret that is no longer reported may only have been deleted from the file
 * (not revoked), so a `secrets` Issue is never closed automatically.
 */
function closingNote(source, what) {
  return source === 'secrets'
    ? '_Opened by Ceviora from CI. Removing a secret from the file does not revoke it: revoke it first, then close this Issue by hand. It is not closed automatically._'
    : `_Opened by Ceviora from CI. It is closed automatically when a later run no longer reports ${what}._`;
}

/**
 * One Issue per ungrouped finding and one per group. Returns Map(key -> {key, title, body, severity, digest}).
 */
export function buildIssues(findings, source) {
  const issues = new Map();
  const groups = new Map();
  for (const f of findings) {
    if (f.group) {
      if (!groups.has(f.group)) groups.set(f.group, []);
      groups.get(f.group).push(f);
      continue;
    }
    issues.set(f.key, {
      ...finish(f.key, `[Ceviora] ${plainTitle(f.title)}`, [
        sourceMarker(source),
        keyMarker(f.key),
        '',
        `**Severity:** ${f.severity}`,
        '',
        sanitizeText(f.body, MAX_FIELD * 5),
        '',
        '---',
        closingNote(source, 'it'),
      ]),
      severity: f.severity,
    });
  }
  for (const [group, list] of groups) {
    const key = `group:${group}`;
    const sorted = [...list].sort(
      (a, b) =>
        rank(a.severity) - rank(b.severity) || a.key.localeCompare(b.key)
    );
    const rows = sorted
      .slice(0, MAX_GROUP_ROWS)
      .map(f => `| ${cell(f.title)} | ${f.severity} | \`${f.key}\` |`);
    issues.set(key, {
      ...finish(key, `[Ceviora] ${plainTitle(group)} (${source})`, [
        sourceMarker(source),
        keyMarker(key),
        '',
        `**${list.length}** finding(s) in group \`${group}\`.`,
        '',
        '| Finding | Severity | Key |',
        '| --- | --- | --- |',
        ...rows,
        ...(sorted.length > MAX_GROUP_ROWS
          ? ['', `... and ${sorted.length - MAX_GROUP_ROWS} more.`]
          : []),
        '',
        '---',
        closingNote(source, 'any of them'),
      ]),
      severity: worst(list),
    });
  }
  return issues;
}

// ---------------------------------------------------------------------------------------------- environment

const USAGE = `Usage: GITHUB_TOKEN=<token> ceviora-issues sync --input <findings.json> --source <source> [options]

Opens, updates and closes the GitHub Issues of the findings, from a CI job.
Exit: 0 done, skipped, or the sync failed (a warning says so), 2 wrong usage.

  --input <path>       the findings file (ceviora-check --findings-out)
  --source <source>    ${SOURCES.join(', ')}
  --bot-login <login>  the bot that owns the Issues (default: ${DEFAULT_BOT_LOGIN})
  --allow-public       also open Issues in a public repository

Details: https://github.com/ceviora/ceviora/blob/main/cli/README.md`;

export function parseArgs(argv) {
  const options = {
    command: null,
    input: null,
    source: null,
    allowPublic: false,
    botLogin: DEFAULT_BOT_LOGIN,
  };
  const rest = [...argv];
  options.command = rest.shift() ?? null;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const value = () => {
      const next = rest[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--input') options.input = value();
    else if (arg === '--source') options.source = value();
    else if (arg === '--bot-login') options.botLogin = value();
    else if (arg === '--allow-public') options.allowPublic = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (options.command !== 'sync')
    throw new Error(
      'usage: ceviora-issues sync --input <findings.json> --source <source>'
    );
  if (!options.input) throw new Error('--input is required');
  if (!SOURCES.includes(options.source))
    throw new Error(`--source must be one of ${SOURCES.join(', ')}`);
  if (!options.botLogin.trim())
    throw new Error('--bot-login must not be empty');
  return options;
}

/**
 * C1 and C2, decided from the repository as the API describes it (`GET /repos/{owner}/{name}`), not from the event
 * payload (a run triggered by something other than a plain push may carry an incomplete or different one).
 * Returns { create: true } or { create: false, public: boolean, reason: string }.
 */
export function creationDecision(repo, env, allowPublic) {
  const visibility = repo?.visibility;
  const isPublic = visibility === 'public' || repo?.private === false;
  if (isPublic) {
    if (!allowPublic)
      return {
        create: false,
        public: true,
        reason: 'the repository is public; use --allow-public to opt in',
      };
  } else if (visibility !== 'private') {
    return {
      create: false,
      public: false,
      reason: 'the repository is not reported as private',
    };
  }
  if (
    env.GITHUB_EVENT_NAME !== 'push' &&
    env.GITHUB_EVENT_NAME !== 'schedule'
  ) {
    return {
      create: false,
      public: isPublic,
      reason: 'the event is not a push or a schedule',
    };
  }
  const defaultBranch = repo?.default_branch;
  if (typeof defaultBranch !== 'string' || defaultBranch === '') {
    return {
      create: false,
      public: isPublic,
      reason: 'the default branch is unknown',
    };
  }
  // The full ref too: a tag called "main" has GITHUB_REF_NAME=main
  if (
    env.GITHUB_REF_NAME !== defaultBranch ||
    env.GITHUB_REF !== `refs/heads/${defaultBranch}`
  ) {
    return {
      create: false,
      public: isPublic,
      reason: 'the run is not on the default branch',
    };
  }
  return { create: true };
}

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function repositoryFrom(env) {
  const repo = env.GITHUB_REPOSITORY ?? '';
  if (
    !REPOSITORY.test(repo) ||
    repo.split('/').some(part => part === '.' || part === '..')
  ) {
    throw new Error('GITHUB_REPOSITORY must look like owner/name');
  }
  return repo;
}

/** https, no credentials, and a host the token may go to: api.github.com or the GitHub Enterprise Server host. */
export function apiBaseFrom(env) {
  const raw = env.GITHUB_API_URL || DEFAULT_API;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('GITHUB_API_URL is not a URL');
  }
  if (url.protocol !== 'https:')
    throw new Error('GITHUB_API_URL must use https');
  if (url.username || url.password || url.search || url.hash)
    throw new Error('GITHUB_API_URL must be a plain URL');
  let serverHost = null;
  try {
    const server = new URL(env.GITHUB_SERVER_URL ?? '');
    if (server.protocol === 'https:') serverHost = server.hostname;
  } catch {
    // no GITHUB_SERVER_URL: only api.github.com is accepted
  }
  if (url.hostname !== 'api.github.com' && url.hostname !== serverHost) {
    throw new Error(
      'GITHUB_API_URL must be api.github.com or the host of GITHUB_SERVER_URL'
    );
  }
  return url.href.replace(/\/$/, '');
}

// ---------------------------------------------------------------------------------------------- GitHub API

const hasLabel = issue =>
  Array.isArray(issue?.labels) &&
  issue.labels.some(l => (typeof l === 'string' ? l : l?.name) === LABEL);

/** A tiny client. The token only ever goes into the authorization header of a request to `base`. */
export function createClient({
  base,
  repo,
  token,
  fetchImpl,
  botLogin = DEFAULT_BOT_LOGIN,
}) {
  const request = (method, path, body) =>
    githubRequest({
      fetchImpl,
      url: `${base}/repos/${repo}${path}`,
      method,
      token,
      userAgent: 'ceviora-issues',
      body,
      where: `${method} ${path.split('?')[0] || '/'}`,
      timeoutMs: TIMEOUT_MS,
    });
  return {
    getRepository: () => request('GET', ''),
    /**
     * Issues (not PRs) with the ceviora label, created by the bot, in one state. `truncated` when the pages ran out
     * before the list did.
     */
    async listIssues(state) {
      const all = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const query = `labels=${LABEL}&state=${state}&creator=${encodeURIComponent(botLogin)}&per_page=${PAGE_SIZE}&page=${page}`;
        const items = await request('GET', `/issues?${query}`);
        if (!Array.isArray(items))
          throw new GithubApiError('the issue list is not an array');
        all.push(...items);
        if (items.length < PAGE_SIZE) return { items: all, truncated: false };
      }
      return { items: all, truncated: true };
    },
    /** The created Issue must be the bot's and carry the label, or later runs would never find it again. */
    async create(issue) {
      const created = await request('POST', '/issues', {
        title: issue.title,
        body: issue.body,
        labels: [LABEL],
      });
      if (created?.user?.login !== botLogin) {
        throw new GithubApiError(
          `the created Issue was not authored by "${botLogin}" (check --bot-login); the remaining changes are skipped, and the next run would create it again`
        );
      }
      if (!hasLabel(created)) {
        throw new GithubApiError(
          `the created Issue does not carry the "${LABEL}" label; the remaining changes are skipped, and the next run would create it again`
        );
      }
      return created;
    },
    update: (number, issue, state) =>
      request('PATCH', `/issues/${Number(number)}`, {
        ...(state ? { state } : {}),
        ...(issue ? { title: issue.title, body: issue.body } : {}),
      }),
    /** PATCH first: a closed Issue without its comment is better than a comment on one that stayed open. */
    async close(number, comment) {
      await request('PATCH', `/issues/${Number(number)}`, {
        state: 'closed',
        state_reason: 'completed',
      });
      return request('POST', `/issues/${Number(number)}/comments`, {
        body: comment,
      });
    },
  };
}

/**
 * C3. Existing Issues by key: label `ceviora`, created by the bot, with the source marker of this sync. Everyone
 * else's Issue is ignored, whatever markers it carries. When several share a key, one open Issue (the newest) is the
 * one the key means; the other open ones are returned as `duplicates`.
 */
export function indexExisting(items, source, botLogin) {
  const groups = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.pull_request) continue;
    if (item.user?.login !== botLogin || !hasLabel(item)) continue;
    const markers = parseMarkers(item.body);
    if (!markers.key || markers.source !== source) continue;
    if (!groups.has(markers.key)) groups.set(markers.key, []);
    groups.get(markers.key).push(item);
  }
  const byKey = new Map();
  const duplicates = [];
  for (const [key, list] of groups) {
    const sorted = [...list].sort(
      (a, b) =>
        (a.state === 'open' ? 0 : 1) - (b.state === 'open' ? 0 : 1) ||
        b.number - a.number
    );
    byKey.set(key, sorted[0]);
    for (const other of sorted.slice(1))
      if (other.state === 'open')
        duplicates.push({ key, issue: other, keptNumber: sorted[0].number });
  }
  return { byKey, duplicates };
}

/**
 * C4 + C5. What to do, in priority order (create / reopen by severity, then close, then update), and what waits.
 * An Issue closed as "not planned" is a person's decision: it is not reopened.
 */
export function planOperations(
  desired,
  existing,
  duplicates = [],
  limit = MAX_OPERATIONS,
  source
) {
  // Fail closed: the source decides whether "no longer reported" may close an Issue, so it is required
  if (!SOURCES.includes(source))
    throw new Error(`source must be one of ${SOURCES.join(', ')}`);
  const opens = [];
  const closes = [];
  const updates = [];
  for (const issue of desired.values()) {
    const found = existing.get(issue.key);
    const stale =
      Boolean(found) && parseMarkers(found.body).digest !== issue.digest;
    if (!found) opens.push({ type: 'create', issue });
    else if (found.state === 'closed') {
      if (found.state_reason !== 'not_planned')
        opens.push({
          type: 'reopen',
          issue,
          number: found.number,
          update: stale,
        });
    } else if (stale)
      updates.push({ type: 'update', issue, number: found.number });
  }
  for (const [key, found] of existing) {
    // A secret that is no longer reported may only have been deleted from the file, not revoked: a person closes it.
    // Only the sources listed here close what is no longer reported.
    if (!AUTO_CLOSE_SOURCES.includes(source)) break;
    if (found.state === 'open' && !desired.has(key)) {
      closes.push({
        type: 'close',
        key,
        number: found.number,
        comment:
          'Ceviora: the latest run no longer reports this finding, so it is closed automatically.',
      });
    }
  }
  for (const { key, issue, keptNumber } of duplicates) {
    closes.push({
      type: 'close',
      key,
      number: issue.number,
      comment: `Ceviora: this duplicates #${keptNumber}, so it is closed automatically.`,
    });
  }
  opens.sort(bySeverityThenKey);
  updates.sort(bySeverityThenKey);
  closes.sort((a, b) => a.key.localeCompare(b.key) || a.number - b.number);
  const all = [...opens, ...closes, ...updates];
  return { run: all.slice(0, limit), deferred: all.slice(limit) };
}

// ---------------------------------------------------------------------------------------------- main

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 * @param {typeof fetch} fetchImpl
 * @param {{out?: (line: string) => void, err?: (line: string) => void}} [io]
 */
export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = globalThis.fetch,
  io = {}
) {
  const token = env.GITHUB_TOKEN || '';
  const scrub = text =>
    token ? String(text).split(token).join('***') : String(text);
  const out = line =>
    (io.out ?? (l => process.stdout.write(`${l}\n`)))(scrub(line));
  const err = line =>
    (io.err ?? (l => process.stderr.write(`${l}\n`)))(scrub(line));
  // `::warning::` makes it an annotation of the job; the text is ours and holds no input
  const notice = message => err(`::warning::ceviora-issues: ${message}`);
  const warn = message => {
    notice(message);
    return EXIT_OK;
  };

  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    out(USAGE);
    return EXIT_OK;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    err(`ceviora-issues: ${error.message}`);
    return EXIT_USAGE;
  }

  // C4: without a trustworthy input nothing is created, reopened or closed
  let findings;
  try {
    findings = validateFindings(
      JSON.parse(readFileSync(options.input, 'utf8')),
      options.source
    );
    if (findings.some(f => f.key.startsWith('group:')))
      throw new FindingsError('a key must not start with "group:"');
  } catch (error) {
    const reason =
      error instanceof FindingsError
        ? error.message
        : 'the input cannot be read as JSON';
    return warn(
      `no Issue was changed: the findings are missing or invalid (${reason})`
    );
  }

  let client;
  try {
    if (!token) throw new Error('GITHUB_TOKEN is not set');
    client = createClient({
      base: apiBaseFrom(env),
      repo: repositoryFrom(env),
      token,
      fetchImpl,
      botLogin: options.botLogin,
    });
  } catch (error) {
    return warn(`no Issue was changed: ${error.message}`);
  }

  try {
    // C1 / C2: from the API. A failed lookup is "do not create".
    const decision = creationDecision(
      await client.getRepository(),
      env,
      options.allowPublic
    );
    if (!decision.create) {
      out(
        `ceviora-issues: no Issue is created (${decision.reason}). ${findings.length} finding(s), ${new Set(findings.map(f => f.key)).size} key(s).`
      );
      return EXIT_OK;
    }

    const open = await client.listIssues('open');
    // Not seeing every open Issue would mean duplicates and missed closes
    if (open.truncated)
      throw new GithubApiError(
        `more than ${MAX_PAGES * PAGE_SIZE} open "${LABEL}" Issues exist: nothing was changed`
      );
    const closed = await client.listIssues('closed');
    if (closed.truncated) {
      notice(
        `more than ${MAX_PAGES * PAGE_SIZE} closed "${LABEL}" Issues exist: only the newest are known, so a finding whose closed Issue is older may get a new Issue instead of a reopened one`
      );
    }
    const { byKey, duplicates } = indexExisting(
      [...open.items, ...closed.items],
      options.source,
      options.botLogin
    );
    const { run, deferred } = planOperations(
      buildIssues(findings, options.source),
      byKey,
      duplicates,
      MAX_OPERATIONS,
      options.source
    );
    const done = { create: 0, reopen: 0, close: 0, update: 0 };
    for (const op of run) {
      if (op.type === 'create') await client.create(op.issue);
      else if (op.type === 'reopen')
        await client.update(op.number, op.update ? op.issue : null, 'open');
      else if (op.type === 'update')
        await client.update(op.number, op.issue, null);
      else await client.close(op.number, op.comment);
      done[op.type]++;
    }
    out(
      `ceviora-issues: ${options.source}: created ${done.create}, reopened ${done.reopen}, closed ${done.close}, updated ${done.update}.`
    );
    if (deferred.length > 0)
      out(
        `ceviora-issues: at most ${MAX_OPERATIONS} changes per run; ${deferred.length} wait for the next run.`
      );
  } catch (error) {
    return warn(
      `the Issues could not be synchronized: ${error instanceof GithubApiError ? error.message : 'unexpected error'}`
    );
  }
  return EXIT_OK;
}
