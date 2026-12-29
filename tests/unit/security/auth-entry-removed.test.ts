// @vitest-environment node
/**
 * The auth entry points that only the removed pilot routes used (the old middleware module with authenticateRequest /
 * requireAdmin / requireAuth, authenticateRequestUser, getServerSession) are gone, and the route scanners no longer
 * list them: a name that no module exports would otherwise keep counting as a guard or a soft resolver in the
 * inventory, and a fixture or a new route could "pass" through it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APPROVED_GUARD_MODULES,
  KNOWN_GUARDS,
  PINNED_MODULES,
  SOFT_RESOLVERS,
  scanRouteSource,
} from './route-auth-scan';
import { GUARD_KINDS, checkRouteFlow } from './route-guard-flow';
import {
  exportPattern as EXPORT_RE,
  sourceFiles as files,
} from '../_shared/source-scan';
import {
  APPLICATION_DIRS,
  APPLICATION_FILES,
  ROOT as root,
} from '../_shared/source-files';

const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('N1: the removed entry points', () => {
  it('app/lib/auth/middleware.ts does not exist', () => {
    expect(existsSync(join(root, 'app/lib/auth/middleware.ts'))).toBe(false);
  });

  it('no code imports lib/auth/middleware', () => {
    const code = [
      'app',
      'lib',
      'contexts',
      'hooks',
      'types',
      'tests',
      'server.ts',
      'worker.ts',
      'proxy.ts',
      'scripts',
    ].flatMap(entry => files(entry, /\.(ts|tsx|mjs|cjs|js)$/));
    const importers = code
      .filter(
        file =>
          file !== relative(root, __filename) &&
          /lib\/auth\/middleware['"]/.test(read(file))
      )
      .sort();
    expect(importers).toEqual([]);
  });

  it('request-auth.ts does not export authenticateRequestUser', () => {
    expect(read('app/api/_lib/auth/request-auth.ts')).not.toMatch(
      /export[^;{]*\bauthenticateRequestUser\b/
    );
  });
});

/** Source files of an approved module: an exact module path, or every file under a path prefix. */
function moduleFiles(module: string): string[] {
  if (module.endsWith('/')) return files(module, /\.tsx?$/);
  return [`${module}.ts`, `${module}/index.ts`].filter(f =>
    existsSync(join(root, f))
  );
}

describe('N2: every scanner name is exported by an approved module', () => {
  const approved = [...new Set(APPROVED_GUARD_MODULES)].flatMap(moduleFiles);

  it('the approved modules are found', () => {
    expect(approved).toContain('app/api/_lib/auth.ts');
    expect(approved).toContain('app/lib/auth/rbac.ts');
  });

  it.each([...KNOWN_GUARDS, ...SOFT_RESOLVERS])(
    '%s is exported by an approved module',
    name => {
      const pinned = PINNED_MODULES[name];
      const candidates = pinned ? moduleFiles(pinned) : approved;
      expect(
        candidates.filter(file => EXPORT_RE(name).test(read(file)))
      ).not.toEqual([]);
    }
  );

  it('GUARD_KINDS has a key for every KNOWN_GUARDS name and nothing else', () => {
    expect(Object.keys(GUARD_KINDS).sort()).toEqual([...KNOWN_GUARDS].sort());
  });

  it('the kinds in use are the four that the scanner still checks', () => {
    expect([...new Set(Object.values(GUARD_KINDS))].sort()).toEqual([
      'denial',
      'response',
      'throws',
      'wrapper',
    ]);
  });
});

