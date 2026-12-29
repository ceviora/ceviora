// @vitest-environment node
/**
 * Giving a user a global role from the operator's side (scripts/user-role.ts, app/lib/auth/role-admin.ts): dry-run by
 * default, the role and its audit row in one transaction, refusals that change nothing, the same role twice changes
 * nothing, and the new role takes effect for a session that already exists (the role is read from the database).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];

describe.skipIf(!url)('user:role against PostgreSQL', () => {
  let db: PrismaClient;
  let roleAdmin: typeof import('@/app/lib/auth/role-admin');
  let adminVendors: { POST: Handler };
  const stamp = `${Date.now()}`;
  const users: Record<string, { id: string; jwt: string; email: string }> = {};
  const vendorSlugs: string[] = [];
  const call = callerFor(users, { clientIp: '198.51.100.91' });
  const operator = { user: 'ops', host: 'ops-host' };
  let teamId = '';
  let profileRoute: { GET: Handler };
  let membersRoute: { GET: Handler };
  const roleOf = async (name: string) =>
    (await db.user.findUniqueOrThrow({ where: { id: users[name]!.id } })).role;
  const audits = (name: string) =>
    db.auditLog.findMany({
      where: { action: 'user.role.change', resourceId: users[name]!.id },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    roleAdmin = await import('@/app/lib/auth/role-admin');
    adminVendors = await import('@/app/api/admin/vendors/route');
    profileRoute = await import('@/app/api/user/profile/route');
    membersRoute = await import('@/app/api/teams/[teamId]/members/route');
    const person = async (name: string, over: Record<string, unknown> = {}) => {
      const email = `ur-${name}-${stamp}@example.test`;
      const u = await db.user.create({
        data: { email, passwordHash: 'x', name, ...over },
      });
      users[name] = {
        id: u.id,
        email,
        jwt: signAccessToken({ sub: u.id, email, role: 'USER' }),
      };
    };
    await person('plain');
    await person('again');
    await person('deleted', { deletedAt: new Date() });
    await person('locked', { lockedUntil: new Date(Date.now() + 3_600_000) });
    await person('session');
    await person('lockedSuper', {
      role: 'SUPER_ADMIN',
      lockedUntil: new Date(Date.now() + 3_600_000),
    });
    await person('deletedSuper', {
      role: 'SUPER_ADMIN',
      deletedAt: new Date(),
    });
    teamId = (
      await db.team.create({
        data: { name: `ur-team-${stamp}`, slug: `ur-team-${stamp}` },
      })
    ).id;
    await db.teamMember.create({
      data: { userId: users['plain']!.id, teamId, role: 'OWNER' },
    });
  });

  afterAll(async () => {
    const ids = Object.values(users).map(u => u.id);
    await db.saasVendor.deleteMany({ where: { slug: { in: vendorSlugs } } });
    await db.auditLog.deleteMany({
      where: { OR: [{ userId: { in: ids } }, { resourceId: { in: ids } }] },
    });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
  });

  it('dry-run says what would change and changes nothing', async () => {
    const r = await roleAdmin.changeUserRole(db, {
      operator,
      email: users['plain']!.email,
      role: 'SUPER_ADMIN',
      apply: false,
    });
    expect(r).toEqual({
      ok: true,
      userId: users['plain']!.id,
      from: 'USER',
      to: 'SUPER_ADMIN',
      changed: true,
      applied: false,
    });
    expect(await roleOf('plain')).toBe('USER');
    expect(await audits('plain')).toHaveLength(0);
  });

  it('--apply changes the role and records from / to, matching the e-mail without case', async () => {
    const r = await roleAdmin.changeUserRole(db, {
      operator,
      email: `  ${users['plain']!.email.toUpperCase()} `,
      role: 'ADMIN',
      apply: true,
    });
    expect(r).toMatchObject({
      ok: true,
      applied: true,
      from: 'USER',
      to: 'ADMIN',
    });
    expect(await roleOf('plain')).toBe('ADMIN');
    const rows = await audits('plain');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).toMatchObject({
      from: 'USER',
      to: 'ADMIN',
      operatorUser: 'ops',
      operatorHost: 'ops-host',
    });
    // the target is the resource, not the actor (SEC-3)
    expect(rows[0]!.userId).toBeNull();
  });

  it('the same role again changes nothing and records nothing', async () => {
    const apply = () =>
      roleAdmin.changeUserRole(db, {
        operator,
        email: users['again']!.email,
        role: 'ADMIN',
        apply: true,
      });
    await apply();
    const second = await apply();
    expect(second).toMatchObject({ ok: true, changed: false, applied: false });
    expect(await audits('again')).toHaveLength(1);
  });

  it.each([
    ['an unknown e-mail', 'nobody@example.test', 'SUPER_ADMIN', 'not-found'],
    ['a role outside the enum', null, 'ROOT', 'bad-role'],
    ['a deleted user', 'deleted', 'SUPER_ADMIN', 'deleted'],
    ['a locked user', 'locked', 'SUPER_ADMIN', 'locked'],
  ])('refuses %s and changes nothing', async (_, who, role, reason) => {
    const email =
      who === null
        ? users['plain']!.email
        : who.includes('@')
          ? who
          : users[who]!.email;
    const before = who && !who.includes('@') ? await roleOf(who) : null;
    const r = await roleAdmin.changeUserRole(db, {
      operator,
      email,
      role: role as string,
      apply: true,
    });
    expect(r).toEqual({ ok: false, reason });
    if (who && !who.includes('@')) {
      expect(await roleOf(who)).toBe(before);
      expect(await audits(who)).toHaveLength(0);
    }
  });

  it('a session that already exists gets the new role at once, and loses it on demotion', async () => {
    const body = () => {
      const slug = `ur-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
      vendorSlugs.push(slug);
      return {
        slug,
        displayName: 'Role Test',
        aliases: ['Role Test'],
        domains: ['role-test.example'],
        sources: [],
        revokePlaybook: [],
      };
    };
    const create = () =>
      call(adminVendors.POST, 'POST', '/api/admin/vendors', {
        as: 'session',
        body: body(),
      });
    expect((await create()).status).toBe(403);
    await roleAdmin.changeUserRole(db, {
      operator,
      email: users['session']!.email,
      role: 'SUPER_ADMIN',
      apply: true,
    });
    expect((await create()).status).toBe(201);
    await roleAdmin.changeUserRole(db, {
      operator,
      email: users['session']!.email,
      role: 'USER',
      apply: true,
    });
    expect((await create()).status).toBe(403);
  });

  it('the CLI: dry-run by default, --apply, and exit 1 on a usage error or a refusal', async () => {
    const { main } = await import('../../../scripts/user-role');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main([])).toBe(1);
      expect(await main(['nobody@example.test', 'ADMIN'])).toBe(1);
      expect(await main([users['locked']!.email, 'ADMIN', '--apply'])).toBe(1);
      expect(await main([users['again']!.email, 'USER'])).toBe(0);
      expect(await roleOf('again')).toBe('ADMIN');
      expect(await main([users['again']!.email, 'USER', '--apply'])).toBe(0);
      expect(await roleOf('again')).toBe('USER');
      const out = [...log.mock.calls, ...err.mock.calls].flat().join('\n');
      expect(out).not.toContain('@example.test');
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  });

  it.each(['lockedSuper', 'deletedSuper'])(
    'a %s can always be lowered, with an audit row (SEC-1)',
    async who => {
      const r = await roleAdmin.changeUserRole(db, {
        operator,
        email: users[who]!.email,
        role: 'USER',
        apply: true,
      });
      expect(r).toMatchObject({ ok: true, applied: true, to: 'USER' });
      expect(await roleOf(who)).toBe('USER');
      expect(await audits(who)).toHaveLength(1);
    }
  );

  it('refuses two users whose e-mails differ only in case (SEC-2)', async () => {
    const base = `ur-twin-${stamp}@example.test`;
    const a = await db.user.create({
      data: { email: base, passwordHash: 'x', name: 'twin-a' },
    });
    const b = await db.user.create({
      data: { email: base.toUpperCase(), passwordHash: 'x', name: 'twin-b' },
    });
    users['twinA'] = { id: a.id, email: base, jwt: '' };
    users['twinB'] = { id: b.id, email: base.toUpperCase(), jwt: '' };
    const r = await roleAdmin.changeUserRole(db, {
      operator,
      email: base,
      role: 'SUPER_ADMIN',
      apply: true,
    });
    expect(r).toEqual({ ok: false, reason: 'ambiguous' });
    expect(await roleOf('twinA')).toBe('USER');
    expect(await roleOf('twinB')).toBe('USER');
  });

  it('the profile and the team members no longer report a second factor (SEC-4)', async () => {
    const profile = await call(profileRoute.GET, 'GET', '/api/user/profile', {
      as: 'plain',
    });
    expect(profile.status).toBe(200);
    expect(JSON.stringify(profile.body)).not.toContain('twoFactor');
    const members = await call(
      membersRoute.GET,
      'GET',
      `/api/teams/${teamId}/members`,
      { as: 'plain', params: { teamId } }
    );
    expect(members.status).toBe(200);
    expect(JSON.stringify(members.body)).not.toContain('twoFactor');
  });

  it('a lock that has expired does not stop a raise (CRO-7)', async () => {
    const email = `ur-expired-${stamp}@example.test`;
    const u = await db.user.create({
      data: {
        email,
        passwordHash: 'x',
        name: 'expired',
        lockedUntil: new Date(Date.now() - 60_000),
      },
    });
    users['expired'] = { id: u.id, email, jwt: '' };
    const r = await roleAdmin.changeUserRole(db, {
      operator,
      email,
      role: 'ADMIN',
      apply: true,
    });
    expect(r).toMatchObject({ ok: true, applied: true });
    expect(await roleOf('expired')).toBe('ADMIN');
  });

  it('the CLI names the database it acts on, without credentials (CRO-4)', async () => {
    const { describeTarget } = await import('../../../scripts/user-role');
    expect(
      describeTarget('postgresql://u:secret@db.internal:5433/ceviora')
    ).toBe('db.internal:5433/ceviora');
    expect(describeTarget(undefined)).toMatch(/not set/);
    expect(describeTarget('::')).toMatch(/not a URL/);
  });

  it('the CLI exits 1 and names nobody when the database cannot be reached (TDA-1)', async () => {
    const { main } = await import('../../../scripts/user-role');
    const saved = process.env['DATABASE_URL'];
    process.env['DATABASE_URL'] =
      'postgresql://nobody:x@127.0.0.1:1/unreachable?connect_timeout=2';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main([users['plain']!.email, 'ADMIN', '--apply'])).toBe(1);
      const out = [...log.mock.calls, ...err.mock.calls].flat().join('\n');
      expect(out).toMatch(/user:role failed/);
      expect(out).not.toContain('@example.test');
      expect(out).not.toContain('nobody:x');
    } finally {
      process.env['DATABASE_URL'] = saved;
      log.mockRestore();
      err.mockRestore();
    }
  }, 30_000);

  it('the CLI says when there is nothing to change, and names an unknown OS user', async () => {
    const { main, operatorUser } = await import('../../../scripts/user-role');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await main([users['plain']!.email, 'ADMIN'])).toBe(0);
      expect(log.mock.calls.flat().join('\n')).toMatch(/already has ADMIN/);
    } finally {
      log.mockRestore();
    }
    expect(
      operatorUser(() => {
        throw new Error('no passwd entry');
      })
    ).toBe('unknown');
    expect(operatorUser(() => ({ username: 'ops' }))).toBe('ops');
  });
});
