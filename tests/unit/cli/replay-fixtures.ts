// Fixtures for the incident card tests: definitions, runs and collections in the shape `ceviora-replay collect` writes.
import { vi } from 'vitest';
import { validateIncident } from '../../../cli/lib/replay-incident.mjs';
import { buildCard } from '../../../cli/lib/replay-card.mjs';

export const SHA = 'a'.repeat(40);
export const SHA2 = 'b'.repeat(40);
export const BAD_SHA = '0e58ed8671d6b60d0890c21b07f8835ace038e67';
export const NOW = Date.parse('2026-11-14T00:00:00Z');
export const START = '2025-03-14T00:00:00Z';
export const END = '2025-03-15T00:00:00Z';
export const WF = '.github/workflows/ci.yml';

export const incident = (over: Record<string, unknown> = {}) =>
  validateIncident({
    schema: 'ceviora-incident/1',
    id: 'test-incident',
    title: 'Test incident',
    kind: 'action',
    period: { start: START, end: END },
    match: {
      action: {
        repo: 'tj-actions/changed-files',
        maliciousShas: [BAD_SHA],
        mutableRefsAffected: true,
      },
    },
    variants: {
      readsRunnerMemory: false,
      wiper: false,
      selfPropagating: false,
    },
    steps: [{ text: 'Revoke it' }],
    sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
    ...over,
  });

export const npmIncident = (over: Record<string, unknown> = {}) =>
  incident({
    kind: 'npm-campaign',
    match: { npm: ['keyv@6.0.0', '@cacheable/utils@2.5.1'] },
    ...over,
  });

export const run = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  attempt: 1,
  workflowPath: WF,
  event: 'push',
  headSha: SHA,
  createdAt: '2025-03-14T10:00:00.000Z',
  baseSha: null as string | null,
  dependabot: false,
  fork: false,
  ...over,
});

export const workflow = (steps: string, extra = '') =>
  `name: ci\non: push\n${extra}jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;
export const usesStep = (ref: string) => `      - uses: ${ref}\n`;

/** The collection format: file contents are kept once, and `files` points at them. */
export function pack(files: Record<string, string | null>) {
  const contents: Record<string, string> = {};
  const ids = new Map<string, string>();
  const refs: Record<string, string | null> = {};
  for (const [key, text] of Object.entries(files)) {
    if (text === null) {
      refs[key] = null;
      continue;
    }
    if (!ids.has(text)) {
      ids.set(text, `c${ids.size + 1}`);
      contents[ids.get(text)!] = text;
    }
    refs[key] = ids.get(text)!;
  }
  return { contents, files: refs };
}

export function collection(
  runs: ReturnType<typeof run>[],
  files: Record<string, string | null>,
  over: Record<string, unknown> = {}
) {
  const jobs: Record<string, unknown> = {};
  for (const r of runs)
    jobs[r.id] = [
      {
        id: r.id,
        name: 'build',
        conclusion: 'success',
        attempt: 1,
        startedAt: null,
      },
    ];
  return {
    schema: 'ceviora-replay-collection/1',
    repository: 'o/r',
    visibility: 'private',
    repoCreatedAt: '2020-01-01T00:00:00.000Z',
    incidentId: 'test-incident',
    period: { start: START, end: END },
    window: { start: '2025-02-12T00:00:00Z', end: END },
    collectedAt: '2026-11-14T00:00:00.000Z',
    durationMs: 12,
    complete: true,
    errors: [],
    apiCalls: 4,
    retention: { olderRunFound: true },
    runs,
    jobs,
    ...pack(files),
    ...over,
  };
}

export const card = (
  runs: ReturnType<typeof run>[],
  files: Record<string, string | null>,
  inc = incident(),
  extra: Record<string, unknown> = {}
) =>
  buildCard({
    collection: collection(runs, files),
    incident: inc,
    now: NOW,
    ...extra,
  });

export const wfFile = (text: string, sha = SHA) => ({ [`${sha}:${WF}`]: text });

// ------------------------------------------------------------------------------------------- a fake GitHub (collect)

export const PAT = 'ghp_TESTTOKENVALUE';

/** A run as the run-list API returns it (an actor's login is there on purpose: the collector must not keep it). */
export const ghRun = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  run_attempt: 1,
  path: '.github/workflows/ci.yml',
  event: 'push',
  head_sha: SHA,
  created_at: '2025-03-14T10:00:00Z',
  conclusion: 'success',
  actor: { login: 'octocat-the-actor' },
  triggering_actor: { login: 'octocat-the-actor' },
  repository: { full_name: 'o/r' },
  head_repository: { full_name: 'o/r' },
  ...over,
});

export const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

export type Call = { url: URL; init: RequestInit };

/**
 * A fake GitHub for `collect`. `files` is keyed `<owner/name>:<path>` (or just `<path>` for o/r); anything else is a 404.
 * `repos` gives another repository's metadata (default: public). `on` may answer any request first; `total` decides
 * the `total_count` of a run list.
 */
export function fakeGithub(opts: {
  runs?: unknown[];
  total?: (query: URLSearchParams) => number;
  on?: (url: URL, n: number) => Response | undefined;
  files?: Record<string, string | null>;
  jobs?: Record<string, unknown>;
  failJobsFor?: number;
  visibility?: string;
  repos?: Record<string, Record<string, unknown>>;
}) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: string | URL, init: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const custom = opts.on?.(url, calls.length);
    if (custom) return custom;
    const m = /^(?:\/api\/v3)?\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(
      url.pathname
    );
    if (!m) return new Response('{}', { status: 418 });
    const repo = m[1];
    const rest = m[2] ?? '';
    if (rest === '') {
      return repo === 'o/r'
        ? json({
            visibility: opts.visibility ?? 'private',
            created_at: '2020-01-01T00:00:00Z',
          })
        : json(opts.repos?.[repo] ?? { visibility: 'public' });
    }
    if (rest === '/actions/runs') {
      const runs = opts.runs ?? [];
      const probe = url.searchParams.get('per_page') === '1';
      const total = opts.total
        ? opts.total(url.searchParams)
        : probe
          ? 1
          : runs.length;
      return json({
        total_count: total,
        workflow_runs: probe || total > 1000 ? [] : runs,
      });
    }
    const jobs = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest);
    if (jobs) {
      if (Number(jobs[1]) === opts.failJobsFor)
        return new Response('{}', { status: 500 });
      return json({
        jobs: opts.jobs?.[jobs[1]] ?? [
          {
            id: 9,
            name: 'build',
            conclusion: 'success',
            run_attempt: 1,
            started_at: '2025-03-14T10:00:00Z',
            completed_at: '2025-03-14T10:05:00Z',
            steps: [],
            runner_name: 'x',
          },
        ],
      });
    }
    if (rest.startsWith('/contents/')) {
      const path = decodeURIComponent(rest.slice('/contents/'.length));
      const text =
        opts.files?.[`${repo}:${path}`] ??
        (repo === 'o/r' ? opts.files?.[path] : undefined);
      return text === undefined || text === null
        ? new Response('{"message":"Not Found"}', { status: 404 })
        : new Response(text, { status: 200 });
    }
    return new Response('{}', { status: 418 });
  });
  return { calls, fetchImpl };
}

/** `<owner/name>/<path>@<ref>` of every file request. */
export const contentCalls = (calls: Call[]) =>
  calls
    .filter(c => c.url.pathname.includes('/contents/'))
    .map(
      c =>
        `${c.url.pathname.replace(/^\/repos\//, '').replace('/contents', '')}@${c.url.searchParams.get('ref')}`
    );