describe('N3: the removed names do not count', () => {
  const FROM_AUTH = (names: string) =>
    `import { ${names} } from '@/app/lib/auth/rbac';`;

  it.each(['authenticateRequest', 'requireAdmin', 'requireAuth'])(
    'a call of %s from an approved module is no guard',
    name => {
      const [h] = scanRouteSource(
        `${FROM_AUTH(name)}
        export async function GET(req) { await ${name}(req); return Response.json({}); }`
      );
      expect(h).toMatchObject({ guarded: false, guards: [] });
    }
  );

  it.each(['authenticateRequestUser', 'getServerSession'])(
    'a handler that calls only %s is not soft-only',
    name => {
      const [h] = scanRouteSource(
        `${FROM_AUTH(name)}
        export async function GET(req) { const u = await ${name}(req); return Response.json({ u }); }`
      );
      expect(h).toMatchObject({ guarded: false, softOnly: false });
    }
  );

  const HEAD = `
import { NextRequest, NextResponse } from 'next/server';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import { requireAdmin, authenticateRequest } from '@/app/lib/auth/rbac';
`;
  const kinds = (body: string) =>
    checkRouteFlow(HEAD + body, ['GET']).map(f => f.kind);

  it('the instanceof form is no gate', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
        const a = await requireAdmin(r);
        if (a instanceof NextResponse) return a;
        return NextResponse.json({});
      }`)
    ).toEqual(['no-gate']);
    expect(
      kinds(`export async function GET(r: NextRequest) {
        const a = await requireRequestUser(r);
        if (a instanceof NextResponse) return a;
        return NextResponse.json({});
      }`)
    ).toEqual(['no-gate']);
  });

  it("the 'error' in form is no gate", () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
        const a = await authenticateRequest(r);
        if ('error' in a) return a.error;
        return NextResponse.json(a.user);
      }`)
    ).toEqual(['no-gate']);
    expect(
      kinds(`export async function GET(r: NextRequest) {
        const a = await requireRequestUser(r);
        if ('error' in a) return a.error;
        return NextResponse.json({});
      }`)
    ).toEqual(['no-gate']);
  });
});

describe('W: the claims-only websocket guard is gone', () => {
  const GONE = 'verifyWebSocketToken';
  const CODE_ENTRIES = [
    ...APPLICATION_DIRS,
    ...APPLICATION_FILES,
    'types',
    'scripts',
  ];
  const HEAD = `
import { NextRequest, NextResponse } from 'next/server';
import { ${GONE} } from '@/app/api/_lib/auth';
`;
  const HANDLER = `export async function GET(r: NextRequest) {
  const c = ${GONE}('t');
  if (!c) return NextResponse.json({}, { status: 401 });
  return NextResponse.json({});
}`;
  const AWAITED = HANDLER.replace(`= ${GONE}`, `= await ${GONE}`);

  it('W1: no approved module exports it, and no code mentions it or AuthenticatedRequest', () => {
    const exporters = [...new Set(APPROVED_GUARD_MODULES)]
      .flatMap(moduleFiles)
      .filter(file => EXPORT_RE(GONE).test(read(file)));
    expect(exporters).toEqual([]);
    const word = new RegExp(`\\b(?:${GONE}|AuthenticatedRequest)\\b`);
    const mentions = CODE_ENTRIES.flatMap(entry =>
      files(entry, /\.(?:[cm]?[jt]sx?)$/)
    ).filter(file => word.test(read(file)));
    expect(mentions).toEqual([]);
  });

  it('W2: a handler calling it counts as unguarded', () => {
    const [h] = scanRouteSource(HEAD + HANDLER);
    expect(h).toMatchObject({ guarded: false, guards: [] });
  });

  it('W3: neither the sync nor the awaited form passes the flow check', () => {
    expect(checkRouteFlow(HEAD + HANDLER, ['GET']).map(f => f.kind)).toEqual([
      'no-gate',
    ]);
    expect(checkRouteFlow(HEAD + AWAITED, ['GET']).map(f => f.kind)).toEqual([
      'no-gate',
    ]);
  });

  describe('W4: every non-wrapper guard has an accepted form, and it must be awaited', () => {
    const FORMS: Record<string, (name: string) => string> = {
      response: n =>
        `const a = await ${n}(r); if (a.response) return a.response;`,
      denial: n => `const a = await ${n}(r); if (a) return a;`,
      throws: n => `await ${n}(r);`,
    };
    const handler = (stmts: string) =>
      `export async function GET(r: NextRequest) { ${stmts} return NextResponse.json({}); }`;
    const head = (name: string) => {
      const pinned = PINNED_MODULES[name];
      const from = pinned ? `@/${pinned}` : '@/app/api/_lib/auth';
      return `import { NextRequest, NextResponse } from 'next/server';\nimport { ${name} } from '${from}';\n`;
    };
    const flow = (name: string, stmts: string) =>
      checkRouteFlow(head(name) + handler(stmts), ['GET']).map(f => f.kind);

    const names = Object.entries(GUARD_KINDS)
      .filter(([, kind]) => kind !== 'wrapper')
      .map(([name]) => name);

    it.each(names)(
      '%s: accepted form passes, without await it does not',
      name => {
        const kind = GUARD_KINDS[name]!;
        const form = FORMS[kind];
        if (!form) {
          throw new Error(`no accepted form for the guard kind "${kind}"`);
        }
        const stmts = form(name);
        expect(flow(name, stmts)).toEqual([]);
        expect(flow(name, stmts.replace('await ', ''))).toEqual(['no-gate']);
      }
    );
  });
});
