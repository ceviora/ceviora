// @vitest-environment node
// PTL-4: a secret that is no longer reported may only have been deleted from the file, not revoked, so a `secrets`
// Issue is never closed automatically. The other sources still close, and duplicates are still closed everywhere.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildIssues,
  main,
  planOperations,
} from '../../../cli/lib/github-issues.mjs';

const dir = mkdtempSync(join(tmpdir(), 'ceviora-issues-secrets-'));
const TOKEN = ['ghs', 'faketoken', '987654'].join('_');

const marker = (key: string, source: string) =>
  `<!-- ceviora:source=${source} -->\n<!-- ceviora:key=${key} -->\n`;
const finding = (source: string, key: string) => ({
  source,
  key,
  title: `title ${key}`,
  body: `body ${key}`,
  severity: 'high',
});

interface Issue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  state_reason: string | null;
  labels: { name: string }[];
  user: { login: string };
}

function fakeGithub(initial: { number: number; body: string }[]) {
  const issues: Issue[] = initial.map(i => ({
    number: i.number,
    title: 't',
    body: i.body,
    state: 'open',
    state_reason: null,
    labels: [{ name: 'ceviora' }],
    user: { login: 'github-actions[bot]' },
  }));
  const writes: { method: string; url: string }[] = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const fetchImpl = async (
    url: string,
    init: { method?: string; body?: string } = {}
  ) => {
    const method = init.method ?? 'GET';
    const u = new URL(url);
    if (method === 'GET') {
      if (u.pathname.endsWith('/issues')) {
        const state = u.searchParams.get('state');
        return json(
          u.searchParams.get('page') === '1'
            ? issues.filter(i => i.state === state)
            : []
        );
      }
      return json({
        private: true,
        default_branch: 'main',
        visibility: 'private',
      });
    }
    writes.push({ method, url: u.pathname });
    const m = /\/issues\/(\d+)$/.exec(u.pathname);
    if (method === 'PATCH' && m) {
      const issue = issues.find(i => i.number === Number(m[1]))!;
      Object.assign(issue, JSON.parse(init.body ?? '{}'));
    }
    return json({ number: 99 });
  };
  return { issues, writes, fetchImpl: fetchImpl as unknown as typeof fetch };
}

async function sync(
  source: string,
  findings: unknown[],
  github: ReturnType<typeof fakeGithub>
) {
  const input = join(dir, `f-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(input, JSON.stringify(findings));
  const out: string[] = [];
  await main(
    ['sync', '--input', input, '--source', source],
    {
      GITHUB_TOKEN: TOKEN,
      GITHUB_REPOSITORY: 'acme/app',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF_NAME: 'main',
      GITHUB_REF: 'refs/heads/main',
    },
    github.fetchImpl,
    { out: l => out.push(l), err: () => {} }
  );
  return out.join('\n');
}

describe('secrets Issues are not closed automatically', () => {
  it('keeps an open secrets Issue whose finding is no longer reported', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('summary:aws-access-key', 'secrets') },
    ]);
    const out = await sync('secrets', [], github);
    expect(github.issues[0].state).toBe('open');
    expect(github.writes).toHaveLength(0);
    expect(out).toContain('closed 0');
  });

  it('keeps the Issue of a changed key (a reformatted line) and still creates the new one', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('aws:abc', 'secrets') },
    ]);
    await sync('secrets', [finding('secrets', 'aws:def')], github);
    expect(github.issues[0].state).toBe('open');
    expect(github.writes.map(w => w.method)).toEqual(['POST']);
  });

  it('still closes the duplicates of a secrets key', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('dup', 'secrets') },
      { number: 2, body: marker('dup', 'secrets') },
    ]);
    await sync('secrets', [finding('secrets', 'dup')], github);
    expect(github.issues.map(i => i.state)).toEqual(['closed', 'open']);
  });

  it.each(['dependencies', 'workflows'])(
    'still closes a %s Issue that is no longer reported',
    async source => {
      const github = fakeGithub([{ number: 1, body: marker('gone', source) }]);
      await sync(source, [], github);
      expect(github.issues[0].state).toBe('closed');
    }
  );

  it('planOperations plans no close for secrets and one for another source', () => {
    const existing = new Map([
      ['gone', { number: 1, state: 'open', body: marker('gone', 'secrets') }],
    ]);
    expect(planOperations(new Map(), existing, [], 20, 'secrets').run).toEqual(
      []
    );
    expect(
      planOperations(new Map(), existing, [], 20, 'dependencies').run
    ).toHaveLength(1);
  });

  it('says in the Issue body that removing the secret does not revoke it', () => {
    const body = buildIssues(
      [finding('secrets', 'k'), { ...finding('secrets', 'g'), group: 'grp' }],
      'secrets'
    );
    for (const issue of body.values()) {
      expect(issue.body).toContain('does not revoke it');
      expect(issue.body).toContain('close this Issue by hand');
      expect(issue.body).not.toContain('is closed automatically');
    }
    const other = buildIssues([finding('dependencies', 'k')], 'dependencies');
    expect([...other.values()][0].body).toContain('is closed automatically');
  });
});

describe('planOperations fails closed on the source', () => {
  it.each([undefined, null, 'other'])('throws for the source %s', source => {
    const existing = new Map([
      ['gone', { number: 1, state: 'open', body: marker('gone', 'secrets') }],
    ]);
    // @ts-expect-error the argument is untyped JS; a caller may omit or garble it
    expect(() => planOperations(new Map(), existing, [], 20, source)).toThrow(
      /source must be one of/
    );
  });
});
