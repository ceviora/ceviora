// @vitest-environment node
/**
 * GitHub App stage 2, web side (ADR-0028 sections 3 to 5, PR-3) against a real PostgreSQL: turning the workflow check
 * on and off per installation (authorization, the transaction order, what is deleted), the project screen's answer, the
 * inbox's workflow items, the vendor candidates (conditions, team boundary, dismissal, removal), and the stage 2
 * default at binding. The routes, the authorization and the database are the real ones; GitHub is a stub.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-workflow-web.db.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';
import {
  CLOSED_FINDING_RETENTION_MS,
  REMOVED_RETENTION_MS,
  purgeClosedWorkflowFindings,
  purgeDeletedProjectFindings,
} from '@/app/lib/github-app/maintenance';
import { isRepositoryEligible } from '@/app/lib/github-app/eligibility';
import {
  workflowScanLock,
  writeWorkflowOutcome,
} from '@/app/lib/github-app/workflow-store';
import { setRepositoryEnabled } from '@/app/lib/github/connections';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
type Role = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';

const T0 = new Date('2026-11-10T00:00:00.000Z');
const T1 = new Date('2026-11-12T00:00:00.000Z');
const T2 = new Date('2026-11-14T00:00:00.000Z');
const SHA = 'a'.repeat(40);

describe.skipIf(!url)('GitHub App stage 2 web side against PostgreSQL', () => {
  let db: PrismaClient;
  let installationRoute: { PATCH: Handler };
  let projectWorkflow: { GET: Handler };
  let teamWorkflow: { GET: Handler };
  let candidatesRoute: { GET: Handler; POST: Handler };
  let teamVendors: { POST: Handler };
  let teamVendor: { DELETE: Handler };
  let repositoryRoute: { PATCH: Handler };

  const stamp = `${Date.now()}`;
  const base = BigInt(9_300_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
  let seq = 0;
  const nextId = () => base + BigInt(++seq);
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: string[] = [];
  const vendors: string[] = [];
  let teamA: string;
  let teamB: string;
  let v1: string;
  let v2: string;

  const call = callerFor(users, { clientIp: '198.51.100.61' });
  const env = process.env;

  const setScan = (as: string | null, installationId: string, body: unknown) =>
    call(
      installationRoute.PATCH,
      'PATCH',
      `/api/github/installations/${installationId}`,
      {
        as,
        params: { id: installationId },
        body,
      }
    );
  const toggle = (as: string | null, installationId: string, on: boolean) =>
    setScan(as, installationId, { workflowScan: on });
  const projectView = (as: string | null, projectId: string) =>
    call(
      projectWorkflow.GET,
      'GET',
      `/api/supply-chain/projects/${projectId}/workflow`,
      {
        as,
        params: { id: projectId },
      }
    );
  const inbox = (as: string | null, team = teamA) =>
    call(teamWorkflow.GET, 'GET', `/api/teams/${team}/workflow-findings`, {
      as,
      params: { teamId: team },
    });
  const candidates = (as: string | null, team = teamA) =>
    call(candidatesRoute.GET, 'GET', `/api/teams/${team}/vendor-candidates`, {
      as,
      params: { teamId: team },
    });
  const dismiss = (as: string | null, team: string, body: unknown) =>
    call(candidatesRoute.POST, 'POST', `/api/teams/${team}/vendor-candidates`, {
      as,
      params: { teamId: team },
      body,
    });
  const addVendor = (as: string, team: string, vendorId: string) =>
    call(teamVendors.POST, 'POST', `/api/teams/${team}/vendors`, {
      as,
      params: { teamId: team },
      body: { vendorId },
    });
  const removeVendor = (as: string, team: string, vendorId: string) =>
    call(
      teamVendor.DELETE,
      'DELETE',
      `/api/teams/${team}/vendors/${vendorId}`,
      {
        as,
        params: { teamId: team, vendorId },
      }
    );

  interface SeedOptions {
    scan?: Date | null;
    removed?: boolean;
    suspended?: boolean;
    repoEnabled?: boolean;
    projectDeleted?: boolean;
    status?: string;
    sha?: string | null;
    fullName?: string;
  }
  /** An installation of the team with one repository and its project. The check is on unless `scan: null`. */
  const seed = async (teamId: string, o: SeedOptions = {}) => {
    const installation = await db.githubInstallation.create({
      data: githubInstallationData(teamId, nextId(), {
        workflowScanEnabledAt: o.scan === undefined ? T0 : o.scan,
        removedAt: o.removed ? new Date() : null,
        suspendedAt: o.suspended ? new Date() : null,
      }),
    });
    const project = await db.supplyChainProject.create({
      data: {
        teamId,
        name: `p-${stamp}-${++seq}`,
        slug: `p-${stamp}-${seq}`,
        deletedAt: o.projectDeleted ? new Date() : null,
      },
    });
    const repo = await db.githubRepository.create({
      data: githubRepositoryData(installation.id, nextId(), {
        projectId: project.id,
        fullName: o.fullName ?? `octo-org/app-${seq}`,
        enabled: o.repoEnabled ?? true,
        workflowScanStatus: o.status ?? 'ok',
        lastWorkflowScanSha: o.sha === undefined ? SHA : o.sha,
        lastWorkflowScanAt: T1,
        workflowInputSha: 'b'.repeat(64),
        workflowScanVersion: 'r1/h1',
      }),
    });
    return { installation, project, repo };
  };
  const finding = (
    projectId: string,
    key: string,
    extra: Record<string, unknown> = {}
  ) =>
    db.workflowFinding.create({
      data: {
        projectId,
        key,
        rule: 'unpinned-action',
        severity: 'high',
        path: '.github/workflows/ci.yml',
        line: 7,
        ...extra,
      },
    });
  const hint = (
    repositoryId: string,
    vendorId: string,
    evidence: unknown = [{ kind: 'dependency', value: 'stripe' }],
    evidenceChangedAt: Date = T1
  ) =>
    db.githubRepositoryVendorHint.create({
      data: {
        repositoryId,
        vendorId,
        evidence: evidence as object,
        evidenceChangedAt,
      },
    });
  const audits = (action: string) =>
    db.auditLog.findMany({ where: { action }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'true';
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });

    const team = async (name: string) => {
      const t = await db.team.create({
        data: { name: `${name}-${stamp}`, slug: `${name}-${stamp}` },
      });
      teams.push(t.id);
      return t.id;
    };
    teamA = await team('wfa');
    teamB = await team('wfb');
    const person = async (
      name: string,
      teamId: string | null,
      role: Role,
      leftAt: Date | null = null
    ) => {
      const user = await db.user.create({
        data: {
          email: `${name}-wf-${stamp}@example.test`,
          passwordHash: 'x',
          name,
        },
      });
      if (teamId)
        await db.teamMember.create({
          data: { userId: user.id, teamId, role, leftAt },
        });
      users[name] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
    };
    await person('owner', teamA, 'OWNER');
    await person('tadmin', teamA, 'ADMIN');
    await person('member', teamA, 'MEMBER');
    await person('viewer', teamA, 'VIEWER');
    await person('left', teamA, 'OWNER', new Date());
    await person('ownerB', teamB, 'OWNER');
    await person('noteam', null, 'MEMBER');

    const vendor = async (slug: string) => {
      const v = await db.saasVendor.create({
        data: { slug: `${slug}-${stamp}`, displayName: `Vendor ${slug}` },
      });
      vendors.push(v.id);
      return v.id;
    };
    v1 = await vendor('stripe');
    v2 = await vendor('vercel');

    installationRoute =
      await import('@/app/api/github/installations/[id]/route');
    projectWorkflow =
      await import('@/app/api/supply-chain/projects/[id]/workflow/route');
    teamWorkflow =
      await import('@/app/api/teams/[teamId]/workflow-findings/route');
    candidatesRoute =
      await import('@/app/api/teams/[teamId]/vendor-candidates/route');
    repositoryRoute = await import('@/app/api/github/repositories/[id]/route');
    teamVendors = await import('@/app/api/teams/[teamId]/vendors/route');
    teamVendor =
      await import('@/app/api/teams/[teamId]/vendors/[vendorId]/route');
  });

  afterEach(() => {
    process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'true';
  });

  afterAll(async () => {
    delete env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'];
    if (!db) return;
    await db.auditLog.deleteMany({
      where: { userId: { in: Object.values(users).map(u => u.id) } },
    });
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.saasVendor.deleteMany({ where: { id: { in: vendors } } });
    await db.user.deleteMany({
      where: { email: { endsWith: `-wf-${stamp}@example.test` } },
    });
    await db.$disconnect();
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('PATCH /api/github/installations/:id (workflow check on / off)', () => {
    it('answers 401 without a session', async () => {
      const s = await seed(teamA, { scan: null });
      expect((await toggle(null, s.installation.id, true)).status).toBe(401);
    });

    it.each([
      ['member', 403],
      ['viewer', 403],
      ['ownerB', 404], // another team's owner: the same answer as for a missing installation
      ['noteam', 404],
      ['left', 404],
    ])('%s gets %i and nothing changes', async (who, status) => {
      const off = await seed(teamA, { scan: null });
      const on = await seed(teamA);
      await finding(on.project.id, `k-${who}`);
      expect((await toggle(who, off.installation.id, true)).status).toBe(
        status
      );
      expect((await toggle(who, on.installation.id, false)).status).toBe(
        status
      );
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: off.installation.id },
          })
        ).workflowScanEnabledAt
      ).toBeNull();
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: on.installation.id },
          })
        ).workflowScanEnabledAt
      ).not.toBeNull();
      expect(
        await db.workflowFinding.count({ where: { projectId: on.project.id } })
      ).toBe(1);
    });

    it('is 404 for an id that is not a uuid or does not exist, and 400 for a body that is not exactly { workflowScan }', async () => {
      expect((await toggle('owner', 'not-a-uuid', true)).status).toBe(404);
      expect(
        (await toggle('owner', '00000000-0000-4000-8000-000000000000', true))
          .status
      ).toBe(404);
      const s = await seed(teamA, { scan: null });
      for (const body of [
        {},
        { workflowScan: 'yes' },
        { workflowScan: true, x: 1 },
      ])
        expect((await setScan('owner', s.installation.id, body)).status).toBe(
          400
        );
    });

    it('turns it on: sets the time, marks the enabled repositories for a sync, audits once', async () => {
      const s = await seed(teamA, { scan: null });
      const second = await db.githubRepository.create({
        data: githubRepositoryData(s.installation.id, nextId(), {
          enabled: false,
          fullName: 'octo-org/off',
        }),
      });
      const before = (await audits('github.workflow_scan.enable')).length;
      const r = await toggle('tadmin', s.installation.id, true);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({
        installation: { id: s.installation.id, workflowScan: true },
      });
      const row = await db.githubInstallation.findUniqueOrThrow({
        where: { id: s.installation.id },
      });
      expect(row.workflowScanEnabledAt).toBeInstanceOf(Date);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.repo.id },
          })
        ).syncRequestedAt
      ).not.toBeNull();
      // a repository the team switched off is not asked for
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: second.id },
          })
        ).syncRequestedAt
      ).toBeNull();
      const logged = await audits('github.workflow_scan.enable');
      expect(logged).toHaveLength(before + 1);
      expect(logged.at(-1)).toMatchObject({
        resource: 'github_installation',
        resourceId: s.installation.id,
        userId: users['tadmin']!.id,
      });
      // again: nothing changes and nothing more is audited
      const first = row.workflowScanEnabledAt;
      expect((await toggle('owner', s.installation.id, true)).status).toBe(200);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: s.installation.id },
          })
        ).workflowScanEnabledAt
      ).toEqual(first);
      expect(await audits('github.workflow_scan.enable')).toHaveLength(
        before + 1
      );
    });

    it('refuses to turn it on while the flag is off (409), and on a removed installation (409)', async () => {
      const s = await seed(teamA, { scan: null });
      process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'false';
      const r = await toggle('owner', s.installation.id, true);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('WORKFLOW_SCAN_STOPPED');
      process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'true';
      const gone = await seed(teamA, { scan: null, removed: true });
      const r2 = await toggle('owner', gone.installation.id, true);
      expect(r2.status).toBe(409);
      expect(r2.body.code).toBe('INSTALLATION_REMOVED');
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: s.installation.id },
          })
        ).workflowScanEnabledAt
      ).toBeNull();
    });

    it('turns it off (also while the flag is off): deletes the findings and hints of this installation only, resets the repositories, audits', async () => {
      const a = await seed(teamA);
      const other = await seed(teamA); // same team, another installation: untouched
      await finding(a.project.id, 'k1');
      await finding(a.project.id, 'k2', { resolvedAt: new Date() });
      await finding(other.project.id, 'k1');
      await hint(a.repo.id, v1);
      await hint(other.repo.id, v1);
      process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'false';
      const r = await toggle('owner', a.installation.id, false);
      expect(r.status).toBe(200);
      expect(r.body.installation.workflowScan).toBe(false);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: a.installation.id },
          })
        ).workflowScanEnabledAt
      ).toBeNull();
      expect(
        await db.workflowFinding.count({ where: { projectId: a.project.id } })
      ).toBe(0);
      expect(
        await db.githubRepositoryVendorHint.count({
          where: { repositoryId: a.repo.id },
        })
      ).toBe(0);
      expect(
        await db.workflowFinding.count({
          where: { projectId: other.project.id },
        })
      ).toBe(1);
      expect(
        await db.githubRepositoryVendorHint.count({
          where: { repositoryId: other.repo.id },
        })
      ).toBe(1);
      expect(
        await db.githubRepository.findUniqueOrThrow({
          where: { id: a.repo.id },
        })
      ).toMatchObject({
        workflowScanStatus: 'pending',
        workflowInputSha: null,
        workflowScanVersion: null,
        lastWorkflowScanSha: null,
        lastWorkflowScanAt: null,
      });
      expect(
        await db.githubRepository.findUniqueOrThrow({
          where: { id: other.repo.id },
        })
      ).toMatchObject({
        workflowScanStatus: 'ok',
        workflowInputSha: 'b'.repeat(64),
      });
      expect(
        (await audits('github.workflow_scan.disable')).some(
          l => l.resourceId === a.installation.id
        )
      ).toBe(true);
    });

    it('turns it off first (the UPDATE of the installation row), so a worker holding FOR SHARE cannot leave a finding behind', async () => {
      const s = await seed(teamA);
      let finished = false;
      let pending: Promise<{ status: number }> | undefined;
      await db.$transaction(async tx => {
        // what the worker does before it writes: read the installation row FOR SHARE
        await tx.$queryRaw`SELECT id FROM github_installations WHERE id = ${s.installation.id} FOR SHARE`;
        pending = toggle('owner', s.installation.id, false).then(r => {
          finished = true;
          return r;
        });
        await new Promise(resolve => setTimeout(resolve, 600));
        // the turn-off waits at its first statement: it has not deleted anything yet
        expect(finished).toBe(false);
        await tx.workflowFinding.create({
          data: {
            projectId: s.project.id,
            key: 'late',
            rule: 'permissions',
            severity: 'medium',
            path: '.github/workflows/ci.yml',
          },
        });
      });
      expect((await pending!).status).toBe(200);
      expect(
        await db.workflowFinding.count({ where: { projectId: s.project.id } })
      ).toBe(0);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('GET /api/supply-chain/projects/:id/workflow', () => {
    it('answers 401, and 404 for a non-member, a left member, a missing and a deleted project', async () => {
      const s = await seed(teamA);
      expect((await projectView(null, s.project.id)).status).toBe(401);
      for (const who of ['ownerB', 'noteam', 'left'])
        expect((await projectView(who, s.project.id)).status).toBe(404);
      expect(
        (await projectView('owner', '00000000-0000-4000-8000-000000000000'))
          .status
      ).toBe(404);
      expect((await projectView('owner', 'nope')).status).toBe(404);
      const deleted = await seed(teamA, { projectDeleted: true });
      expect((await projectView('owner', deleted.project.id)).status).toBe(404);
    });

    it('gives every open finding to any member, most serious first, with the rule text and a GitHub link', async () => {
      const s = await seed(teamA, { fullName: 'octo-org/web' });
      await finding(s.project.id, 'a', {
        rule: 'checkout-credentials',
        severity: 'low',
        line: 3,
      });
      await finding(s.project.id, 'b', {
        rule: 'pwn-request',
        severity: 'critical',
        line: 12,
        job: 'build',
        step: 2,
      });
      await finding(s.project.id, 'c', {
        rule: 'unpinned-action',
        severity: 'high',
        path: '.github/workflows/a b#c.yml',
        line: 5,
      });
      await finding(s.project.id, 'd', {
        severity: 'high',
        resolvedAt: new Date(),
      });
      await finding(s.project.id, 'e', {
        rule: 'no-such-rule',
        severity: 'medium',
        line: null,
      });
      const r = await projectView('member', s.project.id);
      expect(r.status).toBe(200);
      const w = r.body.workflow;
      expect(w.state).toBe('ok');
      expect(w.repository).toEqual({ fullName: 'octo-org/web' });
      expect(w.lineMayShift).toBe(false);
      expect(w.findings.map((f: { severity: string }) => f.severity)).toEqual([
        'critical',
        'high',
        'medium',
        'low',
      ]);
      const [crit, high, unknown] = w.findings;
      expect(crit.title).toBe(
        'Pull request code is checked out in a privileged workflow'
      );
      expect(crit.fix).toContain('Do not check out the pull request head');
      expect(crit.href).toBe(
        `https://github.com/octo-org/web/blob/${SHA}/.github/workflows/ci.yml#L12`
      );
      expect(crit).toMatchObject({ job: 'build', step: 2 });
      expect(high.href).toBe(
        `https://github.com/octo-org/web/blob/${SHA}/.github/workflows/a%20b%23c.yml#L5`
      );
      // a rule this version does not know is shown by its id, without a fix, and has no line to link
      expect(unknown).toMatchObject({ title: 'no-such-rule', fix: null });
      expect(unknown.href).toBe(
        `https://github.com/octo-org/web/blob/${SHA}/.github/workflows/ci.yml`
      );
      // the two rules only the CLI runs are named
      expect(w.cliOnly.map((x: { id: string }) => x.id)).toEqual([
        'secrets-exposure',
        'npmrc-token',
      ]);
    });

    it.each([
      ['pending', 'pending', false],
      ['partial', 'partial', true],
      ['unsupported', 'unsupported', false],
      ['error', 'error', false],
      ['no-workflows', 'no-workflows', false],
      ['a value that is not one of ours', 'error', false],
    ])(
      'shows the state %s as %s (line numbers may move: %s), never as a complete check unless it is one',
      async (stored, state, shift) => {
        const s = await seed(teamA, { status: stored });
        await finding(s.project.id, 'k');
        const w = (await projectView('owner', s.project.id)).body.workflow;
        expect(w.state).toBe(state);
        expect(w.lineMayShift).toBe(shift);
        expect(w.findings).toHaveLength(1);
      }
    );

    it('says why nothing is checked: stopped (flag off), no repository, not enabled, repository off', async () => {
      const off = await seed(teamA, { scan: null });
      await finding(off.project.id, 'left-over');
      const r1 = await projectView('owner', off.project.id);
      expect(r1.body.workflow).toMatchObject({
        state: 'not-enabled',
        findings: [],
      });
      const repoOff = await seed(teamA, { repoEnabled: false });
      expect(
        (await projectView('owner', repoOff.project.id)).body.workflow.state
      ).toBe('repository-off');
      const manual = await db.supplyChainProject.create({
        data: { teamId: teamA, name: `m-${stamp}`, slug: `m-${stamp}` },
      });
      expect((await projectView('owner', manual.id)).body.workflow.state).toBe(
        'no-repository'
      );
      const on = await seed(teamA);
      await finding(on.project.id, 'k');
      process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'false';
      const stopped = (await projectView('owner', on.project.id)).body.workflow;
      expect(stopped).toMatchObject({
        state: 'stopped',
        findings: [],
        repository: null,
      });
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('GET /api/teams/:teamId/workflow-findings (the inbox)', () => {
    it('answers 401 and 404 (non-member, left, other team, not a uuid)', async () => {
      expect((await inbox(null)).status).toBe(401);
      for (const who of ['ownerB', 'noteam', 'left'])
        expect((await inbox(who)).status).toBe(404);
      expect((await inbox('owner', 'x')).status).toBe(404);
      expect((await inbox('owner', teamB)).status).toBe(404);
    });

    it('lists only open, new (not baseline) high / critical findings of live projects of this team', async () => {
      const t = await db.team.create({
        data: { name: `wfi-${stamp}`, slug: `wfi-${stamp}` },
      });
      teams.push(t.id);
      await db.teamMember.create({
        data: { userId: users['owner']!.id, teamId: t.id, role: 'OWNER' },
      });
      const live = await seed(t.id, {
        fullName: 'octo-org/live',
        status: 'partial',
      });
      await finding(live.project.id, 'crit', {
        rule: 'pwn-request',
        severity: 'critical',
        openedAt: T0,
      });
      await finding(live.project.id, 'high-new', {
        severity: 'high',
        openedAt: T2,
        line: 9,
      });
      await finding(live.project.id, 'high-old', {
        severity: 'high',
        openedAt: T1,
      });
      await finding(live.project.id, 'medium', { severity: 'medium' });
      await finding(live.project.id, 'low', { severity: 'low' });
      await finding(live.project.id, 'baseline', {
        severity: 'high',
        baseline: true,
      });
      await finding(live.project.id, 'closed', {
        severity: 'high',
        resolvedAt: new Date(),
      });
      // not shown: deleted project, removed, suspended, not enabled, repository off
      for (const o of [
        { projectDeleted: true },
        { removed: true },
        { suspended: true },
        { scan: null },
        { repoEnabled: false },
      ] as SeedOptions[]) {
        const hidden = await seed(t.id, o);
        await finding(hidden.project.id, 'hidden', { severity: 'critical' });
      }
      // another team's finding never shows
      const foreign = await seed(teamB);
      await finding(foreign.project.id, 'foreign', { severity: 'critical' });

      const r = await inbox('owner', t.id);
      expect(r.status).toBe(200);
      expect(r.body.enabled).toBe(true);
      expect(
        r.body.findings.map(
          (f: { severity: string; line: number | null }) =>
            `${f.severity}:${f.line}`
        )
      ).toEqual(['critical:7', 'high:9', 'high:7']);
      const first = r.body.findings[0];
      expect(first).toMatchObject({
        repository: 'octo-org/live',
        lineMayShift: true,
        project: { id: live.project.id },
      });
      expect(first.href).toContain('https://github.com/octo-org/live/blob/');
      // teamB's own owner sees teamB's, and only those
      const own = await inbox('ownerB', teamB);
      expect(own.body.findings).toHaveLength(1);
      expect(own.body.findings[0].project.id).toBe(foreign.project.id);
    });

    it('is empty and says so while the flag is off', async () => {
      process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'false';
      const r = await inbox('owner');
      // teamA has installations with the check on: the check is "stopped" for it
      expect(r.body).toEqual({
        enabled: false,
        stopped: true,
        findings: [],
        truncated: false,
      });
    });

    it('says "stopped" only for a team that has an installation (not removed) with the check on', async () => {
      process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'false';
      const t = await db.team.create({
        data: { name: `wfs-${stamp}`, slug: `wfs-${stamp}` },
      });
      teams.push(t.id);
      await db.teamMember.create({
        data: { userId: users['owner']!.id, teamId: t.id, role: 'OWNER' },
      });
      expect((await inbox('owner', t.id)).body.stopped).toBe(false);
      await seed(t.id, { scan: null });
      await seed(t.id, { removed: true });
      expect((await inbox('owner', t.id)).body.stopped).toBe(false);
      await seed(t.id);
      expect((await inbox('owner', t.id)).body.stopped).toBe(true);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('vendor candidates', () => {
    /** A fresh team with its own owner role for the user `owner`, so each test sees only its own rows. */
    const freshTeam = async () => {
      const t = await db.team.create({
        data: { name: `wfc-${stamp}-${++seq}`, slug: `wfc-${stamp}-${seq}` },
      });
      teams.push(t.id);
      await db.teamMember.createMany({
        data: [
          { userId: users['owner']!.id, teamId: t.id, role: 'OWNER' },
          { userId: users['member']!.id, teamId: t.id, role: 'MEMBER' },
          { userId: users['viewer']!.id, teamId: t.id, role: 'VIEWER' },
        ],
      });
      return t.id;
    };

    it('answers 401 and 404, and lets any member read', async () => {
      const t = await freshTeam();
      expect((await candidates(null, t)).status).toBe(401);
      for (const who of ['ownerB', 'noteam', 'left'])
        expect((await candidates(who, t)).status).toBe(404);
      for (const who of ['owner', 'member', 'viewer'])
        expect((await candidates(who, t)).status).toBe(200);
    });

    it('shows a vendor with its clues (which repository, which dependency / file / action; weak says weak)', async () => {
      const t = await freshTeam();
      const a = await seed(t, { fullName: 'octo-org/web' });
      const b = await seed(t, { fullName: 'octo-org/api' });
      await hint(
        a.repo.id,
        v1,
        [
          { kind: 'dependency', value: 'stripe' },
          { kind: 'action', value: 'stripe/foo' },
        ],
        T0
      );
      await hint(
        b.repo.id,
        v1,
        [{ kind: 'file', value: 'stripe.json', weak: true }],
        T2
      );
      await hint(
        a.repo.id,
        v2,
        [{ kind: 'file', value: 'vercel.json', weak: true }],
        T1
      );
      const r = await candidates('member', t);
      expect(r.body.enabled).toBe(true);
      const list = r.body.candidates;
      // a candidate with a firm clue before one with only weak clues
      expect(list.map((c: { vendor: { id: string } }) => c.vendor.id)).toEqual([
        v1,
        v2,
      ]);
      expect(list[0].weak).toBe(false);
      expect(list[1].weak).toBe(true);
      expect(list[0].evidenceChangedAt).toBe(T2.toISOString());
      expect(
        list[0].repositories.map((x: { fullName: string }) => x.fullName).sort()
      ).toEqual(['octo-org/api', 'octo-org/web']);
      expect(
        list[0].repositories.find(
          (x: { fullName: string }) => x.fullName === 'octo-org/web'
        ).evidence
      ).toEqual([
        { kind: 'dependency', value: 'stripe' },
        { kind: 'action', value: 'stripe/foo' },
      ]);
    });

    it('counts only repositories of this team that are eligible, and no other team sees them', async () => {
      const t = await freshTeam();
      for (const o of [
        { scan: null },
        { removed: true },
        { suspended: true },
        { repoEnabled: false },
        { projectDeleted: true },
      ] as SeedOptions[]) {
        const s = await seed(t, o);
        await hint(s.repo.id, v1);
      }
      expect((await candidates('owner', t)).body.candidates).toEqual([]);
      // an eligible repository of another team: not in this team's list
      const mine = await seed(t);
      await hint(mine.repo.id, v2);
      const foreign = await seed(teamB);
      await hint(foreign.repo.id, v1);
      const ids = (await candidates('owner', t)).body.candidates.map(
        (c: { vendor: { id: string } }) => c.vendor.id
      );
      expect(ids).toEqual([v2]);
      expect(
        (await candidates('ownerB', teamB)).body.candidates.map(
          (c: { vendor: { id: string } }) => c.vendor.id
        )
      ).toEqual([v1]);
    });

    it('leaves out a repository whose project belongs to another team than the installation (the team boundary)', async () => {
      const t = await freshTeam();
      const s = await seed(t);
      const stray = await db.supplyChainProject.create({
        data: { teamId: teamB, name: `x-${stamp}`, slug: `x-${stamp}` },
      });
      await db.githubRepository.update({
        where: { id: s.repo.id },
        data: { projectId: stray.id },
      });
      await hint(s.repo.id, v1);
      expect((await candidates('owner', t)).body.candidates).toEqual([]);
    });

    it('leaves out a vendor the team uses (a deleted row does not count) and one with unusable evidence, and survives it', async () => {
      const t = await freshTeam();
      const s = await seed(t);
      await hint(s.repo.id, v1);
      await hint(s.repo.id, v2, [
        { kind: 'dependency', value: 'x', secret: 'no' },
      ]);
      await db.teamVendor.create({ data: { teamId: t, vendorId: v1 } });
      const r = await candidates('owner', t);
      expect(r.status).toBe(200);
      expect(r.body.candidates).toEqual([]);
      await db.teamVendor.update({
        where: { teamId_vendorId: { teamId: t, vendorId: v1 } },
        data: { deletedAt: new Date() },
      });
      expect(
        (await candidates('owner', t)).body.candidates.map(
          (c: { vendor: { id: string } }) => c.vendor.id
        )
      ).toEqual([v1]);
    });

    it('is empty and says so while the flag is off', async () => {
      const t = await freshTeam();
      const s = await seed(t);
      await hint(s.repo.id, v1);
      process.env['GITHUB_APP_WORKFLOW_SCAN_ENABLED'] = 'false';
      expect((await candidates('owner', t)).body).toMatchObject({
        enabled: false,
        stopped: true,
        candidates: [],
      });
      const quiet = await freshTeam();
      expect((await candidates('owner', quiet)).body).toMatchObject({
        enabled: false,
        stopped: false,
      });
      expect(
        (
          await dismiss('owner', t, {
            vendorId: v1,
            seenEvidenceAt: T1.toISOString(),
          })
        ).status
      ).toBe(409);
    });

    it('dismisses (OWNER / ADMIN only), audits, and shows the vendor again only after a new clue', async () => {
      const t = await freshTeam();
      const s = await seed(t);
      const h = await hint(
        s.repo.id,
        v1,
        [{ kind: 'dependency', value: 'stripe' }],
        T1
      );
      const body = { vendorId: v1, seenEvidenceAt: T1.toISOString() };
      expect((await dismiss(null, t, body)).status).toBe(401);
      expect((await dismiss('member', t, body)).status).toBe(403);
      expect((await dismiss('viewer', t, body)).status).toBe(403);
      for (const who of ['ownerB', 'noteam', 'left'])
        expect((await dismiss(who, t, body)).status).toBe(404);
      expect((await dismiss('owner', t, { vendorId: v1 })).status).toBe(400);
      expect((await dismiss('owner', t, { ...body, extra: 1 })).status).toBe(
        400
      );
      expect(
        (
          await dismiss('owner', t, {
            vendorId: v1,
            seenEvidenceAt: 'yesterday',
          })
        ).status
      ).toBe(400);
      // a time later than the newest clue would hide clues nobody has seen
      expect(
        (
          await dismiss('owner', t, {
            vendorId: v1,
            seenEvidenceAt: T2.toISOString(),
          })
        ).status
      ).toBe(400);
      // a vendor with no clue for this team has no candidate to dismiss
      expect(
        (
          await dismiss('owner', t, {
            vendorId: v2,
            seenEvidenceAt: T1.toISOString(),
          })
        ).status
      ).toBe(404);
      expect(await db.teamVendorDismissal.count({ where: { teamId: t } })).toBe(
        0
      );

      const ok = await dismiss('owner', t, body);
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ dismissed: true });
      expect((await candidates('owner', t)).body.candidates).toEqual([]);
      expect(
        await db.teamVendorDismissal.findUniqueOrThrow({
          where: { teamId_vendorId: { teamId: t, vendorId: v1 } },
        })
      ).toMatchObject({ seenEvidenceAt: T1 });
      expect(
        (await audits('vendor.candidate.dismiss')).some(
          l => l.resourceId === `${t}:${v1}`
        )
      ).toBe(true);
      // the same set written again does not bring it back; a new clue (a later evidenceChangedAt) does
      await db.githubRepositoryVendorHint.update({
        where: { id: h.id },
        data: { evidence: [{ kind: 'dependency', value: 'stripe' }] },
      });
      expect((await candidates('owner', t)).body.candidates).toEqual([]);
      await db.githubRepositoryVendorHint.update({
        where: { id: h.id },
        data: { evidenceChangedAt: T2 },
      });
      expect((await candidates('owner', t)).body.candidates).toHaveLength(1);
      // a stale screen dismissing with an older time does not move the stored one backwards
      expect(
        (
          await dismiss('owner', t, {
            vendorId: v1,
            seenEvidenceAt: T2.toISOString(),
          })
        ).status
      ).toBe(200);
      expect(
        (
          await dismiss('owner', t, {
            vendorId: v1,
            seenEvidenceAt: T1.toISOString(),
          })
        ).status
      ).toBe(200);
      expect(
        (
          await db.teamVendorDismissal.findUniqueOrThrow({
            where: { teamId_vendorId: { teamId: t, vendorId: v1 } },
          })
        ).seenEvidenceAt
      ).toEqual(T2);
      expect((await candidates('owner', t)).body.candidates).toEqual([]);
    });

    it('does not let one team dismiss, or see the dismissal of, another team', async () => {
      const t = await freshTeam();
      const mine = await seed(t);
      await hint(mine.repo.id, v1, undefined, T1);
      const theirs = await seed(teamB);
      await hint(theirs.repo.id, v1, undefined, T1);
      expect(
        (
          await dismiss('owner', t, {
            vendorId: v1,
            seenEvidenceAt: T1.toISOString(),
          })
        ).status
      ).toBe(200);
      expect(
        (await candidates('ownerB', teamB)).body.candidates.map(
          (c: { vendor: { id: string } }) => c.vendor.id
        )
      ).toContain(v1);
      expect(
        (
          await dismiss('ownerB', t, {
            vendorId: v1,
            seenEvidenceAt: T1.toISOString(),
          })
        ).status
      ).toBe(404);
    });

    it('"Add" is the inventory API: it needs OWNER / ADMIN and the candidate then leaves the list', async () => {
      const t = await freshTeam();
      const s = await seed(t);
      await hint(s.repo.id, v1);
      expect((await addVendor('member', t, v1)).status).toBe(404);
      expect((await addVendor('owner', t, v1)).status).toBe(201);
      expect((await candidates('owner', t)).body.candidates).toEqual([]);
    });

    it('taking a vendor out of the inventory dismisses it in the same step, until a new clue is found', async () => {
      const t = await freshTeam();
      const s = await seed(t);
      const h = await hint(s.repo.id, v1, undefined, T1);
      expect((await addVendor('owner', t, v1)).status).toBe(201);
      expect((await removeVendor('owner', t, v1)).status).toBe(200);
      const row = await db.teamVendorDismissal.findUniqueOrThrow({
        where: { teamId_vendorId: { teamId: t, vendorId: v1 } },
      });
      expect(row.seenEvidenceAt).toEqual(T1);
      expect((await candidates('owner', t)).body.candidates).toEqual([]);
      await db.githubRepositoryVendorHint.update({
        where: { id: h.id },
        data: { evidenceChangedAt: T2 },
      });
      expect((await candidates('owner', t)).body.candidates).toHaveLength(1);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('binding an installation (ADR-0028 User decision 4)', () => {
    const account = { id: 4242, login: 'octo-user', type: 'User' as const };
    const stub = (installationId: bigint) => ({
      exchangeCode: async () => 'token',
      getAuthenticatedUserId: async () => 4242,
      listUserInstallations: async () => [
        {
          id: Number(installationId),
          account,
          repository_selection: 'selected',
          permissions: { contents: 'read', metadata: 'read' },
          suspended_at: null,
        },
      ],
      getOrgMembership: async () => null,
      revokeUserGrant: async () => undefined,
    });
    const audit = () => ({
      userId: users['owner']!.id,
      ipAddress: '198.51.100.61',
      userAgent: 'test',
    });

    const bind = async (installationId: bigint, now: Date) => {
      const { startInstall, handleCallback } =
        await import('@/app/lib/github/install');
      const started = await startInstall(
        db,
        users['owner']!.id,
        teamA,
        audit(),
        now
      );
      if (typeof started === 'string') throw new Error(started);
      const result = await handleCallback(
        db,
        stub(installationId) as never,
        {
          userId: users['owner']!.id,
          state: started.state,
          code: 'abcd1234',
          target: {
            flow: 'install',
            installationId: installationId.toString(),
          },
          cookieState: started.state,
        },
        audit(),
        now
      );
      expect(result.code).toBe('connected');
      return db.githubInstallation.findUniqueOrThrow({
        where: { githubInstallationId: installationId },
      });
    };

    it('starts the check from the binding for a new installation only, and audits that', async () => {
      const now = new Date();
      const fresh = nextId();
      expect((await bind(fresh, now)).workflowScanEnabledAt).toEqual(now);
      const logged = await db.auditLog.findMany({
        where: { action: 'github.install.bind', resourceId: fresh.toString() },
      });
      expect(logged).toHaveLength(1);
      expect(logged[0]!.details).toMatchObject({ workflowScanEnabled: true });
    });

    it('a connection made before stays opt-in on a rebind, also after GitHub removed it and it is connected again with the same id', async () => {
      const now = new Date();
      const old = nextId();
      await db.githubInstallation.create({
        data: githubInstallationData(teamA, old, {
          workflowScanEnabledAt: null,
        }),
      });
      expect((await bind(old, now)).workflowScanEnabledAt).toBeNull();
      await db.githubInstallation.update({
        where: { githubInstallationId: old },
        data: { removedAt: new Date() },
      });
      const again = await bind(old, now);
      expect(again.removedAt).toBeNull();
      // the earlier value is kept: off stays off
      expect(again.workflowScanEnabledAt).toBeNull();
      const logged = await db.auditLog.findMany({
        where: { action: 'github.install.bind', resourceId: old.toString() },
      });
      expect(
        logged.every(
          l =>
            (l.details as { workflowScanEnabled?: boolean })
              .workflowScanEnabled === false
        )
      ).toBe(true);
      // and a check that was on stays on
      const on = nextId();
      const earlier = new Date('2026-11-01T00:00:00.000Z');
      await db.githubInstallation.create({
        data: githubInstallationData(teamA, on, {
          workflowScanEnabledAt: earlier,
          removedAt: new Date(),
        }),
      });
      expect((await bind(on, now)).workflowScanEnabledAt).toEqual(earlier);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('audit follow-ups', () => {
    it('the project screen does not follow a repository whose installation belongs to another team than the project', async () => {
      const s = await seed(teamA);
      const other = await seed(teamB);
      await finding(s.project.id, 'k');
      // the repository row points at the installation of teamB while the project is teamA's
      await db.githubRepository.update({
        where: { id: s.repo.id },
        data: { installationId: other.installation.id },
      });
      const w = (await projectView('owner', s.project.id)).body.workflow;
      expect(w.state).toBe('no-repository');
      expect(w.findings).toEqual([]);
    });

    it('lists a critical finding even when more than 500 less serious ones sort before it by path', async () => {
      const s = await seed(teamA);
      await db.workflowFinding.createMany({
        data: Array.from({ length: 520 }, (_, i) => ({
          projectId: s.project.id,
          key: `low-${i}`,
          rule: 'checkout-credentials',
          severity: 'low',
          path: `.github/workflows/a-${String(i).padStart(4, '0')}.yml`,
          line: 1,
        })),
      });
      await finding(s.project.id, 'crit', {
        rule: 'pwn-request',
        severity: 'critical',
        path: '.github/workflows/z-last.yml',
      });
      await finding(s.project.id, 'high', {
        severity: 'high',
        path: '.github/workflows/y-last.yml',
      });
      const w = (await projectView('owner', s.project.id)).body.workflow;
      expect(w.findings).toHaveLength(500);
      expect(w.truncated).toBe(true);
      expect(w.findings[0]).toMatchObject({
        severity: 'critical',
        path: '.github/workflows/z-last.yml',
      });
      expect(w.findings[1]).toMatchObject({ severity: 'high' });
      expect(
        w.findings
          .slice(2)
          .every((f: { severity: string }) => f.severity === 'low')
      ).toBe(true);
    });

    it('rejects a state-changing request with a cross-site cookie (403) and changes nothing', async () => {
      const s = await seed(teamA, { scan: null });
      const t = await db.team.create({
        data: { name: `wfx-${stamp}`, slug: `wfx-${stamp}` },
      });
      teams.push(t.id);
      await db.teamMember.create({
        data: { userId: users['owner']!.id, teamId: t.id, role: 'OWNER' },
      });
      const mine = await seed(t.id);
      await hint(mine.repo.id, v1, undefined, T1);
      const cross = {
        cookie: `access_token=${users['owner']!.jwt}`,
        'sec-fetch-site': 'cross-site',
      };
      const patch = await call(
        installationRoute.PATCH,
        'PATCH',
        `/api/github/installations/${s.installation.id}`,
        {
          body: { workflowScan: true },
          params: { id: s.installation.id },
          headers: cross,
        }
      );
      expect(patch.status).toBe(403);
      expect(
        (
          await db.githubInstallation.findUniqueOrThrow({
            where: { id: s.installation.id },
          })
        ).workflowScanEnabledAt
      ).toBeNull();
      const post = await call(
        candidatesRoute.POST,
        'POST',
        `/api/teams/${t.id}/vendor-candidates`,
        {
          body: { vendorId: v1, seenEvidenceAt: T1.toISOString() },
          params: { teamId: t.id },
          headers: cross,
        }
      );
      expect(post.status).toBe(403);
      expect(
        await db.teamVendorDismissal.count({ where: { teamId: t.id } })
      ).toBe(0);
      // the same request from the same origin works
      const same = await call(
        candidatesRoute.POST,
        'POST',
        `/api/teams/${t.id}/vendor-candidates`,
        {
          body: { vendorId: v1, seenEvidenceAt: T1.toISOString() },
          params: { teamId: t.id },
          headers: {
            cookie: `access_token=${users['owner']!.jwt}`,
            'sec-fetch-site': 'same-origin',
          },
        }
      );
      expect(same.status).toBe(200);
    });

    it('two dismissals at once keep the later time (one atomic statement)', async () => {
      const t = await db.team.create({
        data: { name: `wfd-${stamp}`, slug: `wfd-${stamp}` },
      });
      teams.push(t.id);
      await db.teamMember.createMany({
        data: [
          { userId: users['owner']!.id, teamId: t.id, role: 'OWNER' },
          { userId: users['tadmin']!.id, teamId: t.id, role: 'ADMIN' },
        ],
      });
      const mine = await seed(t.id);
      await hint(mine.repo.id, v1, undefined, T2);
      const [a, b] = await Promise.all([
        dismiss('owner', t.id, {
          vendorId: v1,
          seenEvidenceAt: T2.toISOString(),
        }),
        dismiss('tadmin', t.id, {
          vendorId: v1,
          seenEvidenceAt: T0.toISOString(),
        }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(
        (
          await db.teamVendorDismissal.findUniqueOrThrow({
            where: { teamId_vendorId: { teamId: t.id, vendorId: v1 } },
          })
        ).seenEvidenceAt
      ).toEqual(T2);
    });

    it('decides a candidate from ALL the hints of a vendor, and lists at most 20 repositories with the exact count', async () => {
      const t = await db.team.create({
        data: { name: `wfm-${stamp}`, slug: `wfm-${stamp}` },
      });
      teams.push(t.id);
      await db.teamMember.create({
        data: { userId: users['owner']!.id, teamId: t.id, role: 'OWNER' },
      });
      // 25 repositories; the newest clue is on the one that sorts last by name (beyond the 20 that are listed)
      for (let i = 0; i < 25; i++) {
        const s = await seed(t.id, {
          fullName: `octo-org/r-${String(i).padStart(2, '0')}`,
        });
        await hint(s.repo.id, v1, undefined, i === 24 ? T2 : T0);
      }
      const r = (await candidates('owner', t.id)).body.candidates[0];
      expect(r.repositoryCount).toBe(25);
      expect(r.repositories).toHaveLength(20);
      expect(r.evidenceChangedAt).toBe(T2.toISOString());
      // dismissing what a screen saw before the newest clue is refused; with the newest one it hides the vendor
      expect(
        (
          await dismiss('owner', t.id, {
            vendorId: v1,
            seenEvidenceAt: new Date(T2.getTime() + 1000).toISOString(),
          })
        ).status
      ).toBe(400);
      expect(
        (
          await dismiss('owner', t.id, {
            vendorId: v1,
            seenEvidenceAt: T0.toISOString(),
          })
        ).status
      ).toBe(200);
      // the stored time T0 is older than the newest clue (beyond the listed ones): the vendor is still a candidate
      expect((await candidates('owner', t.id)).body.candidates).toHaveLength(1);
      expect(
        (
          await dismiss('owner', t.id, {
            vendorId: v1,
            seenEvidenceAt: T2.toISOString(),
          })
        ).status
      ).toBe(200);
      expect((await candidates('owner', t.id)).body.candidates).toEqual([]);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('switching a repository off (PATCH /api/github/repositories/:id)', () => {
    const switchRepo = (as: string, id: string, enabled: boolean) =>
      call(repositoryRoute.PATCH, 'PATCH', `/api/github/repositories/${id}`, {
        as,
        params: { id },
        body: { enabled },
      });

    it("deletes that repository's findings and hints and resets its workflow columns, in the same step, and leaves the others", async () => {
      const a = await seed(teamA);
      const b = await seed(teamA);
      await finding(a.project.id, 'k');
      await finding(b.project.id, 'k');
      await hint(a.repo.id, v1);
      await hint(b.repo.id, v1);
      const r = await switchRepo('owner', a.repo.id, false);
      expect(r.status).toBe(200);
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: a.repo.id },
      });
      expect(row).toMatchObject({
        enabled: false,
        workflowScanStatus: 'pending',
        workflowInputSha: null,
        workflowScanVersion: null,
        lastWorkflowScanSha: null,
        lastWorkflowScanAt: null,
      });
      expect(
        await db.workflowFinding.count({ where: { projectId: a.project.id } })
      ).toBe(0);
      expect(
        await db.githubRepositoryVendorHint.count({
          where: { repositoryId: a.repo.id },
        })
      ).toBe(0);
      expect(
        await db.workflowFinding.count({ where: { projectId: b.project.id } })
      ).toBe(1);
      expect(
        await db.githubRepositoryVendorHint.count({
          where: { repositoryId: b.repo.id },
        })
      ).toBe(1);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: b.repo.id },
          })
        ).workflowScanStatus
      ).toBe('ok');
    });

    it('a member cannot, and nothing is deleted', async () => {
      const a = await seed(teamA);
      await finding(a.project.id, 'k');
      expect((await switchRepo('member', a.repo.id, false)).status).toBe(403);
      expect((await switchRepo('ownerB', a.repo.id, false)).status).toBe(404);
      expect(
        await db.workflowFinding.count({ where: { projectId: a.project.id } })
      ).toBe(1);
    });

    it('waits for a worker that holds the installation row, then deletes what it wrote (installation, then repository)', async () => {
      const a = await seed(teamA);
      let finished = false;
      let pending: Promise<{ status: number }> | undefined;
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM github_installations WHERE id = ${a.installation.id} FOR SHARE`;
        await tx.$queryRaw`SELECT id FROM github_repositories WHERE id = ${a.repo.id} FOR UPDATE`;
        pending = switchRepo('owner', a.repo.id, false).then(r => {
          finished = true;
          return r;
        });
        await new Promise(resolve => setTimeout(resolve, 600));
        expect(finished).toBe(false);
        await tx.workflowFinding.create({
          data: {
            projectId: a.project.id,
            key: 'late',
            rule: 'permissions',
            severity: 'medium',
            path: '.github/workflows/ci.yml',
          },
        });
      });
      expect((await pending!).status).toBe(200);
      expect(
        await db.workflowFinding.count({ where: { projectId: a.project.id } })
      ).toBe(0);
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('retention (daily job)', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('deletes closed workflow findings after 90 days, never an open one', async () => {
      const s = await seed(teamA);
      const now = new Date();
      await finding(s.project.id, 'old', {
        resolvedAt: new Date(now.getTime() - CLOSED_FINDING_RETENTION_MS - DAY),
      });
      await finding(s.project.id, 'recent', {
        resolvedAt: new Date(now.getTime() - CLOSED_FINDING_RETENTION_MS + DAY),
      });
      await finding(s.project.id, 'open', {
        openedAt: new Date(now.getTime() - 400 * DAY),
      });
      const count = await purgeClosedWorkflowFindings(db, () => now);
      expect(count).toBeGreaterThanOrEqual(1);
      const keys = (
        await db.workflowFinding.findMany({
          where: { projectId: s.project.id },
        })
      )
        .map(f => f.key)
        .sort();
      expect(keys).toEqual(['open', 'recent']);
    });

    it('deletes the matching records (snapshots, ref heads, component sets and components) of a project deleted 30 days ago, not 29', async () => {
      const now = new Date();
      const make = async (deletedDaysAgo: number) => {
        const s = await seed(teamA);
        const set = await db.componentSet.create({
          data: {
            projectId: s.project.id,
            digest: `d-${stamp}-${++seq}`,
            componentCount: 1,
            components: {
              create: [
                { ecosystem: 'npm', name: 'left-pad', version: '1.0.0' },
              ],
            },
          },
        });
        const snap = await db.dependencySnapshot.create({
          data: {
            projectId: s.project.id,
            componentSetId: set.id,
            ref: 'main',
            lockfileKind: 'pnpm-lock',
          },
        });
        await db.projectRefHead.create({
          data: { projectId: s.project.id, ref: 'main', snapshotId: snap.id },
        });
        await db.supplyChainProject.update({
          where: { id: s.project.id },
          data: { deletedAt: new Date(now.getTime() - deletedDaysAgo * DAY) },
        });
        return { s, set, snap };
      };
      const old = await make(REMOVED_RETENTION_MS / DAY + 1);
      const recent = await make(REMOVED_RETENTION_MS / DAY - 1);
      const result = await purgeDeletedProjectFindings(db, () => now);
      expect(result.snapshots).toBeGreaterThanOrEqual(1);
      expect(result.componentSets).toBeGreaterThanOrEqual(1);
      expect(
        await db.dependencySnapshot.count({
          where: { projectId: old.s.project.id },
        })
      ).toBe(0);
      expect(
        await db.projectRefHead.count({
          where: { projectId: old.s.project.id },
        })
      ).toBe(0);
      expect(
        await db.componentSet.count({ where: { projectId: old.s.project.id } })
      ).toBe(0);
      expect(
        await db.setComponent.count({ where: { componentSetId: old.set.id } })
      ).toBe(0);
      expect(
        await db.dependencySnapshot.count({
          where: { projectId: recent.s.project.id },
        })
      ).toBe(1);
      expect(
        await db.componentSet.count({
          where: { projectId: recent.s.project.id },
        })
      ).toBe(1);
      expect(
        await db.setComponent.count({
          where: { componentSetId: recent.set.id },
        })
      ).toBe(1);
      // a live project is never touched
      const live = await seed(teamA);
      const liveSet = await db.componentSet.create({
        data: {
          projectId: live.project.id,
          digest: `l-${stamp}`,
          componentCount: 0,
        },
      });
      await purgeDeletedProjectFindings(db, () => now);
      expect(await db.componentSet.count({ where: { id: liveSet.id } })).toBe(
        1
      );
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('a worker that checked eligibility before the switch-off (CRO-1)', () => {
    const outcome = {
      status: 'ok' as const,
      keepMark: false,
      inputSha: 'c'.repeat(64),
      headSha: 'a'.repeat(40),
      scan: {
        checked: new Set(['.github/workflows/ci.yml']),
        listed: new Set(['.github/workflows/ci.yml']),
        findings: [
          {
            key: 'k1',
            rule: 'permissions',
            severity: 'medium',
            path: '.github/workflows/ci.yml',
            job: null,
            step: null,
            line: 1,
            subject: null,
          },
        ],
      },
      hints: {
        bySlug: new Map([
          [
            `stripe-${stamp}`,
            [{ kind: 'dependency' as const, value: 'stripe' }],
          ],
        ]),
        scope: 'all' as const,
        keepDependencies: false,
      },
    };

    it('writes nothing back: no finding, no hint, and the columns stay pending / null', async () => {
      const s = await seed(teamA);
      await finding(s.project.id, 'old');
      await hint(s.repo.id, v1);
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      // the worker's transaction: eligible is read (no lock), the switch-off commits, then it locks and writes
      const worker = db.$transaction(
        async tx => {
          const eligible = await isRepositoryEligible(tx, s.repo.id);
          await gate;
          if (!eligible) return 'ineligible';
          const on = await workflowScanLock(tx, s.installation.id);
          await tx.githubRepository.update({
            where: { id: s.repo.id },
            data: { lastSyncedAt: new Date() },
          });
          const written = on
            ? await writeWorkflowOutcome(
                tx,
                s.repo.id,
                outcome as never,
                new Date()
              )
            : false;
          return written ? 'written' : 'refused';
        },
        { timeout: 20_000 }
      );
      await new Promise(resolve => setTimeout(resolve, 200));
      const off = await setRepositoryEnabled(
        db,
        users['owner']!.id,
        s.repo.id,
        false,
        { userId: users['owner']!.id, ipAddress: '127.0.0.1', userAgent: null },
        new Date()
      );
      expect(off).toMatchObject({ ok: true, enabled: false });
      release();
      expect(await worker).toBe('refused');
      const row = await db.githubRepository.findUniqueOrThrow({
        where: { id: s.repo.id },
      });
      expect(row).toMatchObject({
        enabled: false,
        workflowScanStatus: 'pending',
        workflowInputSha: null,
        workflowScanVersion: null,
        lastWorkflowScanSha: null,
        lastWorkflowScanAt: null,
      });
      expect(
        await db.workflowFinding.count({ where: { projectId: s.project.id } })
      ).toBe(0);
      expect(
        await db.githubRepositoryVendorHint.count({
          where: { repositoryId: s.repo.id },
        })
      ).toBe(0);
    });

    it('still writes for a repository that is on', async () => {
      const s = await seed(teamA, { status: 'pending', sha: null });
      const written = await db.$transaction(async tx => {
        await workflowScanLock(tx, s.installation.id);
        return writeWorkflowOutcome(
          tx,
          s.repo.id,
          outcome as never,
          new Date()
        );
      });
      expect(written).toBe(true);
      expect(
        await db.workflowFinding.count({ where: { projectId: s.project.id } })
      ).toBe(1);
      expect(
        (
          await db.githubRepository.findUniqueOrThrow({
            where: { id: s.repo.id },
          })
        ).workflowScanStatus
      ).toBe('ok');
    });
  });

  // ------------------------------------------------------------------------------------------------------------
  describe('retention boundaries and batches (CRO-2, CRO-6)', () => {
    it('keeps a closed finding closed exactly 90 days ago and deletes one closed 1 ms earlier', async () => {
      const s = await seed(teamA);
      const now = new Date();
      const cutoff = new Date(now.getTime() - CLOSED_FINDING_RETENTION_MS);
      await finding(s.project.id, 'at', { resolvedAt: cutoff });
      await finding(s.project.id, 'before', {
        resolvedAt: new Date(cutoff.getTime() - 1),
      });
      await purgeClosedWorkflowFindings(db, () => now);
      const keys = (
        await db.workflowFinding.findMany({
          where: { projectId: s.project.id },
        })
      ).map(f => f.key);
      expect(keys).toEqual(['at']);
    });

    it('keeps the records of a project deleted exactly 30 days ago and purges one deleted 1 ms earlier', async () => {
      const now = new Date();
      const cutoff = new Date(now.getTime() - REMOVED_RETENTION_MS);
      const make = async (deletedAt: Date) => {
        const s = await seed(teamA);
        await db.componentSet.create({
          data: {
            projectId: s.project.id,
            digest: `b-${stamp}-${++seq}`,
            componentCount: 0,
          },
        });
        await finding(s.project.id, 'k');
        await db.supplyChainProject.update({
          where: { id: s.project.id },
          data: { deletedAt },
        });
        return s;
      };
      const at = await make(cutoff);
      const before = await make(new Date(cutoff.getTime() - 1));
      await purgeDeletedProjectFindings(db, () => now);
      expect(
        await db.componentSet.count({ where: { projectId: at.project.id } })
      ).toBe(1);
      expect(
        await db.workflowFinding.count({ where: { projectId: at.project.id } })
      ).toBe(1);
      expect(
        await db.componentSet.count({ where: { projectId: before.project.id } })
      ).toBe(0);
      expect(
        await db.workflowFinding.count({
          where: { projectId: before.project.id },
        })
      ).toBe(0);
    });

    it('takes many deleted projects in rounds, each in its own transaction, and skips one that fails', async () => {
      const now = new Date();
      const old = new Date(now.getTime() - REMOVED_RETENTION_MS - 1000);
      // drain what earlier tests left that is already due, so the first
      // project in id order is one of ours
      await purgeDeletedProjectFindings(db, () => now);
      const ids: string[] = [];
      for (let i = 0; i < 45; i++) {
        const s = await seed(teamA);
        await finding(s.project.id, 'k');
        await db.supplyChainProject.update({
          where: { id: s.project.id },
          data: { deletedAt: old },
        });
        ids.push(s.project.id);
      }
      // the first delete fails (a transaction that throws): that project is logged and skipped, the others go
      let calls = 0;
      const flaky = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === '$transaction')
            return (arg: unknown, ...rest: unknown[]) => {
              if (Array.isArray(arg) && ++calls === 1)
                throw new Error('simulated failure');
              return (target.$transaction as (...a: unknown[]) => unknown)(
                arg,
                ...rest
              );
            };
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as typeof db;
      const result = await purgeDeletedProjectFindings(flaky, () => now);
      expect(result.failed).toBe(1);
      expect(result.projects).toBeGreaterThanOrEqual(44);
      const left = await db.workflowFinding.count({
        where: { projectId: { in: ids } },
      });
      expect(left).toBe(1);
      // the next day takes the one that failed
      const again = await purgeDeletedProjectFindings(db, () => now);
      expect(again.projects).toBeGreaterThanOrEqual(1);
      expect(
        await db.workflowFinding.count({ where: { projectId: { in: ids } } })
      ).toBe(0);
    });

    it('stops taking new rounds when the time budget is spent', async () => {
      const now = new Date();
      const s = await seed(teamA);
      await finding(s.project.id, 'k');
      await db.supplyChainProject.update({
        where: { id: s.project.id },
        data: {
          deletedAt: new Date(now.getTime() - REMOVED_RETENTION_MS - 1000),
        },
      });
      const result = await purgeDeletedProjectFindings(db, () => now, 0);
      expect(result.projects).toBe(0);
      expect(
        await db.workflowFinding.count({ where: { projectId: s.project.id } })
      ).toBe(1);
      await purgeDeletedProjectFindings(db, () => now);
    });
  });
});
