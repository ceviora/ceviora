// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { KNOWN_GUARDS, scanRouteSource } from './route-auth-scan';
import { GUARD_KINDS, checkRouteFlow, type FlowKind } from './route-guard-flow';
import { FLOW_ALLOWLIST } from './route-guard-flow-allowlist';

const ROOT = path.resolve(__dirname, '../../..');

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith('_')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...routeFiles(full));
    else if (name === 'route.ts') out.push(full);
  }
  return out.sort();
}

const findings = routeFiles(path.join(ROOT, 'app/api')).flatMap(file => {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  const source = readFileSync(file, 'utf8');
  const guarded = scanRouteSource(source, KNOWN_GUARDS, rel)
    .filter(h => h.guarded)
    .map(h => h.method);
  return checkRouteFlow(source, guarded, rel).map(f => ({
    key: `${rel}#${f.method}`,
    ...f,
  }));
});

const HOW_TO_FIX =
  'A guarded handler must open with `const auth = await requireRequestUser(request); if (auth.response) return auth.response;` ' +
  '(or the equivalent failure test of its guard, see route-guard-flow.ts) as a top-level statement of the handler or of its top-level try, with no return or await before it.';

const SUPPRESSIBLE: FlowKind[] = [
  'return-before-gate',
  'await-before-gate',
  'processed-failure',
];

/** Is the finding covered by an entry of the list? */
function isSuppressed(
  f: {
    key: string;
    kind: FlowKind;
    before?: { count: number; digest: string };
    then?: { digest: string };
  },
  list: typeof FLOW_ALLOWLIST
): boolean {
  // an own, enumerable entry only: not one inherited from a prototype, not one defined as non-enumerable
  const ex = Object.prototype.propertyIsEnumerable.call(list, f.key)
    ? list[f.key]
    : undefined;
  return (
    SUPPRESSIBLE.includes(f.kind) &&
    !!ex &&
    ex.kinds.includes(f.kind) &&
    ex.before.count === f.before?.count &&
    ex.before.digest === f.before?.digest &&
    (f.kind !== 'processed-failure' ||
      (ex.then !== undefined && ex.then.digest === f.then?.digest))
  );
}

describe('route guard flow (real routes)', () => {
  it('every guarded handler returns the guard failure on every path', () => {
    const bad = findings
      .filter(f => !isSuppressed(f, FLOW_ALLOWLIST))
      .map(
        f =>
          `${f.key} [${f.kind}]${f.line ? ` line ${f.line}` : ''}: ${f.detail}` +
          (f.before
            ? ` (before the guard: ${f.before.count} statements, digest ${f.before.digest})`
            : '') +
          (f.then ? ` (gate \`if\`: digest ${f.then.digest})` : '')
      );
    expect(bad, HOW_TO_FIX).toEqual([]);
  });

  it('the allowlist has no stale entries and every entry has a reason', () => {
    const live = new Map<string, Set<FlowKind>>();
    for (const f of findings)
      live.set(f.key, (live.get(f.key) ?? new Set()).add(f.kind));
    for (const [k, ex] of Object.entries(FLOW_ALLOWLIST)) {
      expect([...(live.get(k) ?? [])].sort(), k).toEqual([...ex.kinds].sort());
      expect(ex.reason.trim().length, k).toBeGreaterThan(20);
    }
  });

  it('every known guard has a kind', () => {
    expect(KNOWN_GUARDS.filter(g => !(g in GUARD_KINDS))).toEqual([]);
  });
});

const HEAD = `
import { NextRequest, NextResponse } from 'next/server';
import { requireRequestUser } from '@/app/api/_lib/auth/request-auth';
import { verifyAuthWithBearer } from '@/app/api/_lib/auth';
import { authenticate } from '@/app/lib/supply-chain/management-http';
import { authorizeMetricsScrape } from '@/app/api/_lib/auth/metrics-auth';
import { createProtectedHandler } from '@/app/lib/auth/rbac';
import * as authNs from '@/app/api/_lib/auth/request-auth';
import authDefault from '@/app/api/_lib/auth/request-auth';
`;
const check = (body: string) => checkRouteFlow(HEAD + body, ['GET']);
const kinds = (body: string) => check(body).map(f => f.kind);

