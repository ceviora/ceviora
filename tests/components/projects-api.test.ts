/**
 * The Projects client against the JSON the management routes really return (app/api/supply-chain/projects/**, see
 * app/lib/supply-chain/management.ts): error codes and statuses are carried through, anything unexpected is an
 * error and never a crash, and /api/teams `userRole` becomes `role`.
 */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { projectsApi } from '@/app/dashboard/projects/api';
import ProjectDetailContent from '@/app/dashboard/projects/[id]/ProjectDetailContent';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const ID = '11111111-1111-4111-8111-111111111111';

function respond(status: number, body: unknown, raw = false) {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(raw ? (body as string) : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('error responses of the routes', () => {
  it('409 SLUG_TAKEN keeps status and code', async () => {
    respond(409, { error: 'Slug already in use', code: 'SLUG_TAKEN' });
    const result = await projectsApi.createProject({
      teamId: 't',
      name: 'n',
      slug: 's',
    });
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'SLUG_TAKEN',
    });
  });

  it('409 TOO_MANY_ACTIVE_TOKENS keeps status and code', async () => {
    respond(409, {
      error: 'Too many active tokens',
      code: 'TOO_MANY_ACTIVE_TOKENS',
    });
    const result = await projectsApi.issueToken(ID, {
      name: 'n',
      expiresInDays: 90,
    });
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'TOO_MANY_ACTIVE_TOKENS',
    });
  });

  it('503 ISSUANCE_DISABLED keeps status and code', async () => {
    respond(503, {
      error: 'Token issuance is disabled',
      code: 'ISSUANCE_DISABLED',
    });
    const result = await projectsApi.issueToken(ID, {
      name: 'n',
      expiresInDays: 90,
    });
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      code: 'ISSUANCE_DISABLED',
    });
  });

  it('404 has no code', async () => {
    respond(404, { error: 'Not found' });
    const result = await projectsApi.getProject(ID);
    expect(result).toEqual({ ok: false, status: 404, code: undefined });
  });

  it('500 is an error', async () => {
    respond(500, { error: 'Internal server error' });
    const result = await projectsApi.listProjects();
    expect(result).toMatchObject({ ok: false, status: 500 });
  });

  it('a body that is not JSON is an error with the status', async () => {
    respond(502, '<html>bad gateway</html>', true);
    expect(await projectsApi.listProjects()).toMatchObject({
      ok: false,
      status: 502,
    });
  });

  it('a 200 that is not JSON, or has the wrong shape, is not trusted', async () => {
    respond(200, 'not json', true);
    expect(await projectsApi.listProjects()).toMatchObject({
      ok: false,
      status: 200,
    });
    respond(200, { projects: 'nope' });
    expect(await projectsApi.listProjects()).toMatchObject({
      ok: false,
      status: 200,
    });
  });

  it('a network failure is status 0', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    expect(await projectsApi.listProjects()).toEqual({ ok: false, status: 0 });
  });

  it('a picker that throws is an error, not a crash', async () => {
    // a team entry that is null makes the mapper throw
    respond(200, { teams: [null] });
    expect(await projectsApi.listTeams()).toMatchObject({
      ok: false,
      status: 200,
    });
  });
});

