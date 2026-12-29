/**
 * The GitHub API client of the sync worker (ADR-0026 section 3). The boundary, in one place:
 *
 * - The origin is fixed (`https://api.github.com`); a redirect is never followed (a 3xx is an error), and no URL found
 *   in a response (`download_url`, `git_url`, ...) is ever fetched: every path is built here from numeric ids and
 *   hex shas.
 * - Only the requests in ALLOWED (method + path pattern + the query keys it may carry) can be sent; anything else
 *   throws before a socket is opened. A route is tied to the credential it needs (the App's JWT or an installation
 *   token), so a token cannot be sent to the wrong kind of endpoint.
 * - Every body is read with `readLimitedResponse` and a per-route byte cap, under a timeout.
 * - The installation token is made per job, narrowed to the repositories and to contents / metadata read, and is held
 *   by the caller in memory only. Neither a token nor a response body is put into an error or a log.
 *
 * `fetch` is injected, so tests never touch the network. Importing this file connects to nothing.
 */
import { z } from 'zod';
import { readLimitedResponse } from '@/lib/http/read-limited-response';
// The API version and the User-Agent are the web client's too (one definition: a pure module of the web side)
import { GITHUB_API_VERSION, GITHUB_HEADERS } from '@/app/lib/github/schemas';
import {
  hasUsableRetryAfter,
  isTemporaryLimit,
} from '@/app/lib/github/temporary-limit';

export const GITHUB_API_ORIGIN = 'https://api.github.com';
export { GITHUB_API_VERSION };
export const GITHUB_TIMEOUT_MS = 20_000;
/** Largest lockfile read (a blob). Larger is `too-large`, never truncated. */
export const MAX_LOCKFILE_BYTES = 10 * 1024 * 1024;
/** Largest workflow or action file read (the CLI's `LIMITS.fileBytes`; ADR-0028 section 1). */
export const MAX_WORKFLOW_FILE_BYTES = 1024 * 1024;
/** Largest `.github` listing read (the recursive tree of `.github` only). */
export const MAX_GITHUB_TREE_BYTES = 4 * 1024 * 1024;

export type GithubErrorKind =
  | 'not-allowed'
  | 'unauthorized'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  | 'rate-limited'
  | 'redirect'
  | 'too-large'
  | 'timeout'
  | 'network'
  | 'server'
  | 'bad-response';

export interface RateLimitInfo {
  /**
   * primary: the installation token's hourly budget is spent; secondary: GitHub asks everyone to slow down; app: the
   * budget of the App's own JWT is spent (it is one budget for the whole App).
   */
  limit: 'primary' | 'secondary' | 'app';
  /** How long GitHub says to wait (`retry-after`, else `x-ratelimit-reset`); undefined when it did not say. */
  retryAfterMs?: number;
  /** A secondary limit that came with an empty budget: how long the installation of the token waits as well. */
  installationWaitMs?: number;
  /** An `app` limit that came with a usable `retry-after`: GitHub's secondary rule applies to it as well. */
  alsoSecondary?: boolean;
}

/** Carries only a kind and a status code (and a wait time): never a token, a body or a URL. */
export class GithubApiError extends Error {
  readonly retryAfterMs?: number;
  readonly limit?: RateLimitInfo['limit'];
  readonly installationWaitMs?: number;
  readonly alsoSecondary?: boolean;
  constructor(
    readonly kind: GithubErrorKind,
    readonly status?: number,
    rate?: RateLimitInfo
  ) {
    super(`github api: ${kind}${status ? ` (${status})` : ''}`);
    this.retryAfterMs = rate?.retryAfterMs;
    this.limit = rate?.limit;
    this.installationWaitMs = rate?.installationWaitMs;
    this.alsoSecondary = rate?.alsoSecondary;
  }
}

type Auth = 'app' | 'installation';

interface Route {
  name: string;
  method: 'GET' | 'POST';
  path: RegExp;
  auth: Auth;
  /** The query keys the request may carry (digits only, unless `queryValues` gives the key its own rule). */
  query: readonly string[];
  /** A key's own rule for its value (a whole-value pattern). */
  queryValues?: Readonly<Record<string, RegExp>>;
  /**
   * Matched only when a request names it (`send`'s `route`, used by one dedicated method): the generic allowlist check
   * (`isAllowedRequest`) never matches it, so a recursive listing or the smaller blob cap is reachable from one method only.
   */
  namedOnly?: boolean;
  maxBytes: number;
}

