/** Reading the connections answer, and the two values that are put in an address (GitHub's install page, the next page). */
import { describe, expect, it } from 'vitest';
import { connection, repo } from '../helpers/github-fixtures';
import {
  atProjectLimit,
  hasPendingWork,
  isGithubInstallUrl,
  listIsSlow,
  parseResultCode,
  readConnections,
  readSyncStatus,
  repositorySwitch,
  statusTone,
} from '@/app/dashboard/settings/github/model';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'c-1',
  githubInstallationId: '4242',
  teamId: 't-1',
  accountLogin: 'acme',
  accountType: 'User',
  repositorySelection: 'all',
  state: 'active',
  repositoriesSyncPending: false,
  repositoriesSyncRequestedAt: null,
  role: 'OWNER',
  repositories: [
    {
      id: 'r-1',
      githubRepositoryId: '9',
      fullName: 'acme/web',
      private: false,
      defaultBranch: 'main',
      enabled: true,
      syncStatus: 'ok',
      lastSyncedAt: null,
      projectId: null,
      syncPending: false,
      projectDeleted: false,
    },
  ],
  ...over,
});

describe('readConnections', () => {
  it('reads a well-formed answer', () => {
    const items = readConnections({ installations: [row()] });
    expect(items).toHaveLength(1);
    expect(items?.[0]?.repositories[0]?.fullName).toBe('acme/web');
  });

  it.each([
    ['no list', {}],
    ['a role that is not one', { installations: [row({ role: 'ROOT' })] }],
    ['a state that is not one', { installations: [row({ state: 'gone' })] }],
    [
      'a repository without a flag',
      { installations: [row({ repositories: [{ id: 'r' }] })] },
    ],
  ])('treats %s as an error, not a crash', (_name, body) => {
    expect(readConnections(body)).toBeUndefined();
  });
});

describe('sync status', () => {
  it('reads known codes and turns anything else into unknown', () => {
    expect(readSyncStatus('ok')).toBe('ok');
    expect(readSyncStatus('OK')).toBe('unknown');
    expect(readSyncStatus(undefined)).toBe('unknown');
  });
  it('is the "ok" tone only for ok', () => {
    expect(statusTone('ok')).toBe('ok');
    for (const s of ['pending', 'no-lockfile', 'error', 'unknown'] as const)
      expect(statusTone(s)).not.toBe('ok');
  });
});

describe('parseResultCode', () => {
  it('accepts the codes of the callback and nothing else', () => {
    expect(parseResultCode('connected')).toBe('connected');
    expect(parseResultCode('<img src=x>')).toBeNull();
    expect(parseResultCode(null)).toBeNull();
  });
});

describe('isGithubInstallUrl', () => {
  it('accepts the install page of an App on github.com', () => {
    expect(
      isGithubInstallUrl(
        'https://github.com/apps/ceviora-dev/installations/new?state=abc'
      )
    ).toBe(true);
  });
  it('accepts the user authorization page on github.com (an account that already has the App)', () => {
    expect(
      isGithubInstallUrl(
        'https://github.com/login/oauth/authorize?client_id=Iv1.x&state=abc'
      )
    ).toBe(true);
  });
  it.each([
    'http://github.com/apps/x/installations/new',
    'http://github.com/login/oauth/authorize',
    'https://evil.example/login/oauth/authorize',
    'https://github.com/login/oauth/access_token',
    'https://github.com/login/oauth/authorize/x',
    'https://evil.example/apps/x/installations/new',
    'https://github.com.evil.example/apps/x/installations/new',
    'https://user@github.com/apps/x/installations/new',
    'https://github.com:8443/apps/x/installations/new',
    'javascript:alert(1)',
    '',
    null,
    42,
  ])('refuses %s', value => {
    expect(isGithubInstallUrl(value)).toBe(false);
  });
});

describe('hasPendingWork', () => {
  it('is true for a list being fetched, and for a repository that is on and waiting', () => {
    expect(
      hasPendingWork([connection({ repositoriesSyncPending: true })])
    ).toBe(true);
    expect(
      hasPendingWork([
        connection({
          repositories: [repo({ enabled: true, syncPending: true })],
        }),
      ])
    ).toBe(true);
  });
  it('is false for a repository that is off (nothing will pick it up) and for an inactive installation', () => {
    expect(
      hasPendingWork([
        connection({
          repositories: [repo({ enabled: false, syncPending: true })],
        }),
      ])
    ).toBe(false);
    expect(
      hasPendingWork([
        connection({ state: 'suspended', repositoriesSyncPending: true }),
      ])
    ).toBe(false);
  });
});

describe('atProjectLimit', () => {
  const rows = (n: number, enabled = true) =>
    Array.from({ length: n }, (_, i) => repo({ id: `r${i}`, enabled }));
  it('counts enabled repositories against 50', () => {
    expect(atProjectLimit(connection({ repositories: rows(49) }))).toBe(false);
    expect(atProjectLimit(connection({ repositories: rows(50) }))).toBe(true);
    expect(atProjectLimit(connection({ repositories: rows(80, false) }))).toBe(
      false
    );
  });
});

describe('listIsSlow', () => {
  const asked = '2026-11-15T03:00:00.000Z';
  const waiting = connection({
    repositoriesSyncPending: true,
    repositoriesSyncRequestedAt: asked,
  });
  it('is true only after ten minutes of waiting', () => {
    expect(listIsSlow(waiting, new Date('2026-11-15T03:10:00.000Z'))).toBe(
      false
    );
    expect(listIsSlow(waiting, new Date('2026-11-15T03:10:00.001Z'))).toBe(
      true
    );
  });
  it('is false when nothing is waiting or the time is unreadable', () => {
    const now = new Date('2026-11-16T00:00:00.000Z');
    expect(listIsSlow(connection(), now)).toBe(false);
    expect(
      listIsSlow(
        connection({
          repositoriesSyncPending: true,
          repositoriesSyncRequestedAt: 'nope',
        }),
        now
      )
    ).toBe(false);
  });
});

describe('repositorySwitch', () => {
  it('is offered for a repository of a live installation', () => {
    expect(repositorySwitch(repo(), false)).toEqual({ kind: 'enabled' });
  });
  it('is blocked for an off repository whose project is gone', () => {
    expect(
      repositorySwitch(repo({ enabled: false, projectDeleted: true }), false)
    ).toEqual({ kind: 'blocked', reason: 'project-deleted' });
  });
  it('can still be switched off when the repository is on', () => {
    expect(
      repositorySwitch(repo({ enabled: true, projectDeleted: true }), false)
    ).toEqual({ kind: 'enabled' });
  });
  it('is not offered for a removed installation', () => {
    expect(repositorySwitch(repo(), true)).toEqual({ kind: 'none' });
  });
});