describe('success responses of the routes', () => {
  it('maps /api/teams userRole to role', async () => {
    respond(200, {
      teams: [
        { id: 't1', name: 'Platform', userRole: 'OWNER', members: [] },
        { id: 't2', name: 'Docs', userRole: 'MEMBER', members: [] },
      ],
      total: 2,
    });
    const result = await projectsApi.listTeams();
    expect(result).toMatchObject({
      ok: true,
      data: [
        { id: 't1', name: 'Platform', role: 'OWNER' },
        { id: 't2', name: 'Docs', role: 'MEMBER' },
      ],
    });
  });

  it('issue returns {token, secret}; the request carries JSON and same-origin credentials', async () => {
    const fetchMock = respond(201, {
      token: { id: 't', prefix: 'cvr_x', name: 'n' },
      secret: 'cvr_x_secret',
    });
    const result = await projectsApi.issueToken(ID, {
      name: 'n',
      expiresInDays: 90,
    });
    expect(result).toMatchObject({
      ok: true,
      data: { secret: 'cvr_x_secret' },
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/supply-chain/projects/${ID}/tokens`);
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
    });
    expect(JSON.parse(init.body)).toEqual({ name: 'n', expiresInDays: 90 });
  });

  it('revoke and delete read their acknowledgements', async () => {
    respond(200, { revoked: true, revokedAt: '2026-11-12T00:00:00Z' });
    expect(await projectsApi.revokeToken(ID, 'tok')).toMatchObject({
      ok: true,
    });
    respond(200, { deleted: true });
    expect(await projectsApi.deleteProject(ID)).toMatchObject({ ok: true });
    respond(200, {});
    expect(await projectsApi.deleteProject(ID)).toMatchObject({ ok: false });
  });
});

describe('ProjectDetailContent', () => {
  it('turns a 404 into "not found"', async () => {
    respond(404, { error: 'Not found' });
    render(createElement(ProjectDetailContent, { id: ID }), {
      wrapper: i18nWrapper(),
    });
    expect(await screen.findByTestId('project-notfound')).toBeInTheDocument();
  });

  it('turns a 500 into the retryable error', async () => {
    respond(500, { error: 'Internal server error' });
    render(createElement(ProjectDetailContent, { id: ID }), {
      wrapper: i18nWrapper(),
    });
    await waitFor(() =>
      expect(screen.getByTestId('project-error')).toBeInTheDocument()
    );
    expect(screen.getByRole('button', { name: '再試行' })).toBeInTheDocument();
  });
});

describe('the remaining routes', () => {
  const project = { id: ID, name: 'Web App', slug: 'web-app' };

  it('createProject POSTs the input and returns the project', async () => {
    const fetchMock = respond(201, { project });
    const input = { teamId: 't1', name: 'Web App', slug: 'web-app' };
    expect(await projectsApi.createProject(input)).toMatchObject({
      ok: true,
      data: project,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/supply-chain/projects');
    expect(init).toMatchObject({ method: 'POST' });
    expect(JSON.parse(init.body)).toEqual(input);
  });

  it('createProject without a project in the 201 is not trusted', async () => {
    respond(201, {});
    expect(
      await projectsApi.createProject({ teamId: 't', name: 'n', slug: 's' })
    ).toMatchObject({ ok: false, status: 201 });
  });

  it('getProject needs both the project and the role', async () => {
    respond(200, { project, role: 'ADMIN' });
    expect(await projectsApi.getProject(ID)).toMatchObject({
      ok: true,
      data: { project, role: 'ADMIN' },
    });
    respond(200, { project });
    expect(await projectsApi.getProject(ID)).toMatchObject({ ok: false });
  });

  it('deleteProject DELETEs the project and reads the acknowledgement', async () => {
    const fetchMock = respond(200, { deleted: true });
    expect(await projectsApi.deleteProject(ID)).toMatchObject({
      ok: true,
      data: null,
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/supply-chain/projects/${ID}`);
    expect(init).toMatchObject({ method: 'DELETE' });
  });

  it('listTokens returns the tokens, and a body without them is not trusted', async () => {
    const fetchMock = respond(200, { tokens: [{ id: 't1' }] });
    expect(await projectsApi.listTokens(ID)).toMatchObject({
      ok: true,
      data: [{ id: 't1' }],
    });
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `/api/supply-chain/projects/${ID}/tokens`
    );
    respond(200, { tokens: {} });
    expect(await projectsApi.listTokens(ID)).toMatchObject({ ok: false });
  });

  it('issueToken without a secret in the 201 is not trusted', async () => {
    respond(201, { token: { id: 't' } });
    expect(
      await projectsApi.issueToken(ID, { name: 'n', expiresInDays: 90 })
    ).toMatchObject({ ok: false, status: 201 });
  });

  it('revokeToken encodes the ids in the path', async () => {
    const fetchMock = respond(200, { revoked: true });
    await projectsApi.revokeToken(ID, 'a/b');
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `/api/supply-chain/projects/${ID}/tokens/a%2Fb`
    );
  });
});