const ID = '[1-9][0-9]{0,17}';
const SHA = '(?:[0-9a-f]{40}|[0-9a-f]{64})';
const BRANCH = '[A-Za-z0-9_][A-Za-z0-9._/+-]{0,199}';

/** The allowlist. `/repositories/{id}/...` never carries a name, so a rename or a transfer cannot make a 301. */
export const ALLOWED_ROUTES: readonly Route[] = [
  {
    name: 'installation-token',
    method: 'POST',
    path: new RegExp(`^/app/installations/${ID}/access_tokens$`),
    auth: 'app',
    query: [],
    maxBytes: 64 * 1024,
  },
  {
    name: 'installation',
    method: 'GET',
    path: new RegExp(`^/app/installations/${ID}$`),
    auth: 'app',
    query: [],
    maxBytes: 64 * 1024,
  },
  {
    name: 'installation-repositories',
    method: 'GET',
    path: /^\/installation\/repositories$/,
    auth: 'installation',
    query: ['per_page', 'page'],
    maxBytes: 1024 * 1024,
  },
  {
    name: 'repository',
    method: 'GET',
    path: new RegExp(`^/repositories/${ID}$`),
    auth: 'installation',
    query: [],
    maxBytes: 256 * 1024,
  },
  {
    // The default branch's head, by the branch name GitHub reported for this id (checked by `isSafeBranch`). The
    // response is an object id only: unlike `commits`, it carries no author or committer.
    name: 'branch-ref',
    method: 'GET',
    path: new RegExp(`^/repositories/${ID}/git/ref/heads/${BRANCH}$`),
    auth: 'installation',
    query: [],
    maxBytes: 64 * 1024,
  },
  {
    name: 'tree',
    method: 'GET',
    path: new RegExp(`^/repositories/${ID}/git/trees/${SHA}$`),
    auth: 'installation',
    query: [],
    maxBytes: 4 * 1024 * 1024,
  },
  {
    name: 'blob',
    method: 'GET',
    path: new RegExp(`^/repositories/${ID}/git/blobs/${SHA}$`),
    auth: 'installation',
    query: [],
    maxBytes: MAX_LOCKFILE_BYTES,
  },
  {
    // The `.github` directory's listing (ADR-0028 section 1). The path has the shape of `tree`; only this route may carry
    // `recursive`, and only `getGithubTree` builds it, from the sha of the root tree's `.github` entry (a tree), so the
    // root commit can never be listed recursively.
    name: 'tree-recursive',
    method: 'GET',
    path: new RegExp(`^/repositories/${ID}/git/trees/${SHA}$`),
    auth: 'installation',
    query: ['recursive'],
    queryValues: { recursive: /^1$/ },
    namedOnly: true,
    maxBytes: MAX_GITHUB_TREE_BYTES,
  },
  {
    // A workflow or action file. Same path as `blob`, with the smaller cap; `getWorkflowBlob` picks it by name.
    name: 'workflow-blob',
    method: 'GET',
    path: new RegExp(`^/repositories/${ID}/git/blobs/${SHA}$`),
    auth: 'installation',
    query: [],
    namedOnly: true,
    maxBytes: MAX_WORKFLOW_FILE_BYTES,
  },
];

/**
 * The route a request matches, or null. `target` is a path with an optional query (never a full URL). With `name`, only
 * that route is tried (two routes may share a path and differ in their byte cap).
 */
