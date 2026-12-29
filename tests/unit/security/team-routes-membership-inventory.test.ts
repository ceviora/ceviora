/**
 * Inventory (SEC-6): a team role is not a global permission, so (1) every handler under app/api/teams/[teamId]/** limits
 * the caller to the teamId of the path, and (2) no route passes a permission that a team role lists and the USER role
 * lacks to createProtectedHandler / withRBAC (it would be refused for everybody who has it only through a team).
 *
 * (1) is a membership read in the handler, the invitation helper, or a service call that takes the teamId and the user
 * (`authenticate()` alone only says who the caller is: it limits nothing). A handler that leaves the limit to a service
 * must be on SERVICE_LIMITED with every service it calls on a path, and each of them must be called with the teamId, so
 * a new handler fails until it is listed and a listed one fails when one of its paths stops passing the teamId (SEC-7).
 * Every HTTP method a route exports must be one the scan reads as a handler (`export { h as POST }` is not: TPA-5).
 * The checks are pure functions, and the self-tests below feed them strings that must fail.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  TEAM_ROLE_PERMISSIONS,
} from '@/app/lib/auth/permissions';

const ROOT = join(__dirname, '../../..');
const API = join(ROOT, 'app/api');

function routes(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routes(path);
    return name === 'route.ts' ? [path] : [];
  });
}

/** Limits taken in the handler itself */
const SCOPE_CHECKS = [
  'teamMember.findFirst(',
  'isTeamMember(',
  'mayManageInvitationsOf(',
  'invitationActionHandler(', // runs mayManageInvitationsOf (asserted below)
];

/** Handlers that leave the limit to services called with the teamId of the path and the user: `<route> <METHOD>` -> services */
const SERVICE_LIMITED: Record<string, string[]> = {
  'teams/[teamId]/vendors/route.ts GET': ['listTeamVendors'],
  'teams/[teamId]/vendors/route.ts POST': ['addTeamVendor'],
  'teams/[teamId]/vendors/[vendorId]/route.ts DELETE': ['removeTeamVendor'],
  'teams/[teamId]/findings/route.ts GET': ['listTeamFindings'],
  'teams/[teamId]/findings/[findingId]/acknowledge/route.ts PATCH': [
    'acknowledgeFinding',
  ],
  'teams/[teamId]/workflow-findings/route.ts GET': ['listTeamWorkflowFindings'],
  'teams/[teamId]/vendor-candidates/route.ts GET': ['listVendorCandidates'],
  'teams/[teamId]/vendor-candidates/route.ts POST': ['dismissVendorCandidate'],
  'teams/[teamId]/vendor-incidents/route.ts GET': [
    'listTeamIncidents',
    'listTeamOpenIncidents', // the state=open path
  ],
  'teams/[teamId]/vendor-incidents/[noticeId]/acknowledge/route.ts PATCH': [
    'acknowledgeNotice',
  ],
};

const HANDLER =
  /^export (?:const|async function|function) (GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)\b/gm;

export function handlers(
  source: string
): Array<{ method: string; text: string }> {
  const found = [...source.matchAll(HANDLER)];
  return found.map((m, i) => ({
    method: m[1] as string,
    text: source.slice(m.index, found[i + 1]?.index ?? source.length),
  }));
}

const METHOD = /\b(?:GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)\b/g;

/** Every HTTP method name a source exports: by declaration (`export const GET`) or in braces (`export { h as POST }`) */
export function exportedMethods(source: string): string[] {
  const names = new Set<string>();
  const declared =
    /^export\s+(?:const|let|var|async\s+function|function)\s+(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE)\b/gm;
  for (const m of source.matchAll(declared)) names.add(m[1] as string);
  for (const m of source.matchAll(
    /^export\s+(?:const\s+|type\s+)?\{([^}]*)\}/gm
  ))
    for (const [name] of (m[1] ?? '').matchAll(METHOD)) names.add(name);
  return [...names].sort();
}

/**
 * Whether a handler's text limits the caller to the team of the path: a membership read, or else every listed service
 * is called, and every call of it passes the teamId
 */
export function limitsToTeam(text: string, services: string[] = []): boolean {
  if (SCOPE_CHECKS.some(check => text.includes(check))) return true;
  const flat = text.replace(/\s+/g, ' ');
  return (
    services.length > 0 &&
    services.every(service => {
      const calls = [
        ...flat.matchAll(new RegExp(`\\b${service}\\(([^)]*)\\)`, 'g')),
      ];
      return (
        calls.length > 0 && calls.every(c => /\bteamId\b/.test(c[1] ?? ''))
      );
    })
  );
}

