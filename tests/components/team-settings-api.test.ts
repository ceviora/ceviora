/** /api/teams client: the `error` text of a refusal is kept, a body of the wrong shape is not trusted. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { teamApi } from '@/app/dashboard/settings/team/api';
import {
  assignableRoles,
  canChangeRole,
  canRemoveMember,
  describeError,
  readTeamDetail,
} from '@/app/dashboard/settings/team/model';
import { NAMESPACES } from '@/app/lib/i18n/messages';

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

const sessionFetch = vi.fn();
const stub = (impl: () => Promise<Response>) => {
  sessionFetch.mockReset();
  sessionFetch.mockImplementation(impl);
  vi.stubGlobal('fetch', sessionFetch);
};

describe('teamApi', () => {
  it('keeps the error text of a refusal', async () => {
    stub(async () => reply(400, { error: 'Cannot remove the last owner' }));
    expect(await teamApi.removeMember('t 1', 'm-1')).toEqual({
      ok: false,
      status: 400,
      message: 'Cannot remove the last owner',
    });
    expect(sessionFetch.mock.calls[0]![0]).toBe('/api/teams/t%201/members/m-1');
    expect(sessionFetch.mock.calls[0]![1].method).toBe('DELETE');
  });

  it('sends JSON for a role change and an invitation', async () => {
    stub(async () => reply(200, {}));
    await teamApi.changeRole('t', 'm', 'ADMIN');
    await teamApi.invite('t', 'a@example.com', 'VIEWER');
    expect(sessionFetch.mock.calls[0]![1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ role: 'ADMIN' }),
    });
    expect(sessionFetch.mock.calls[1]![1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ email: 'a@example.com', role: 'VIEWER' }),
    });
  });

  it('reports a network failure as status 0', async () => {
    stub(() => Promise.reject(new Error('down')));
    expect(await teamApi.deleteTeam('t')).toEqual({ ok: false, status: 0 });
  });

  it('does not trust a 2xx of the wrong shape', async () => {
    stub(async () => reply(200, { members: 'x' }));
    expect((await teamApi.getTeam('t')).ok).toBe(false);
    stub(async () => reply(201, {}));
    expect((await teamApi.createTeam('Name', 'name')).ok).toBe(false);
  });
});

describe('model', () => {
  it('reads the team, skipping members of an unknown role', () => {
    const team = readTeamDetail({
      id: 't',
      name: 'T',
      userRole: 'ADMIN',
      members: [
        {
          id: 'm',
          userId: 'u',
          role: 'OWNER',
          user: { name: 'N', email: 'e@x.io' },
        },
        { id: 'm2', userId: 'u2', role: 'ROOT', user: {} },
      ],
      invitations: [
        { id: 'i', email: 'a@x.io', role: 'MEMBER', expiresAt: null },
      ],
    });
    expect(team?.members).toHaveLength(1);
    expect(team?.role).toBe('ADMIN');
    expect(team?.invitations[0]?.expiresAt).toBeNull();
    expect(readTeamDetail(null)).toBeUndefined();
  });

  it('follows the rules of the routes for who may touch an owner', () => {
    expect(assignableRoles('ADMIN')).not.toContain('OWNER');
    expect(assignableRoles('OWNER')).toContain('OWNER');
    expect(canChangeRole('ADMIN', 'OWNER')).toBe(false);
    expect(canChangeRole('OWNER', 'OWNER')).toBe(true);
    expect(canChangeRole('MEMBER', 'VIEWER')).toBe(false);
    expect(canRemoveMember('MEMBER', 'MEMBER', true)).toBe(true);
    expect(canRemoveMember('MEMBER', 'VIEWER', false)).toBe(false);
    expect(canRemoveMember('ADMIN', 'OWNER', false)).toBe(false);
  });

  it('translates the known refusals and falls back to the status', () => {
    const t = NAMESPACES.teamSettings.ja.errors;
    expect(
      describeError({ status: 400, message: 'Cannot demote the last owner' }, t)
    ).toBe(t.lastOwnerDemote);
    expect(describeError({ status: 409 }, t)).toBe(t.conflict);
    expect(describeError({ status: 0 }, t)).toBe(t.network);
    expect(describeError({ status: 502 }, t)).toBe(t.failed);
  });

  it('has the same keys in ja and en', () => {
    const keys = (o: object): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        typeof v === 'object' ? keys(v).map(x => `${k}.${x}`) : [k]
      );
    expect(keys(NAMESPACES.teamSettings.en)).toEqual(
      keys(NAMESPACES.teamSettings.ja)
    );
  });
});