export function matchRoute(
  method: string,
  target: string,
  name?: string
): Route | null {
  if (!target.startsWith('/') || target.startsWith('//')) return null;
  // No percent-encoding, backslash or dot segment: a path is only what the builders below produce
  if (
    /[%\\#\s]/.test(target) ||
    target.includes('//', 1) ||
    /(^|\/)\.\.?(\/|\?|$)/.test(target)
  )
    return null;
  const [path, rawQuery, ...extra] = target.split('?');
  if (extra.length > 0) return null;
  // The query, split once: `key=value` pairs, each with exactly one `=`
  const pairs =
    rawQuery === undefined ? [] : rawQuery.split('&').map(p => p.split('='));
  if (pairs.some(p => p.length !== 2)) return null;
  const keys = pairs.map(([key]) => key);
  // A key given twice is not a query any builder here produces
  if (new Set(keys).size !== keys.length) return null;
  // Routes that share a path are told apart by name: `tree-recursive` and `workflow-blob` are `namedOnly`
  const route = ALLOWED_ROUTES.find(
    r =>
      (name === undefined ? !r.namedOnly : r.name === name) &&
      r.method === method &&
      r.path.test(path) &&
      keys.every(k => r.query.includes(k)) &&
      (r.queryValues === undefined ||
        Object.keys(r.queryValues).every(k => keys.includes(k)))
  );
  if (!route) return null;
  // The branch of a ref path obeys the same rule as the one that is sent as the contract's `ref`
  if (
    route.name === 'branch-ref' &&
    !isSafeBranch(path.split('/ref/heads/')[1])
  )
    return null;
  for (const [key, value] of pairs)
    if (!(route.queryValues?.[key] ?? /^[0-9]{1,6}$/).test(value)) return null;
  return route;
}

export const isAllowedRequest = (method: string, target: string): boolean =>
  matchRoute(method, target) !== null;

/**
 * A branch name that may go into a path and into the contract's `ref` (same rule as `isSafeRef` in
 * cli/lib/replay-paths.mjs, and inside `^[\w./@+-]+$` of the check contract): no `..`, no `//`, no leading `-` or `.`.
 * Decided here, before GitHub is asked anything about it.
 */
export function isSafeBranch(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    new RegExp(`^${BRANCH}$`).test(value) &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.endsWith('/')
  );
}

