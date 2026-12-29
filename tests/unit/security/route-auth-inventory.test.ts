// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  scanRouteSource,
  KNOWN_GUARDS,
  SOFT_RESOLVERS,
  HANDLER_METHODS,
} from './route-auth-scan';
import { SESSION_MINTING_PATHS } from '@/app/api/_lib/auth/same-origin';

const ROOT = path.resolve(__dirname, '../../..');
const API_DIR = path.join(ROOT, 'app/api');

/**
 * Handlers that call no guard on purpose: key `<route path>#<METHOD>`, value the reason.
 *
 * A handler belongs here only if it is one of:
 *   1. an authentication entry (login, logout, jwks): it creates or ends the session, or publishes public keys;
 *   2. called by something that cannot hold a credential (a browser sending CSP reports or a CORS preflight, a
 *      health probe, a server-to-server call checked by a shared secret): say what authenticates it instead;
 *   3. a static answer that reads and changes nothing, or is switched off in production.
 * Anything that reads or changes application data does NOT belong here: guard it (requireRequestUser(request) for a
 * read, `{ roles: ['ADMIN'] }` for a change). A new entry needs a reason a reviewer can check.
 */
const PUBLIC_ALLOWLIST: Record<string, string> = {
  // --- authentication itself
  'app/api/auth/login/route.ts#POST':
    'Login: it is what creates the session (rate limited and locked out inside the handler).',
  'app/api/auth/logout/route.ts#GET':
    'Clears the auth cookies and redirects to /login (fixed path). Works with an expired session, so it cannot require one.',
  'app/api/auth/logout/route.ts#POST':
    'Clears the auth cookies. Works with an expired session, so it cannot require one.',
  'app/api/auth/refresh/route.ts#POST':
    'Session refresh (ADR-0027): the refresh cookie is the credential (signature, session row, user checked in the handler); same-origin JSON POST only, rate limited per address, 401 clears the cookies.',
  'app/api/auth/jwks/route.ts#GET':
    'JWKS: public verification keys by definition.',
  'app/api/auth/.well-known/jwks.json/route.ts#GET':
    'JWKS: public verification keys by definition.',
  'app/api/auth/rotate-jwt/route.ts#GET':
    'Static 501 (rotation is not implemented); reads nothing and changes nothing.',
  'app/api/auth/rotate-jwt/route.ts#POST':
    'Static 501 (rotation is not implemented); reads nothing and changes nothing.',
  'app/api/auth/rotate-jwt/route.ts#DELETE':
    'Static 501 (rotation is not implemented); reads nothing and changes nothing.',
  'app/api/auth/clear-lockout/route.ts#POST':
    'Development only (403 elsewhere); clears the lockout of the loopback addresses only. The e2e login setup calls it before it can have a session. Still reachable from the LAN of a dev server: tracked as SEC-10.',

  // --- CORS preflight and HEAD, answered before any credentials exist

  // --- health checks used by probes
  'app/api/health/route.ts#GET':
    'Liveness / readiness probe: the Docker HEALTHCHECK, docker-compose and CI call it without credentials.',

  // --- callers that cannot hold a session
  'app/api/security/csp-report/route.ts#POST':
    'Browsers send CSP violation reports without credentials; the handler validates the report and rate limits per client.',
  'app/api/security/csp-report/route.ts#GET':
    'Static description of the endpoint.',

  // --- GitHub App
  'app/api/github/webhook/route.ts#POST':
    'GitHub is the caller and cannot hold a session: the raw body is verified with HMAC-SHA256 (X-Hub-Signature-256, current or previous secret, constant time) before it is parsed; body capped at 5 MiB, rate limited, deliveries deduplicated, nothing stored (ADR-0026 §5).',

  // --- static or opt-in, no data
  'app/api/docs/route.ts#GET':
    'Swagger UI page; 404 in production unless API_DOCS_ENABLED=true (apiDocsEnabled()).',
  'app/api/docs/openapi.json/route.ts#GET':
    'OpenAPI document; 404 in production unless API_DOCS_ENABLED=true (apiDocsEnabled()).',
};

/**
 * Handlers that call only a soft resolver (resolveRequestUser): they
 * learn who the caller is but do not refuse by themselves, so the inventory cannot tell whether they enforce it.
 * Each needs the reason and a test that proves the behaviour (401 / the reduced answer).
 */