describe('route guard flow (fixtures)', () => {
  describe('accepted shapes', () => {
    it.each([
      [
        'response prop',
        `export async function GET(r: NextRequest) {
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json(auth.user);
        }`,
      ],
      [
        'in operator',
        `export async function GET(r: NextRequest) {
          const auth = await authenticate(r);
          if ('response' in auth) return auth.response;
          return NextResponse.json({});
        }`,
      ],
      [
        'destructured response',
        `export async function GET(r: NextRequest) {
          const { user, response } = await requireRequestUser(r);
          if (response) return response;
          return NextResponse.json(user);
        }`,
      ],
      [
        'inside a top-level try and a wrapper call',
        `export const GET = wrap(async (r: NextRequest) => {
          try {
            const auth = await authenticate(r);
            if ('response' in auth) return auth.response;
            return NextResponse.json({});
          } catch { return NextResponse.json({}, { status: 500 }); }
        });`,
      ],
      [
        'denial',
        `export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) return denied;
          return NextResponse.json({});
        }`,
      ],
      [
        'throwing guard awaited',
        `export async function GET(r: NextRequest) {
          await verifyAuthWithBearer(r);
          return NextResponse.json({});
        }`,
      ],
      [
        'namespace import',
        `export async function GET(r: NextRequest) {
          const auth = await authNs.requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`,
      ],
      [
        'try whose catch always returns',
        `export async function GET(r: NextRequest) {
          try {
            await verifyAuthWithBearer(r);
            return NextResponse.json({});
          } catch { return NextResponse.json({}, { status: 401 }); }
          finally { cleanup(); }
        }`,
      ],
      [
        'wrapper',
        `export const GET = createProtectedHandler(async (r: NextRequest) => NextResponse.json({}));`,
      ],
      [
        'handler through a local name',
        `async function handle(r: NextRequest) {
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }
        export const GET = handle;`,
      ],
    ])('%s', (_name, body) => {
      expect(check(body)).toEqual([]);
    });
  });

  describe('rejected shapes', () => {
    it('(1) the result of the guard is dropped', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          await requireRequestUser(r);
          return NextResponse.json({ secret: 1 });
        }`)
      ).toEqual(['no-gate']);
    });

    it('(1) the failure is tested but not returned', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const auth = await requireRequestUser(r);
          if (auth.response) { console.log('denied'); }
          return NextResponse.json({ secret: 1 });
        }`)
      ).toEqual(['no-gate']);
    });

    it('(1) the failure is returned but something else is returned instead of the guard response', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const auth = await requireRequestUser(r);
          if (auth.response) return NextResponse.json({ secret: 1 });
          return NextResponse.json({});
        }`)
      ).toEqual(['no-gate']);
    });

    it('(1) the guard is not awaited', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const auth = requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`)
      ).toEqual(['no-gate']);
    });

    it('(1) the test is on the wrong side', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const auth = await requireRequestUser(r);
          if (!auth.response) return auth.response;
          return NextResponse.json({});
        }`)
      ).toEqual(['no-gate']);
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const d = await authorizeMetricsScrape(r);
          if (!d) return d;
          return NextResponse.json({});
        }`)
      ).toEqual(['no-gate']);
    });

    it('(1) the failure test is not the next statement', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const auth = await requireRequestUser(r);
          const data = await load();
          if (auth.response) return auth.response;
          return NextResponse.json(data);
        }`)
      ).toEqual(['no-gate']);
    });

    it('(2) the guard runs in one branch only', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          if (r.nextUrl.searchParams.get('mine')) {
            const auth = await requireRequestUser(r);
            if (auth.response) return auth.response;
            return NextResponse.json({ mine: 1 });
          }
          return NextResponse.json({ all: 1 });
        }`)
      ).toEqual(['no-gate']);
    });

    it('(2) the guard is in a helper the handler calls', () => {
      expect(
        kinds(`async function helper(r: NextRequest) {
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return null;
        }
        export async function GET(r: NextRequest) {
          return NextResponse.json(await helper(r));
        }`)
      ).toEqual(['no-gate']);
    });

    it('(2) the guard sits in the second of two top-level try blocks only when it is the gate: a nested try is not enough', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          try {
            try {
              const auth = await requireRequestUser(r);
              if (auth.response) return auth.response;
            } catch {}
            return NextResponse.json({});
          } catch { return NextResponse.json({}); }
        }`)
      ).toEqual(['no-gate']);
    });

    it('(3) a return answers before the guard', () => {
      const f = check(`export async function GET(r: NextRequest) {
          if (r.nextUrl.searchParams.get('public')) return NextResponse.json({ data: 1 });
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({ data: 1 });
        }`);
      expect(f.map(x => x.kind)).toEqual(['return-before-gate']);
      expect(f[0].line).toBeGreaterThan(0);
    });

    it('(3) a return in a try before the guard is found too', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          try {
            const id = r.nextUrl.searchParams.get('id');
            if (!id) return NextResponse.json({}, { status: 400 });
            const auth = await requireRequestUser(r);
            if (auth.response) return auth.response;
            return NextResponse.json({});
          } catch { return NextResponse.json({}); }
        }`)
      ).toEqual(['return-before-gate']);
    });

    it('a function in the statements before the gate does not count as a return', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const pick = (x: number) => { return x; };
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json(pick(1));
        }`)
      ).toEqual([]);
    });

    it('a handler that cannot be read is reported', () => {
      expect(
        kinds(`import { make } from './make';
        export const GET = make();`)
      ).toEqual(['unreadable']);
    });

    it('a try whose catch swallows the guard failure is no gate', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          try { await verifyAuthWithBearer(r); } catch {}
          return NextResponse.json({ secret: 1 });
        }`)
      ).toEqual(['no-gate']);
      expect(
        kinds(`export async function GET(r: NextRequest) {
          try {
            const a = await requireRequestUser(r);
            if (a.response) return a.response;
          } catch {}
          return NextResponse.json({ secret: 1 });
        }`)
      ).toEqual(['no-gate']);
    });

    it('a try with a finally that returns is no gate', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          try {
            const a = await requireRequestUser(r);
            if (a.response) return a.response;
            return NextResponse.json({});
          } catch { return NextResponse.json({}, { status: 500 }); }
          finally { return NextResponse.json({ secret: 1 }); }
        }`)
      ).toEqual(['no-gate']);
    });

    it('an async guard that is not awaited is no gate (no guard is synchronous)', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const d = authorizeMetricsScrape(r);
          if (d) return d;
          return NextResponse.json({});
        }`)
      ).toEqual(['no-gate']);
    });

    it('a default import is no guard', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          const auth = await authDefault(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`)
      ).toEqual(['no-gate']);
    });

    it('an await before the guard is reported with the statements before it pinned', () => {
      const f = check(`export async function GET(r: NextRequest) {
          const body = await r.json();
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json(body);
        }`);
      expect(f.map(x => x.kind)).toEqual(['await-before-gate']);
      expect(f[0].before?.count).toBe(1);
      const g = check(`export async function GET(r: NextRequest) {
          const body = await r.text();
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json(body);
        }`);
      expect(g[0].before?.digest).not.toBe(f[0].before?.digest);
    });

    it('a for-await loop before the gate is an await-before-gate', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          for await (const chunk of r.body as any) void chunk;
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`)
      ).toEqual(['await-before-gate']);
    });

    it('an await in the finally of the gate try is an await-before-gate, with the finally pinned', () => {
      const f = check(`export async function GET(r: NextRequest) {
          try {
            const auth = await requireRequestUser(r);
            if (auth.response) return auth.response;
            return NextResponse.json({});
          } catch { return NextResponse.json({}, { status: 500 }); }
          finally { await audit(r); }
        }`);
      expect(f.map(x => x.kind)).toEqual(['await-before-gate']);
      expect(f[0].before?.count).toBe(1);
    });

    it('a finally without await or return leaves the gate in place', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          try {
            const auth = await requireRequestUser(r);
            if (auth.response) return auth.response;
            return NextResponse.json({});
          } catch { return NextResponse.json({}, { status: 500 }); }
          finally { cleanup(); }
        }`)
      ).toEqual([]);
    });

    it('an await using declaration before the gate is an await-before-gate', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          await using res = openResource();
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`)
      ).toEqual(['await-before-gate']);
    });

    it('a plain using declaration before the gate is not an await', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          using res = openResource();
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`)
      ).toEqual([]);
    });

    it('an await in the arguments of the guard call is an await-before-gate', () => {
      const f = check(`export async function GET(r: NextRequest) {
          const auth = await requireRequestUser(await r.json());
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`);
      expect(f.map(x => x.kind)).toEqual(['await-before-gate']);
    });

    it('a local function named like a guard is no guard', () => {
      const src = `import { NextResponse } from 'next/server';
        async function requireRequestUser(r: unknown) { return { user: 1 } as any; }
        export async function GET(r: unknown) {
          const auth = await requireRequestUser(r);
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`;
      expect(checkRouteFlow(src, ['GET']).map(f => f.kind)).toEqual([
        'no-gate',
      ]);
    });
  });
});

describe('route guard flow: the digest of what runs before the guard', () => {
  const digestOf = (before: string, args: string) => {
    const f = checkRouteFlow(
      `${HEAD}
        export async function GET(r: NextRequest) {
          ${before}
          const auth = await requireRequestUser(${args});
          if (auth.response) return auth.response;
          return NextResponse.json({});
        }`,
      ['GET']
    );
    expect(f.map(x => x.kind)).toEqual(['await-before-gate']);
    return f[0]!.before!.digest;
  };

  it('two guard arguments that differ only in what they await have different digests', () => {
    expect(digestOf('const n = 1;', 'await r.json()')).not.toBe(
      digestOf('const n = 1;', 'await r.text()')
    );
  });

  it('a guard argument without an await does not change the digest', () => {
    expect(digestOf('const n = await load();', 'r')).toBe(
      digestOf('const n = await load();', 'r.clone()')
    );
  });
});

describe('route guard flow (denial returns the denial)', () => {
  it('a denial gate that returns something other than the denial is no gate', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) return NextResponse.json({ ok: true });
          return NextResponse.json({});
        }`)
    ).toEqual(['no-gate']);
  });

  it('the same gate that returns the denial passes', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) return denied;
          return NextResponse.json({});
        }`)
    ).toEqual([]);
  });
});

describe('route guard flow (a denial gate returns the denial itself)', () => {
  it('a denial that is only mentioned in the returned response is no gate', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) return NextResponse.json({ ok: true, why: String(denied) });
          return NextResponse.json({});
        }`)
    ).toEqual(['no-gate']);
  });

  it('the same shape through a destructured response is no gate either', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const { response } = await requireRequestUser(r);
          if (response) return NextResponse.json({ ok: true, why: String(response) });
          return NextResponse.json({});
        }`)
    ).toEqual(['no-gate']);
  });

  it.each([
    ['a non-null assertion', 'return denied!;'],
    ['a type assertion in parentheses', 'return (denied as NextResponse);'],
  ])('%s still returns the denial', (_name, then) => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) { ${then} }
          return NextResponse.json({});
        }`)
    ).toEqual([]);
  });

  it('two returns where only one is the denial is no gate', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) {
            if (r.headers.get('x')) return denied;
            return NextResponse.json({ ok: true });
          }
          return NextResponse.json({});
        }`)
    ).toEqual(['no-gate']);
  });
});

describe('route guard flow (a denial gate needs a const and a return)', () => {
  it.each([
    ['let', 'let denied = await authorizeMetricsScrape(r);'],
    ['var', 'var denied = await authorizeMetricsScrape(r);'],
    [
      'a destructured let',
      'let { response: denied } = await requireRequestUser(r);',
    ],
  ])('%s is no gate: it can be reassigned before the return', (_name, decl) => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          ${decl}
          if (denied) { denied = NextResponse.json({ ok: true }); return denied; }
          return NextResponse.json({});
        }`)
    ).toEqual(['no-gate']);
  });

  it('a then-branch that only throws is no gate', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) throw new Error('denied');
          return NextResponse.json({});
        }`)
    ).toEqual(['no-gate']);
  });
});

describe('route guard flow (the failure branch returns the failure unchanged)', () => {
  const resp = (
    then: string,
    opts: { decl?: string; test?: string; after?: string } = {}
  ) => `export async function GET(r: NextRequest) {
          ${opts.decl ?? 'const auth = await requireRequestUser(r);'}
          if (${opts.test ?? 'auth.response'}) ${then} ${opts.after ?? ''}
          return NextResponse.json({});
        }`;

  it.each([
    [
      'the guard result inside a built response',
      'return NextResponse.json({ data: 1, s: String(auth) });',
    ],
    ['an in-operator boolean', "return 'response' in auth;"],
    ['a property of a spread copy', 'return { ...auth }.response;'],
    ['an element access', "return auth['response'];"],
  ])('touching X is no gate: %s', (_name, then) => {
    expect(kinds(resp(`{ ${then} }`))).toEqual(['no-gate']);
  });

  it.each([
    [
      'a status read from the failure',
      'return NextResponse.json({ data: 1 }, { status: auth.response.status });',
    ],
    ['a wrapper call', 'return wrap(auth.response);'],
    ['a method call on the failure', 'return auth.response.clone();'],
    ['a comma expression', 'return (work(), auth.response);'],
    ['a conditional', 'return a ? auth.response : auth.response;'],
    ['a statement before the return', 'log(); return auth.response;'],
    ['an await before the return', 'await audit(r); return auth.response;'],
    [
      'a redeclared X',
      'const auth = { response: NextResponse.json({ secret: 1 }) }; return auth.response;',
    ],
    [
      'a rewritten X',
      'auth.response = NextResponse.json({ secret: 1 }); return auth.response;',
    ],
    ['an inner if', 'if (a) return auth.response; return auth.response;'],
    ['a nested block', '{ return auth.response; }'],
  ])('a processed failure is reported: %s', (_name, then) => {
    expect(kinds(resp(`{ ${then} }`))).toEqual(['processed-failure']);
  });

  it('the callback shape is a processed failure', () => {
    expect(
      kinds(`export const GET = wrap(async (r: NextRequest) => {
          const auth = await authenticate(r);
          if ('response' in auth) {
            return auth.response.status === 401
              ? seeOther('/login')
              : clearStateCookie(auth.response);
          }
          return NextResponse.json({});
        });`)
    ).toEqual(['processed-failure']);
  });

  it.each([
    ['a block with the return', '{ return auth.response; }'],
    ['a non-null assertion', 'return auth.response!;'],
    ['a type assertion', 'return (auth.response as NextResponse);'],
    ['an await of the failure', 'return await auth.response;'],
    ['a satisfies', 'return auth.response satisfies NextResponse;'],
  ])('a plain failure return passes: %s', (_name, then) => {
    expect(kinds(resp(then))).toEqual([]);
  });

  it('a plain gate on the user test passes', () => {
    expect(
      kinds(resp('return auth.response;', { test: '!auth.user' }))
    ).toEqual([]);
  });

  it('a plain gate with an else branch passes', () => {
    expect(
      kinds(resp('return auth.response;', { after: "else { audit('ok'); }" }))
    ).toEqual([]);
  });

  it.each([
    ['let', 'let auth = await requireRequestUser(r);'],
    ['var', 'var auth = await requireRequestUser(r);'],
    ['a let authenticate result', 'let auth = await authenticate(r);'],
  ])('a response guard declared with %s is no gate', (_name, decl) => {
    expect(
      kinds(
        resp(
          '{ auth = { response: NextResponse.json({ ok: true }) }; return auth.response; }',
          { decl }
        )
      )
    ).toEqual(['no-gate']);
    expect(kinds(resp('return auth.response;', { decl }))).toEqual(['no-gate']);
  });

  it('a throwing guard may still be a let', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          let user = await verifyAuthWithBearer(r);
          return NextResponse.json(user);
        }`)
    ).toEqual([]);
  });

  it.each([
    ['a statement before the return', '{ log(); return denied; }'],
    [
      'a redeclared denial',
      '{ const denied = NextResponse.json({ ok: true }); return denied; }',
    ],
    ['an await before the return', '{ await audit(r); return denied; }'],
  ])('a denial gate with %s is a processed failure', (_name, then) => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const denied = await authorizeMetricsScrape(r);
          if (denied) ${then}
          return NextResponse.json({});
        }`)
    ).toEqual(['processed-failure']);
  });

  it('a destructured response with more than the return is a processed failure', () => {
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const { response } = await requireRequestUser(r);
          if (response) { log(); return response; }
          return NextResponse.json({});
        }`)
    ).toEqual(['processed-failure']);
    expect(
      kinds(`export async function GET(r: NextRequest) {
          const { response } = await requireRequestUser(r);
          if (response) {
            const response = NextResponse.json({ ok: true });
            return response;
          }
          return NextResponse.json({});
        }`)
    ).toEqual(['processed-failure']);
  });

  describe('the pin and the exception', () => {
    const ROUTE_ID = 'app/api/x/route.ts#GET';
    const processed = (then: string) => {
      const f = check(resp(then)).find(x => x.kind === 'processed-failure')!;
      return { key: ROUTE_ID, ...f };
    };
    const entry = (f: ReturnType<typeof processed>) => ({
      kinds: ['processed-failure' as FlowKind],
      before: f.before!,
      then: f.then,
      reason: 'a reason long enough to count as one',
    });
    const THEN = '{ log(); return auth.response; }';

    it('carries the pin of the statements before it and a digest of the if', () => {
      const f = processed(THEN);
      expect(f.before).toEqual({ count: 0, digest: 'e3b0c44298fc' });
      expect(f.then?.digest).toMatch(/^[0-9a-f]{12}$/);
    });

    it('a change of whitespace keeps the digest and a change of text does not', () => {
      const a = processed(THEN);
      const b = processed('{   log();\n\n   return   auth.response; }');
      const c = processed('{ log2(); return auth.response; }');
      expect(b.then?.digest).toBe(a.then?.digest);
      expect(c.then?.digest).not.toBe(a.then?.digest);
    });

    it('an await before the gate is reported first, the processed failure last', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          await warm();
          const auth = await requireRequestUser(r);
          if (auth.response) { log(); return auth.response; }
          return NextResponse.json({});
        }`)
      ).toEqual(['await-before-gate', 'processed-failure']);
    });

    it('is found in a top-level try as well', () => {
      expect(
        kinds(`export async function GET(r: NextRequest) {
          try {
            const auth = await requireRequestUser(r);
            if (auth.response) { log(); return auth.response; }
            return NextResponse.json({});
          } catch { return NextResponse.json({}, { status: 500 }); }
        }`)
      ).toEqual(['processed-failure']);
    });

    it('an entry that matches in every part suppresses it', () => {
      const f = processed(THEN);
      expect(isSuppressed(f, { [ROUTE_ID]: entry(f) })).toBe(true);
    });

    it('an entry does not suppress it when a part differs', () => {
      const f = processed(THEN);
      const e = entry(f);
      const wrong = { digest: '0'.repeat(12) };
      expect(isSuppressed(f, { [ROUTE_ID]: { ...e, then: wrong } })).toBe(
        false
      );
      expect(isSuppressed(f, { [ROUTE_ID]: { ...e, then: undefined } })).toBe(
        false
      );
      expect(
        isSuppressed(f, {
          [ROUTE_ID]: {
            ...e,
            before: { ...e.before, count: e.before.count + 1 },
          },
        })
      ).toBe(false);
      expect(
        isSuppressed(f, {
          [ROUTE_ID]: { ...e, kinds: ['await-before-gate' as FlowKind] },
        })
      ).toBe(false);
      expect(isSuppressed(f, {})).toBe(false);
    });

    it.each(['no-gate', 'unreadable'] as FlowKind[])(
      'a %s finding is never suppressed, whatever the entry lists',
      kind => {
        const f = processed(THEN);
        const e = { ...entry(f), kinds: [kind] };
        expect(isSuppressed({ ...f, kind }, { [ROUTE_ID]: e })).toBe(false);
      }
    );
  });
});

describe('route guard flow (the exception list is fixed)', () => {
  it('names the install callback only, in one literal on one line', () => {
    expect(Reflect.ownKeys(FLOW_ALLOWLIST).map(String).join(' ')).toBe(
      'app/api/github/install/callback/route.ts#GET'
    );
  });

  it('is frozen and keeps the plain object prototype', () => {
    expect(Object.isFrozen(FLOW_ALLOWLIST)).toBe(true);
    expect(Object.getPrototypeOf(FLOW_ALLOWLIST)).toBe(Object.prototype);
  });

  it('does not suppress through a hidden or an inherited entry', () => {
    const f = {
      key: 'app/api/x/route.ts#GET',
      kind: 'processed-failure' as FlowKind,
      before: { count: 0, digest: 'e3b0c44298fc' },
      then: { digest: 'ba0fa94c666b' },
    };
    const entry = {
      kinds: ['processed-failure' as FlowKind],
      before: f.before,
      then: f.then,
      reason: 'a reason long enough to count as one',
    };
    expect(isSuppressed(f, { [f.key]: entry })).toBe(true);
    const hidden = {};
    Object.defineProperty(hidden, f.key, { value: entry, enumerable: false });
    expect(isSuppressed(f, hidden)).toBe(false);
    const inherited = Object.create({ [f.key]: entry });
    expect(isSuppressed(f, inherited)).toBe(false);
  });

  it('gives an entry a then digest exactly when it lists processed-failure', () => {
    for (const [k, ex] of Object.entries(FLOW_ALLOWLIST))
      expect(ex.kinds.includes('processed-failure'), k).toBe(
        ex.then !== undefined
      );
  });

  it('has one processed failure among the real routes, in the callback', () => {
    expect(
      findings.filter(f => f.kind === 'processed-failure').map(f => f.key)
    ).toEqual(['app/api/github/install/callback/route.ts#GET']);
  });
});

describe('the flow allow-list is pinned in full', () => {
  // The map is frozen only at the top level, so an assignment into an entry would change it without touching a line
  // above. Pinning the whole content (keys in order, nested values) on one line makes any change an edit of that line.
  const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, v: unknown) =>
      v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map(k => [k, (v as Record<string, unknown>)[k]])
          )
        : v
    );

  it('has exactly the reviewed content', async () => {
    const { createHash } = await import('node:crypto');
    const digest = createHash('sha256')
      .update(canonical(FLOW_ALLOWLIST))
      .digest('hex')
      .slice(0, 12);
    expect(digest).toBe('371c4cd457fa');
  });
});