export interface GithubClientOptions {
  now?: () => number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const Sha = z.string().regex(new RegExp(`^${SHA}$`));

const TokenResponse = z.object({
  token: z.string().min(1).max(512),
  expires_at: z.string().max(40),
});

const RepositoriesResponse = z.object({
  total_count: z.number().int().min(0),
  repositories: z.array(
    z.object({
      id: z.number().int().positive(),
      full_name: z.string().min(3).max(140),
      private: z.boolean(),
      default_branch: z.string().min(1).max(255),
    })
  ),
});

const RepositoryResponse = z.object({
  full_name: z.string().min(3).max(140),
  private: z.boolean(),
  default_branch: z.string().min(1).max(255),
});

const RefResponse = z.object({ object: z.object({ sha: Sha }) });

const TreeResponse = z.object({
  truncated: z.boolean(),
  tree: z.array(
    z.object({
      path: z.string().max(1024),
      type: z.string().max(16),
      sha: Sha,
      size: z.number().int().min(0).optional(),
      mode: z.string().max(8).optional(),
    })
  ),
});

/** An entry of the root tree, as `getTree` returns it. */
export type RootTreeEntry = z.infer<typeof TreeResponse>['tree'][number];

const InstallationResponse = z.object({
  id: z.number().int().positive(),
  suspended_at: z.string().nullable().optional(),
  account: z.object({ id: z.number().int().positive() }).passthrough(),
});

/** A GitHub numeric id as a path segment: only a safe, positive integer. */
function idSegment(id: bigint | string): string {
  const text = typeof id === 'bigint' ? id.toString() : id;
  if (!/^[1-9][0-9]{0,17}$/.test(text)) throw new GithubApiError('not-allowed');
  return text;
}

export class GithubClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: GithubClientOptions = {}) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? GITHUB_TIMEOUT_MS;
  }

  /** The only request path: allowlist, fixed origin, no redirect, capped body, timeout. */
  private async send(
    method: 'GET' | 'POST',
    target: string,
    credential: { auth: Auth; token: string },
    options: { body?: unknown; raw?: boolean; route?: string } = {}
  ): Promise<Buffer> {
    const route = matchRoute(method, target, options.route);
    if (!route || route.auth !== credential.auth)
      throw new GithubApiError('not-allowed');
    const url = new URL(target, GITHUB_API_ORIGIN);
    if (url.origin !== GITHUB_API_ORIGIN)
      throw new GithubApiError('not-allowed');

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          ...GITHUB_HEADERS,
          authorization: `Bearer ${credential.token}`,
          ...(options.raw ? { accept: 'application/vnd.github.raw+json' } : {}),
          ...(options.body !== undefined
            ? { 'content-type': 'application/json' }
            : {}),
        },
        ...(options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : {}),
      });
    } catch (error) {
      throw new GithubApiError(
        (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'network'
      );
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new GithubApiError('redirect', response.status);
    }
    if (response.status >= 400)
      throw await this.failureOf(response, credential.auth);
    try {
      return await readLimitedResponse(
        response,
        route.maxBytes,
        () => new GithubApiError('too-large')
      );
    } catch (error) {
      if (error instanceof GithubApiError) throw error;
      throw new GithubApiError(
        (error as Error)?.name === 'TimeoutError' ? 'timeout' : 'network'
      );
    }
  }

  /**
   * The error for a 4xx / 5xx response. A 403 with no `retry-after` and no empty budget can still be a secondary limit
   * (GitHub says so in the message), so that one body, and only that one, is read: up to 4 KiB, never stored or logged.
   * A body that cannot be read or is longer than that leaves the 403 a `forbidden`.
   */
  private async failureOf(
    response: Response,
    auth: Auth
  ): Promise<GithubApiError> {
    let message: string | undefined;
    if (
      response.status === 403 &&
      // the header half of the shared rule: only a 403 the headers do not already mark as a limit needs its body read
      !isTemporaryLimit(403, response.headers, undefined)
    ) {
      message = await readLimitedResponse(
        response,
        ERROR_BODY_MAX_BYTES,
        () => new GithubApiError('too-large')
      )
        .then(buffer => messageOf(buffer.toString('utf8')))
        .catch(() => undefined);
    }
    await response.body?.cancel().catch(() => undefined);
    return errorOfResponse(response, this.now(), message, auth);
  }

  private async json<T>(schema: z.ZodType<T>, buffer: Buffer): Promise<T> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch {
      throw new GithubApiError('bad-response');
    }
    const result = schema.safeParse(parsed);
    if (!result.success) throw new GithubApiError('bad-response');
    return result.data;
  }

  /**
   * An installation token for one job: narrowed to `repositoryIds` (omitted only to list the installation's own
   * repositories) and to contents / metadata read. The caller keeps it in memory for the job and drops it.
   */
  async createInstallationToken(
    appJwt: string,
    installationId: bigint,
    scope: { repositoryIds?: bigint[]; contents: boolean }
  ): Promise<string> {
    const ids = scope.repositoryIds?.map(id => {
      const n = Number(idSegment(id));
      if (!Number.isSafeInteger(n)) throw new GithubApiError('not-allowed');
      return n;
    });
    const buffer = await this.send(
      'POST',
      `/app/installations/${idSegment(installationId)}/access_tokens`,
      { auth: 'app', token: appJwt },
      {
        body: {
          ...(ids ? { repository_ids: ids } : {}),
          permissions: {
            metadata: 'read',
            ...(scope.contents ? { contents: 'read' } : {}),
          },
        },
      }
    );
    return (await this.json(TokenResponse, buffer)).token;
  }

  /** The installation as GitHub reports it now (for installation.deleted / suspend hints). */
  async getInstallation(appJwt: string, installationId: bigint) {
    const buffer = await this.send(
      'GET',
      `/app/installations/${idSegment(installationId)}`,
      { auth: 'app', token: appJwt }
    );
    const parsed = await this.json(InstallationResponse, buffer);
    return { suspended: Boolean(parsed.suspended_at) };
  }

  async listRepositories(token: string, limit: number) {
    const buffer = await this.send(
      'GET',
      `/installation/repositories?per_page=${Math.min(100, Math.max(1, limit))}&page=1`,
      { auth: 'installation', token }
    );
    const parsed = await this.json(RepositoriesResponse, buffer);
    return {
      total: parsed.total_count,
      repositories: parsed.repositories.map(r => ({
        githubRepositoryId: BigInt(r.id),
        fullName: r.full_name,
        private: r.private,
        defaultBranch: r.default_branch,
      })),
    };
  }

  /** The repository's current name, visibility and default branch (the branch is checked by the caller). */
  async getRepository(token: string, repositoryId: bigint) {
    const buffer = await this.send(
      'GET',
      `/repositories/${idSegment(repositoryId)}`,
      { auth: 'installation', token }
    );
    const parsed = await this.json(RepositoryResponse, buffer);
    return {
      fullName: parsed.full_name,
      private: parsed.private,
      defaultBranch: parsed.default_branch,
    };
  }

  /** The commit sha a branch points to, or null when it does not exist (an empty repository). */
  async getBranchHead(
    token: string,
    repositoryId: bigint,
    branch: string
  ): Promise<string | null> {
    if (!isSafeBranch(branch)) throw new GithubApiError('not-allowed');
    try {
      const buffer = await this.send(
        'GET',
        `/repositories/${idSegment(repositoryId)}/git/ref/heads/${branch}`,
        { auth: 'installation', token }
      );
      return (await this.json(RefResponse, buffer)).object.sha;
    } catch (error) {
      if (error instanceof GithubApiError && error.kind === 'not-found')
        return null;
      throw error;
    }
  }

  /**
   * The entries of one tree (not recursive); `truncated` means GitHub cut the list. `treeSha` is the head COMMIT sha:
   * `git/trees/{sha}` is documented to take a tree sha, and is expected to resolve a commit sha to its tree (so that
   * `git/commits/{sha}`, which returns the author and committer, is never called). To be confirmed in the spike
   * (ADR-0026 section 9); if it does not resolve, the route for `git/commits/{sha}` has to be added to ALLOWED_ROUTES.
   */
  async getTree(token: string, repositoryId: bigint, treeSha: string) {
    const buffer = await this.send(
      'GET',
      `/repositories/${idSegment(repositoryId)}/git/trees/${treeSha}`,
      { auth: 'installation', token }
    );
    return this.json(TreeResponse, buffer);
  }

  /**
   * The listing of `.github`, recursively (ADR-0028 section 1). Takes the root tree's entry itself, and only one named
   * `.github` of type `tree`: the commit, the root tree or any other directory can never be listed recursively.
   */
  async getGithubTree(
    token: string,
    repositoryId: bigint,
    entry: Pick<RootTreeEntry, 'path' | 'type' | 'sha'>
  ) {
    if (
      entry.path !== '.github' ||
      entry.type !== 'tree' ||
      !new RegExp(`^${SHA}$`).test(entry.sha)
    )
      throw new GithubApiError('not-allowed');
    const buffer = await this.send(
      'GET',
      `/repositories/${idSegment(repositoryId)}/git/trees/${entry.sha}?recursive=1`,
      { auth: 'installation', token },
      { route: 'tree-recursive' }
    );
    return this.json(TreeResponse, buffer);
  }

  /** A workflow or action file's raw bytes (up to MAX_WORKFLOW_FILE_BYTES; `too-large` beyond). */
  getWorkflowBlob(
    token: string,
    repositoryId: bigint,
    blobSha: string
  ): Promise<Buffer> {
    return this.send(
      'GET',
      `/repositories/${idSegment(repositoryId)}/git/blobs/${blobSha}`,
      { auth: 'installation', token },
      { raw: true, route: 'workflow-blob' }
    );
  }

  /** A blob's raw bytes (any size up to MAX_LOCKFILE_BYTES; `too-large` beyond). */
  getBlob(
    token: string,
    repositoryId: bigint,
    blobSha: string
  ): Promise<Buffer> {
    return this.send(
      'GET',
      `/repositories/${idSegment(repositoryId)}/git/blobs/${blobSha}`,
      { auth: 'installation', token },
      { raw: true }
    );
  }
}