const SOFT_TEST = 'tests/unit/auth/auth-consolidation-hardening.test.ts';
const VARIES_BY_AUTH: Record<string, { reason: string; test: string }> = {
  'app/api/auth/me/route.ts#GET': {
    reason:
      'resolveRequestUser, then 401 / 403 / 503 by the failure; the opt-in dev bypass applies only without a token.',
    test: SOFT_TEST,
  },
  'app/api/ci/check/route.ts#POST': {
    reason:
      'checkProjectToken (project token: hash, expiry, revocation, team state), then 401 on every failure; cookies and user JWTs are not read.',
    test: 'tests/integration/supply-chain/ci-check.db.test.ts',
  },
};

const OPEN_DECISIONS: Record<string, string> = {};

const HOW_TO_FIX =
  'A route handler calls no known guard. If it reads or changes data, guard it: ' +
  "`const { response } = await requireRequestUser(request[, { roles: ['ADMIN'] }]); if (response) return response;`. " +
  'Only if it is (1) an authentication entry, (2) called by something that cannot hold a credential, or (3) a static ' +
  'answer, add it to PUBLIC_ALLOWLIST in tests/unit/security/route-auth-inventory.test.ts with the reason. ' +
  'A handler that calls only resolveRequestUser / resolveUserFromToken needs a VARIES_BY_AUTH entry with a test.';

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    // `_folder` is a private folder in the App Router: it is not routable, so a route.ts below it serves nothing
    if (name.startsWith('_')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...routeFiles(full));
    else if (name === 'route.ts') out.push(full);
  }
  return out.sort();
}

const scans = routeFiles(API_DIR).flatMap(file => {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  return scanRouteSource(readFileSync(file, 'utf8'), KNOWN_GUARDS, rel).map(
    h => ({ key: `${rel}#${h.method}`, ...h })
  );
});

describe('route auth inventory', () => {
  it('finds the route handlers (the scan is not vacuous)', () => {
    expect(scans.length).toBeGreaterThan(75); // 77 handlers after the legacy CVE feature was removed
  });

  it('every handler calls a guard or is on the public allowlist', () => {
    const unguarded = scans
      .filter(
        s =>
          !s.guarded &&
          !s.softOnly &&
          !(s.key in PUBLIC_ALLOWLIST) &&
          !(s.key in OPEN_DECISIONS)
      )
      .map(s =>
        s.unresolved ? `${s.key} (unreadable: ${s.unresolved})` : s.key
      );
    expect(unguarded, HOW_TO_FIX).toEqual([]);
  });

  it('a handler that calls only a soft resolver is listed in VARIES_BY_AUTH', () => {
    const missing = scans
      .filter(
        s =>
          s.softOnly &&
          !(s.key in VARIES_BY_AUTH) &&
          !(s.key in PUBLIC_ALLOWLIST)
      )
      .map(s => s.key);
    expect(missing, HOW_TO_FIX).toEqual([]);
  });

  it('VARIES_BY_AUTH entries are real soft-only handlers with a reason and an existing test', () => {
    const byKey = new Map(scans.map(s => [s.key, s]));
    const stale = Object.keys(VARIES_BY_AUTH).filter(
      k => !byKey.get(k)?.softOnly
    );
    expect(stale).toEqual([]);
    for (const [key, { reason, test }] of Object.entries(VARIES_BY_AUTH)) {
      expect(reason.trim().length, key).toBeGreaterThan(10);
      expect(existsSync(path.join(ROOT, test)), `${key}: ${test}`).toBe(true);
    }
  });

  it('the allowlist has no stale entries (a handler that is gone, or that now has a guard)', () => {
    const byKey = new Map(scans.map(s => [s.key, s]));
    const stale = Object.keys(PUBLIC_ALLOWLIST).filter(
      k => !byKey.has(k) || byKey.get(k)!.guarded
    );
    expect(stale).toEqual([]);
  });

  it('the open decisions have no stale entries and are not also public', () => {
    const byKey = new Map(scans.map(s => [s.key, s]));
    const stale = Object.keys(OPEN_DECISIONS).filter(
      k => !byKey.has(k) || byKey.get(k)!.guarded
    );
    expect(stale).toEqual([]);
    expect(
      Object.keys(OPEN_DECISIONS).filter(k => k in PUBLIC_ALLOWLIST)
    ).toEqual([]);
  });

  it('every allowlist entry has a reason', () => {
    for (const [key, reason] of [
      ...Object.entries(PUBLIC_ALLOWLIST),
      ...Object.entries(OPEN_DECISIONS),
    ]) {
      expect(reason.trim().length, key).toBeGreaterThan(10);
    }
  });

  it('the scan covers the methods a route can export', () => {
    expect([...HANDLER_METHODS]).toEqual([
      'GET',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
      'HEAD',
      'OPTIONS',
    ]);
  });
});

