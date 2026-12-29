/**
 * The lockfile detail of GET /api/github/installations (ADR-0026 section 11): built only through the fail-closed reader,
 * gated by the sync status, and never carrying a raw value of the three columns.
 */
import { describe, expect, it } from 'vitest';
import { listConnections, lockfileView } from '@/app/lib/github/connections';

const view = (
  syncStatus: string,
  checkedLockfile: unknown,
  uncheckedLockfiles: unknown,
  syncDetails: unknown
) =>
  lockfileView({
    syncStatus,
    checkedLockfile,
    uncheckedLockfiles,
    syncDetails,
  });

describe('lockfileView', () => {
  it('ok with a checked lockfile: the name, the unchecked names and the reasons', () => {
    expect(
      view(
        'ok',
        'uv.lock',
        ['pnpm-lock.yaml'],
        ['ecosystem-off', 'match-limited']
      )
    ).toEqual({
      checked: 'uv.lock',
      checkedUnknown: false,
      unchecked: ['pnpm-lock.yaml'],
      uncheckedKnown: true,
      unknownCount: 0,
      reasons: ['ecosystem-off', 'match-limited'],
    });
  });

  it('ok without a checked lockfile (a row from before the columns) says nothing', () => {
    expect(view('ok', null, [], [])).toMatchObject({
      checked: null,
      checkedUnknown: false,
      uncheckedKnown: false,
      unchecked: [],
    });
  });

  it('no-lockfile: known, with the names and no reasons', () => {
    expect(
      view('no-lockfile', null, ['yarn.lock'], ['ecosystem-off'])
    ).toMatchObject({
      uncheckedKnown: true,
      unchecked: ['yarn.lock'],
      reasons: [],
    });
  });

  it('unsupported-lockfile: known only with an entry, reasons are read', () => {
    expect(
      view('unsupported-lockfile', null, ['Cargo.lock'], ['ecosystem-mismatch'])
    ).toMatchObject({
      uncheckedKnown: true,
      unchecked: ['Cargo.lock'],
      reasons: ['ecosystem-mismatch'],
    });
    expect(view('unsupported-lockfile', null, [], [])).toMatchObject({
      uncheckedKnown: false,
    });
  });

  it.each(['error', 'pending', 'too-large', 'not-found', 'forbidden', 'weird'])(
    '%s: nothing is said (the columns are those of an older result)',
    status => {
      expect(view(status, 'uv.lock', ['yarn.lock'], ['ecosystem-off'])).toEqual(
        {
          checked: null,
          checkedUnknown: false,
          unchecked: [],
          uncheckedKnown: false,
          unknownCount: 0,
          reasons: [],
        }
      );
    }
  );

  it('values this version does not know are counted or "unknown", never returned', () => {
    const v = view(
      'ok',
      'secret-name.lock',
      ['yarn.lock', 'private-registry.lock', 7],
      ['ecosystem-off', 'a-new-reason']
    );
    expect(v.checked).toBeNull();
    expect(v.checkedUnknown).toBe(true);
    expect(v).toMatchObject({
      unchecked: ['yarn.lock'],
      unknownCount: 2,
      uncheckedKnown: true,
    });
    const w = view(
      'unsupported-lockfile',
      null,
      ['yarn.lock', 'private-registry.lock', 7],
      ['ecosystem-off', 'a-new-reason']
    );
    expect(w).toMatchObject({
      unchecked: ['yarn.lock'],
      unknownCount: 2,
      reasons: ['ecosystem-off', 'unknown'],
    });
    expect(JSON.stringify([v, w])).not.toMatch(
      /secret-name|private-registry|a-new-reason/
    );
  });

  it('a column that is not an array is one unknown, not an error', () => {
    expect(view('unsupported-lockfile', null, 'yarn.lock', 'x')).toMatchObject({
      unchecked: [],
      unknownCount: 1,
      reasons: ['unknown'],
    });
  });
});

describe('listConnections', () => {
  it('puts the view on each repository and no raw column', async () => {
    const db = {
      githubInstallation: {
        findMany: async () => [
          {
            id: 'i-1',
            githubInstallationId: 1n,
            teamId: 't-1',
            accountLogin: 'acme',
            accountType: 'User',
            repositorySelection: 'all',
            removedAt: null,
            suspendedAt: null,
            repositoriesSyncRequestedAt: null,
            workflowScanEnabledAt: null,
            team: { members: [{ role: 'OWNER' }] },
            repositories: [
              {
                id: 'r-1',
                githubRepositoryId: 9n,
                fullName: 'acme/web',
                private: false,
                defaultBranch: 'main',
                enabled: true,
                syncStatus: 'ok',
                lastSyncedAt: null,
                projectId: null,
                syncRequestedAt: null,
                workflowScanStatus: 'pending',
                checkedLockfile: 'Cargo.lock',
                uncheckedLockfiles: ['bogus-private.lock'],
                syncDetails: ['match-limited'],
                project: null,
              },
            ],
          },
        ],
      },
    };
    const [c] = await listConnections(db as never, 'u-1', undefined, {});
    const r = c!.repositories[0]!;
    expect(r.lockfile).toEqual({
      checked: 'Cargo.lock',
      checkedUnknown: false,
      unchecked: [],
      uncheckedKnown: true,
      unknownCount: 1,
      reasons: ['match-limited'],
    });
    expect(r).not.toHaveProperty('checkedLockfile');
    expect(r).not.toHaveProperty('uncheckedLockfiles');
    expect(r).not.toHaveProperty('syncDetails');
    expect(JSON.stringify(r)).not.toContain('bogus-private');
  });
});