function statusKind(status: number): GithubErrorKind {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404 || status === 410) return 'not-found';
  if (status === 409) return 'conflict';
  return status >= 500 ? 'server' : 'bad-response';
}

const ERROR_BODY_MAX_BYTES = 4096;
const MIN_WAIT_MS = 1000;
const MAX_WAIT_MS = 60 * 60 * 1000;
const DEFAULT_WAIT_MS = 60 * 1000;

/** The wait until `x-ratelimit-reset` alone (epoch seconds); undefined when it is absent or not a number. */
function resetWaitMs(headers: Headers, nowMs: number): number | undefined {
  const reset = Number(headers.get('x-ratelimit-reset'));
  return headers.has('x-ratelimit-reset') && Number.isFinite(reset)
    ? reset * 1000 - nowMs
    : undefined;
}

/** The wait GitHub asked for: `retry-after` (seconds), else `x-ratelimit-reset` (epoch seconds); clamped. */
export function waitFromHeaders(headers: Headers, nowMs: number): number {
  const after = Number(headers.get('retry-after'));
  const resetMs = resetWaitMs(headers, nowMs);
  let ms = DEFAULT_WAIT_MS;
  if (headers.has('retry-after') && Number.isFinite(after) && after >= 0)
    ms = after * 1000;
  else if (resetMs !== undefined) ms = resetMs;
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ms));
}