describe('scanRouteSource', () => {
  const GUARD =
    "import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';\n";
  const scan = (src: string) =>
    Object.fromEntries(scanRouteSource(src).map(h => [h.method, h]));

  it('flags a handler without a guard', () => {
    const r = scan(
      `export async function GET(req) { return Response.json({ ok: true }); }`
    );
    expect(r.GET?.guarded).toBe(false);
  });

  it('accepts a guard called in the handler', () => {
    const r = scan(`${GUARD}
      export async function POST(req) {
        const { response } = await requireRequestUser(req, { roles: ['ADMIN'] });
        if (response) return response;
        return Response.json({});
      }`);
    expect(r.POST).toMatchObject({
      guarded: true,
      guards: ['requireRequestUser'],
    });
  });

  it('judges each handler on its own, not the file', () => {
    const r = scan(`import { verifyAuthWithBearer } from '@/app/api/_lib/auth';
      export async function GET(req) { return Response.json({}); }
      export async function POST(req) { await verifyAuthWithBearer(req); return Response.json({}); }`);
    expect(r.GET?.guarded).toBe(false);
    expect(r.POST?.guarded).toBe(true);
  });

  it('a guard in an unrelated function of the file does not count', () => {
    const r = scan(`${GUARD}
      async function other(req) { await requireRequestUser(req); }
      export async function GET(req) { return Response.json({}); }`);
    expect(r.GET?.guarded).toBe(false);
  });

  it('accepts a handler wrapper (export const X = createProtectedHandler(...))', () => {
    const r =
      scan(`import { createProtectedHandler } from '@/app/lib/auth/rbac';
      export const DELETE = createProtectedHandler(async () => Response.json({}), { roles: ['ADMIN'] });`);
    expect(r.DELETE?.guarded).toBe(true);
  });

  it('follows a same-file helper the handler delegates to', () => {
    const r = scan(`${GUARD}
      async function handle(req) { await requireRequestUser(req); return Response.json({}); }
      export const GET = handle;
      export async function PUT(req) { return handle(req); }`);
    expect(r.GET?.guarded).toBe(true);
    expect(r.PUT?.guarded).toBe(true);
  });

  it('follows `export { local as METHOD }`', () => {
    const r = scan(`const open = async () => Response.json({});
      export { open as PATCH };`);
    expect(r.PATCH?.guarded).toBe(false);
    expect(r.PATCH?.unresolved).toBeUndefined();
  });

  it('a guard name that is only mentioned (a string, a comment, an import) is not a call', () => {
    const r = scan(`${GUARD}
      // requireRequestUser(req) is not called here
      export async function GET() { return Response.json({ note: 'requireRequestUser(' }); }`);
    expect(r.GET?.guarded).toBe(false);
  });

  it('recognises a method call on a namespace import (auth.verifyAuth(req))', () => {
    const r = scan(`import * as auth from '@/app/api/_lib/auth';
      export async function GET(req) { await auth.verifyAuth(req); return Response.json({}); }`);
    expect(r.GET?.guarded).toBe(true);
  });

  it('ignores exports that are not handlers', () => {
    expect(
      scanRouteSource(
        `export const runtime = 'nodejs'; export const dynamic = 'force-dynamic';`
      )
    ).toEqual([]);
  });

  it('detects HEAD and OPTIONS handlers', () => {
    const r = scan(`export async function HEAD() { return new Response(null); }
      export async function OPTIONS() { return new Response(null); }`);
    expect(r.HEAD?.guarded).toBe(false);
    expect(r.OPTIONS?.guarded).toBe(false);
    const g = scan(
      `${GUARD} export async function HEAD(req) { await requireRequestUser(req); return new Response(null); }`
    );
    expect(g.HEAD?.guarded).toBe(true);
  });

  it('uses the given guard list', () => {
    const src = `import { mine } from '@/app/api/_lib/auth'; export async function GET(r) { await mine(r); }`;
    expect(scanRouteSource(src)[0]?.guarded).toBe(false);
    expect(scanRouteSource(src, ['mine'])[0]?.guarded).toBe(true);
  });

  it('the known guards include the ones the routes use, and no soft resolver', () => {
    for (const g of [
      'requireRequestUser',
      'createProtectedHandler',
      'withRBAC',
      'verifyAuthWithBearer',
    ])
      expect(KNOWN_GUARDS).toContain(g);
    for (const s of SOFT_RESOLVERS) expect(KNOWN_GUARDS).not.toContain(s);
  });

  describe('fail-closed for exports that cannot be read', () => {
    it.each([
      ['export { GET } from', `export { GET } from './x';`, 'GET'],
      ['export * from', `export * from './x';`, '*'],
      [
        'an imported name exported as GET',
        `import { h } from './h'; export { h as GET };`,
        'GET',
      ],
      ['a destructured export', `export const { GET } = make();`, 'GET'],
      [
        'export { POST as GET } from',
        `export { POST as GET } from './x';`,
        'GET',
      ],
    ])('%s is unguarded and unresolved', (_name, src, method) => {
      const r = scan(src);
      expect(r[method]).toMatchObject({ guarded: false, softOnly: false });
      expect(r[method]?.unresolved).toBeTruthy();
    });

    it('an unreadable export is not rescued by a guard elsewhere in the file', () => {
      const r =
        scan(`${GUARD} async function other(req) { await requireRequestUser(req); }
        export { GET } from './x';`);
      expect(r.GET?.guarded).toBe(false);
    });

    it('a re-export of something that is not a handler name is ignored', () => {
      expect(
        scanRouteSource(
          `export { runtime } from './x'; export { helper as util } from './y';`
        )
      ).toEqual([]);
    });
  });

  describe('approved modules', () => {
    it('a guard name imported from an unapproved module does not count', () => {
      const r = scan(`import { requireRequestUser } from '@/app/lib/my-own';
        export async function GET(req) { await requireRequestUser(req); return Response.json({}); }`);
      expect(r.GET?.guarded).toBe(false);
    });

    it('a local function that is called like a guard does not count', () => {
      const r = scan(`async function requireRequestUser(req) { return true; }
        export async function GET(req) { await requireRequestUser(req); return Response.json({}); }`);
      expect(r.GET?.guarded).toBe(false);
    });

    it('resolves relative imports against the route file', () => {
      const src = `import { requireRequestUser } from '../../_lib/auth/index';
        export async function GET(req) { await requireRequestUser(req); }`;
      expect(
        scanRouteSource(src, KNOWN_GUARDS, 'app/api/reports/x/route.ts')[0]
          ?.guarded
      ).toBe(true);
      expect(
        scanRouteSource(src, KNOWN_GUARDS, 'app/api/a/b/c/route.ts')[0]?.guarded
      ).toBe(false);
    });

    it('an aliased import still counts', () => {
      const r =
        scan(`import { requireRequestUser as guard } from '@/app/api/_lib/auth/request-auth';
        export async function GET(req) { await guard(req); }`);
      expect(r.GET?.guarded).toBe(true);
    });
  });

  describe('soft resolvers', () => {
    it.each(['resolveRequestUser'])(
      '%s alone is soft-only, not guarded',
      fn => {
        const r =
          scan(`import { ${fn} } from '@/app/api/_lib/auth/request-auth';
        export async function GET(req) { const u = await ${fn}(req); return Response.json({ u }); }`);
        expect(r.GET).toMatchObject({
          guarded: false,
          softOnly: true,
          softResolvers: [fn],
        });
      }
    );

    it('checkProjectToken from the project-token module alone is soft-only', () => {
      const r =
        scan(`import { checkProjectToken } from '@/app/api/_lib/auth/project-token';
        export async function POST(req) { const c = checkProjectToken('t', null, new Date()); return Response.json({ c }); }`);
      expect(r.POST).toMatchObject({
        guarded: false,
        softOnly: true,
        softResolvers: ['checkProjectToken'],
      });
    });

    it('a handler that does not call checkProjectToken is unguarded', () => {
      const r =
        scan(`import { bearerToken } from '@/app/api/_lib/auth/project-token';
        export async function POST(req) { return Response.json({ t: bearerToken(req.headers.get('authorization')) }); }`);
      expect(r.POST).toMatchObject({ guarded: false, softOnly: false });
    });

    it('a guard imported from a module that was removed is not a guard', () => {
      for (const [name, mod] of [
        ['requireAdminAuth', '@/app/api/_lib/middleware/admin-auth'],
        [
          'guardDeveloperTools',
          '@/app/api/_lib/security/developer-tools-guard',
        ],
      ]) {
        const r = scan(`import { ${name} } from '${mod}';
        export async function POST(req) { await ${name}(req); }`);
        expect(r.POST, name).toMatchObject({ guarded: false, softOnly: false });
      }
    });

    it('a pinned name from another module is neither a guard nor a soft resolver', () => {
      const r =
        scan(`import { checkProjectToken, authenticate } from '@/app/lib/auth/other';
        export async function POST(req) { checkProjectToken(); await authenticate(req); }`);
      expect(r.POST).toMatchObject({ guarded: false, softOnly: false });
    });

    it('a guard next to a soft resolver is guarded', () => {
      const r =
        scan(`import { resolveRequestUser, requireRequestUser } from '@/app/api/_lib/auth/request-auth';
        export async function GET(req) { await resolveRequestUser(req); await requireRequestUser(req); }`);
      expect(r.GET).toMatchObject({ guarded: true, softOnly: false });
    });
  });

  describe('identifiers that are not references (no false guard through a name)', () => {
    it('a property name equal to a same-file guarded function is not a reference', () => {
      const r = scan(`${GUARD}
        async function check(req) { await requireRequestUser(req); }
        export async function GET(req) { return Response.json({ check: 1, o: x.check }); }`);
      expect(r.GET?.guarded).toBe(false);
    });

    it('a parameter or variable that shadows the name is not a reference', () => {
      const r = scan(`${GUARD}
        async function check(req) { await requireRequestUser(req); }
        export async function GET(check) { const { a: check2 } = {}; let check3 = 1; return Response.json({}); }
        export async function POST(req) { const check = 1; return Response.json({ check }); }`);
      expect(r.GET?.guarded).toBe(false);
    });

    it('a real reference (a call, a shorthand property) is followed', () => {
      const r = scan(`${GUARD}
        async function check(req) { await requireRequestUser(req); }
        export async function GET(req) { return run({ check }); }`);
      expect(r.GET?.guarded).toBe(true);
    });
  });
});