/** The permissions a source passes (PERMISSIONS.X or a 'resource:action' literal) that a team role lists and USER lacks */
export function teamOnlyPermissionsIn(source: string): string[] {
  if (!/createProtectedHandler|withRBAC/.test(source)) return [];
  const user = new Set<string>(ROLE_PERMISSIONS.USER);
  const team = new Set<string>(
    Object.values(TEAM_ROLE_PERMISSIONS).flatMap(list => [...list])
  );
  const byName = PERMISSIONS as Record<string, string>;
  const used = [
    ...[...source.matchAll(/PERMISSIONS\.([A-Z_]+)/g)].map(
      m => byName[m[1] as string] as string
    ),
    ...[...source.matchAll(/['"]([a-z_]+:[a-z_]+)['"]/g)].map(
      m => m[1] as string
    ),
  ];
  return used.filter(p => team.has(p) && !user.has(p));
}

describe('routes under /api/teams/[teamId]', () => {
  const files = routes(join(API, 'teams/[teamId]'));

  it('finds the routes', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  for (const file of files) {
    const rel = relative(API, file);
    const source = readFileSync(file, 'utf8');
    const found = handlers(source);
    it(`${rel} has at least one handler (the scan reads its form)`, () => {
      expect(found.length).toBeGreaterThan(0);
    });
    it(`${rel} exports no method the scan does not read as a handler`, () => {
      expect(found.map(h => h.method).sort()).toEqual(exportedMethods(source));
    });
    for (const { method, text } of found) {
      it(`${method} ${rel} limits the caller to the teamId of the path`, () => {
        expect(limitsToTeam(text, SERVICE_LIMITED[`${rel} ${method}`])).toBe(
          true
        );
      });
    }
  }

  it('every entry of SERVICE_LIMITED is a handler that exists', () => {
    const existing = new Set(
      files.flatMap(file =>
        handlers(readFileSync(file, 'utf8')).map(
          h => `${relative(API, file)} ${h.method}`
        )
      )
    );
    for (const key of Object.keys(SERVICE_LIMITED))
      expect(existing.has(key), key).toBe(true);
  });

  it('invitation-action.ts runs mayManageInvitationsOf before the action', () => {
    const source = readFileSync(
      join(ROOT, 'app/lib/teams/invitation-action.ts'),
      'utf8'
    );
    expect(source).toContain('await mayManageInvitationsOf(teamId, user)');
  });
});

describe('permissions passed to the RBAC middleware', () => {
  it('no route passes a permission that a team role lists and the USER role lacks', () => {
    const offenders = routes(API).flatMap(file =>
      teamOnlyPermissionsIn(readFileSync(file, 'utf8')).map(
        p => `${relative(ROOT, file)}: ${p}`
      )
    );
    expect(offenders).toEqual([]);
  });
});

describe('self-tests: the checks fail on the forms they exist for', () => {
  it('finds `export async function` and `export function` handlers', () => {
    expect(
      handlers(
        'export async function DELETE(req) {}\nexport const GET = x;'
      ).map(h => h.method)
    ).toEqual(['DELETE', 'GET']);
    expect(handlers('export function PATCH() {}').length).toBe(1);
  });

  it('a handler with authenticate() alone limits nothing', () => {
    const text = `export const GET = rateLimited(async (request) => {
      const auth = await authenticate(request);
      return json(await prisma.vendor.findMany());
    });`;
    expect(limitsToTeam(text)).toBe(false);
    expect(limitsToTeam(text, ['listTeamVendors'])).toBe(false);
  });

  it('a listed service called with the teamId limits; a membership read limits', () => {
    expect(
      limitsToTeam(
        'const r = await listTeamVendors(prisma, auth.user.id, teamId);',
        ['listTeamVendors']
      )
    ).toBe(true);
    expect(limitsToTeam('await prisma.teamMember.findFirst({ where })')).toBe(
      true
    );
  });

  it('a handler fails when one of its listed services is missing or called without the teamId', () => {
    const services = ['listTeamIncidents', 'listTeamOpenIncidents'];
    const mixed = `export const GET = rateLimited(async (request) => {
      if (open) return json(await listTeamOpenIncidents(prisma, auth.user.id, otherId));
      return json(await listTeamIncidents(prisma, auth.user.id, teamId));
    });`;
    expect(limitsToTeam(mixed, services)).toBe(false);
    expect(
      limitsToTeam(
        'return json(await listTeamIncidents(prisma, auth.user.id, teamId));',
        services
      )
    ).toBe(false);
    expect(
      limitsToTeam(
        `await listTeamOpenIncidents(prisma, u, teamId);
         await listTeamIncidents(prisma, u, teamId);`,
        services
      )
    ).toBe(true);
  });

  it('HEAD and OPTIONS handlers are read and must limit too', () => {
    const source = `export async function OPTIONS() {
  return json(await prisma.team.findMany());
}
export const HEAD = createProtectedHandler(h);`;
    const found = handlers(source);
    expect(found.map(h => h.method)).toEqual(['OPTIONS', 'HEAD']);
    expect(limitsToTeam(found[0]!.text)).toBe(false);
    expect(exportedMethods(source)).toEqual(['HEAD', 'OPTIONS']);
    expect(exportedMethods('export { h as OPTIONS };')).toEqual(['OPTIONS']);
  });

  it('an exported method in a form the scan does not read is found', () => {
    const source = `export const GET = createProtectedHandler(h);
const post = createProtectedHandler(h2);
export { post as POST };`;
    expect(handlers(source).map(h => h.method)).toEqual(['GET']);
    expect(exportedMethods(source)).toEqual(['GET', 'POST']);
    expect(
      exportedMethods('export const { GET, DELETE } = makeHandlers();')
    ).toEqual(['DELETE', 'GET']);
    expect(exportedMethods("export const dynamic = 'force-dynamic';")).toEqual(
      []
    );
  });

  it('a team-only permission passed to createProtectedHandler is found', () => {
    expect(
      teamOnlyPermissionsIn(
        'export const X = createProtectedHandler(h, PERMISSIONS.TEAM_UPDATE);'
      )
    ).toEqual(['team:update']);
    expect(
      teamOnlyPermissionsIn(
        'export const X = createProtectedHandler(h, PERMISSIONS.TEAM_VIEW);'
      )
    ).toEqual([]);
  });
});