/** The `message` of a JSON error body, when it is a string; anything else is not a message. */
function messageOf(text: string): string | undefined {
  try {
    const message = (JSON.parse(text) as { message?: unknown } | null)?.message;
    return typeof message === 'string' ? message : undefined;
  } catch {
    return undefined;
  }
}

/** The wait for an empty budget whose `retry-after` cannot be used: a minute, or the time to the reset if longer; at most an hour. */
function emptyBudgetWaitMs(headers: Headers, nowMs: number): number {
  return Math.min(
    MAX_WAIT_MS,
    Math.max(DEFAULT_WAIT_MS, resetWaitMs(headers, nowMs) ?? 0)
  );
}

/**
 * The wait of an empty budget (`x-ratelimit-remaining: 0`): not before the reset (GitHub's primary rule), and not before
 * a usable `retry-after` (its secondary rule) when there is one; the longer of them applies. A `retry-after` that was
 * sent but cannot be used (empty, 0, not a number) counts for a minute at least; one that was not sent leaves the reset.
 */
function emptyBudgetWait(headers: Headers, nowMs: number): number {
  if (hasUsableRetryAfter(headers))
    return Math.max(
      waitFromHeaders(headers, nowMs),
      emptyBudgetWaitMs(headers, nowMs)
    );
  return headers.has('retry-after')
    ? emptyBudgetWaitMs(headers, nowMs)
    : waitFromHeaders(headers, nowMs);
}

/**
 * Which limit it is and how long to wait. With budget left it is a secondary limit that GitHub applies to the App as a
 * whole (the `retry-after`, else a minute). With an empty budget the wait is `emptyBudgetWait`, and it falls on what
 * the budget belongs to: the App's JWT is one budget for the App (limit `app`: everything waits); an installation
 * token's budget is that installation's (primary: only it waits), except that a usable `retry-after` is also a
 * secondary limit, which pauses the App for that many seconds while the installation waits for the longer wait.
 */
function classifyLimit(
  headers: Headers,
  nowMs: number,
  auth: Auth
): RateLimitInfo {
  if (headers.get('x-ratelimit-remaining') !== '0')
    return {
      limit: 'secondary',
      retryAfterMs: hasUsableRetryAfter(headers)
        ? waitFromHeaders(headers, nowMs)
        : DEFAULT_WAIT_MS,
    };
  const wait = emptyBudgetWait(headers, nowMs);
  if (auth === 'app')
    return {
      limit: 'app',
      retryAfterMs: wait,
      ...(hasUsableRetryAfter(headers) ? { alsoSecondary: true } : {}),
    };
  if (!hasUsableRetryAfter(headers))
    return { limit: 'primary', retryAfterMs: wait };
  return {
    limit: 'secondary',
    retryAfterMs: waitFromHeaders(headers, nowMs),
    installationWaitMs: wait,
  };
}

/**
 * The error for a 4xx / 5xx response. A rate limit is a 429, or a 403 with `retry-after`, an empty budget, or (when the
 * caller read the body of a 403 that has neither) a message that names the secondary limit; `classifyLimit` says which
 * limit it is and how long to wait. A secondary limit without a usable `retry-after` is not retried in less than a minute.
 */
export function errorOfResponse(
  response: Pick<Response, 'status' | 'headers'>,
  nowMs: number,
  message?: string,
  auth: Auth = 'installation'
): GithubApiError {
  const { status, headers } = response;
  if (!isTemporaryLimit(status, headers, message))
    return new GithubApiError(statusKind(status), status);
  return new GithubApiError(
    'rate-limited',
    status,
    classifyLimit(headers, nowMs, auth)
  );
}