describe('session-minting routes are guarded against cross-origin requests', () => {
  // A route that calls setAuthCookies has no session cookie to check, so proxy.ts guards it by path
  // (SESSION_MINTING_PATHS in app/api/_lib/auth/same-origin.ts). A new one that is not listed there is open to login CSRF.
  const minting = routeFiles(API_DIR)
    .filter(file => readFileSync(file, 'utf8').includes('setAuthCookies('))
    .map(
      file =>
        '/' +
        path
          .relative(path.join(ROOT, 'app'), path.dirname(file))
          .split(path.sep)
          .join('/')
    );

  it('finds the login route (the scan is not vacuous)', () => {
    expect(minting).toContain('/api/auth/login');
  });

  it.each(minting)('%s is in SESSION_MINTING_PATHS', url => {
    expect(SESSION_MINTING_PATHS).toContain(url);
  });
});

describe('the auth allow-lists are pinned on one line', () => {
  // Both objects are plain and open to an entry added at the end of the file. Their keys are fixed in one literal each,
  // so adding or removing a handler is an edit of an existing line.
  it('lists exactly the reviewed public handlers', () => {
    expect(Reflect.ownKeys(PUBLIC_ALLOWLIST).map(String).join(' ')).toBe(
      'app/api/auth/login/route.ts#POST app/api/auth/logout/route.ts#GET app/api/auth/logout/route.ts#POST app/api/auth/refresh/route.ts#POST app/api/auth/jwks/route.ts#GET app/api/auth/.well-known/jwks.json/route.ts#GET app/api/auth/rotate-jwt/route.ts#GET app/api/auth/rotate-jwt/route.ts#POST app/api/auth/rotate-jwt/route.ts#DELETE app/api/auth/clear-lockout/route.ts#POST app/api/health/route.ts#GET app/api/security/csp-report/route.ts#POST app/api/security/csp-report/route.ts#GET app/api/github/webhook/route.ts#POST app/api/docs/route.ts#GET app/api/docs/openapi.json/route.ts#GET'
    );
  });

  it('lists exactly the reviewed handlers that vary by auth', () => {
    expect(Reflect.ownKeys(VARIES_BY_AUTH).map(String).join(' ')).toBe(
      'app/api/auth/me/route.ts#GET app/api/ci/check/route.ts#POST'
    );
  });

  it('has no open decision', () => {
    expect(Reflect.ownKeys(OPEN_DECISIONS).map(String).join(' ')).toBe('');
  });

  it('keeps the three tables plain objects', () => {
    for (const table of [PUBLIC_ALLOWLIST, VARIES_BY_AUTH, OPEN_DECISIONS])
      expect(Object.getPrototypeOf(table)).toBe(Object.prototype);
  });

  it('answers membership for every scanned handler by an own enumerable entry only', () => {
    // An entry defined as non-enumerable, or one inherited from Object.prototype, is seen by `in` but not by the
    // enumeration the other tests use.
    expect(scans.length).toBeGreaterThan(0);
    for (const { key } of scans)
      for (const table of [PUBLIC_ALLOWLIST, VARIES_BY_AUTH, OPEN_DECISIONS])
        expect(key in table, key).toBe(
          Object.prototype.propertyIsEnumerable.call(table, key)
        );
  });
});
