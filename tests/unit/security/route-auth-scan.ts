/**
 * Static scan for API route handlers that call no authentication / authorization guard.
 *
 * Unit of judgement: one exported handler (GET / POST / PUT / PATCH / DELETE / HEAD / OPTIONS) of one
 * `app/api/**\/route.ts`. A handler counts as guarded when its own source, or the source of a top-level function /
 * const of the same file that it references (followed transitively, e.g. `export const POST = handle`), calls a guard.
 *
 * A name counts as a guard only when it is imported from an approved module (APPROVED_GUARD_MODULES): a local
 * function that happens to be called `requireRequestUser` is not one. SOFT_RESOLVERS resolve a user but never refuse, so
 * calling only those does not make a handler guarded.
 *
 * Fail-closed: an export named like a method whose body cannot be read here (`export { GET } from './x'`,
 * `export * from './x'`, an imported name re-exported as GET, a destructured `export const { GET } = make()`)
 * is reported as unguarded with `unresolved` set.
 *
 * Limits (tracked: auth-consolidation.md, SEC-2): it does not prove the guard's result is used, nor that every
 * branch calls it; the guards themselves are tested where they live.
 */
import path from 'node:path';
import ts from 'typescript';

export const HANDLER_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;

/** Functions that authenticate and refuse (401 / 403 / throw / a response to return). */
export const KNOWN_GUARDS: readonly string[] = [
  'requireRequestUser',
  'createProtectedHandler',
  'withRBAC',
  'verifyAuth',
  'verifyAuthWithBearer',
  // supply-chain management API: a thin wrapper over requireRequestUser (user session only; a project token is a 401)
  'authenticate',
  'authorizeMetricsScrape',
];

/**
 * Functions that resolve the user (or null) and never refuse: what the handler does with the answer is not visible
 * here. A handler that calls only these is reported as `softOnly`; the inventory test wants a reason and a test for it.
 */
export const SOFT_RESOLVERS: readonly string[] = [
  'resolveRequestUser',
  // returns { ok, reason }: the caller decides to refuse (used where the token is not the request's own, e.g. a
  // websocket token in the query)
  'resolveUserFromToken',
  // returns { ok, reason }: the CI check route refuses on `ok === false` itself (project token, ADR-0023)
  'checkProjectToken',
];

/**
 * Names that count only when imported from one specific module (a { module, name } pair). `authenticate` and
 * `checkProjectToken` are generic names: the same name from another module, or a local function, is no guard.
 */
export const PINNED_MODULES: Readonly<Record<string, string>> = {
  authenticate: 'app/lib/supply-chain/management-http',
  checkProjectToken: 'app/api/_lib/auth/project-token',
};

/** Modules whose exports are trusted as guards: a path prefix ending in `/` or an exact module path (no extension). */
export const APPROVED_GUARD_MODULES: readonly string[] = [
  'app/api/_lib/auth', // auth.ts and auth/**
  'app/api/_lib/auth/',
  'app/lib/auth/',
  'app/lib/supply-chain/management-http',
];

export interface HandlerScan {
  method: string;
  /** a guard is called */
  guarded: boolean;
  guards: string[];
  /** only SOFT_RESOLVERS are called (never true together with `guarded`) */
  softOnly: boolean;
  softResolvers: string[];
  /** why the handler could not be read; set only when it is reported as unguarded for that reason */
  unresolved?: string;
}

export function isApprovedModule(resolved: string): boolean {
  return APPROVED_GUARD_MODULES.some(m =>
    m.endsWith('/') ? resolved.startsWith(m) : resolved === m
  );
}

/** Repo-relative module path of an import specifier (`@/x` is the repo root; `./x` is relative to the route file). */
export function resolveSpecifier(spec: string, file: string): string {
  if (spec.startsWith('@/')) return spec.slice(2);
  if (spec.startsWith('.'))
    return path.posix.normalize(
      path.posix.join(path.posix.dirname(file), spec)
    );
  return spec;
}

export interface ImportBinding {
  /** the exported name in the module (`default` / `*` for a default / namespace import) */
  imported: string;
  module: string;
}

export function collectImports(
  sf: ts.SourceFile,
  file: string
): Map<string, ImportBinding> {
  const map = new Map<string, ImportBinding>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier))
      continue;
    const mod = resolveSpecifier(st.moduleSpecifier.text, file);
    const clause = st.importClause;
    if (!clause) continue;
    if (clause.name)
      map.set(clause.name.text, { imported: 'default', module: mod });
    const nb = clause.namedBindings;
    if (nb && ts.isNamespaceImport(nb))
      map.set(nb.name.text, { imported: '*', module: mod });
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements)
        map.set(el.name.text, {
          imported: (el.propertyName ?? el.name).text,
          module: mod,
        });
    }
  }
  return map;
}

/** Top-level declarations by name: function declarations and `const x = ...`. */
export function topLevelDeclarations(sf: ts.SourceFile): Map<string, ts.Node> {
  const map = new Map<string, ts.Node>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) map.set(st.name.text, st);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer)
          map.set(d.name.text, d.initializer);
      }
    }
  }
  return map;
}

/** An identifier that refers to a binding: not a property name, an object key, or the name being declared. */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return false;
  if (ts.isPropertyAssignment(p) && p.name === id) return false;
  if (ts.isParameter(p) && p.name === id) return false;
  if (ts.isVariableDeclaration(p) && p.name === id) return false;
  if (ts.isBindingElement(p) && (p.name === id || p.propertyName === id))
    return false;
  return true;
}

interface Called {
  guards: Set<string>;
  soft: Set<string>;
}

function callsIn(
  root: ts.Node,
  decls: Map<string, ts.Node>,
  imports: Map<string, ImportBinding>,
  guardNames: Set<string>,
  softNames: Set<string>
): Called {
  const found: Called = { guards: new Set(), soft: new Set() };
  const seen = new Set<ts.Node>();
  const classify = (name: string, module: string) => {
    const pinned = PINNED_MODULES[name];
    if (pinned !== undefined && pinned !== module) return;
    if (guardNames.has(name)) found.guards.add(name);
    else if (softNames.has(name)) found.soft.add(name);
  };
  const visit = (n: ts.Node) => {
    if (seen.has(n)) return;
    seen.add(n);
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isIdentifier(callee)) {
        const b = imports.get(callee.text);
        if (b && isApprovedModule(b.module)) classify(b.imported, b.module);
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression)
      ) {
        // namespace import: `auth.verifyAuth(req)`
        const b = imports.get(callee.expression.text);
        if (b && b.imported === '*' && isApprovedModule(b.module))
          classify(callee.name.text, b.module);
      }
    }
    if (ts.isIdentifier(n) && isReference(n)) {
      const target = decls.get(n.text);
      if (target && !seen.has(target)) visit(target);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return found;
}

const isMethod = (name: string): name is (typeof HANDLER_METHODS)[number] =>
  (HANDLER_METHODS as readonly string[]).includes(name);

/** What a route file exports: the node behind each exported name, and the method names that cannot be read here. */
export function collectExports(
  sf: ts.SourceFile,
  decls: Map<string, ts.Node>,
  imports: Map<string, ImportBinding>
): { handlers: Map<string, ts.Node>; unresolved: Map<string, string> } {
  const handlers = new Map<string, ts.Node>();
  const unresolved = new Map<string, string>();
  const isExported = (st: ts.Node) =>
    ts.canHaveModifiers(st) &&
    !!ts.getModifiers(st)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);

  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && isExported(st)) {
      handlers.set(st.name.text, st);
    } else if (ts.isVariableStatement(st) && isExported(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) {
          handlers.set(d.name.text, d.initializer);
        } else if (ts.isObjectBindingPattern(d.name)) {
          // export const { GET } = make()
          for (const el of d.name.elements) {
            if (ts.isIdentifier(el.name) && isMethod(el.name.text)) {
              unresolved.set(
                el.name.text,
                'destructured export: the handler is made elsewhere'
              );
            }
          }
        }
      }
    } else if (ts.isExportDeclaration(st)) {
      if (st.moduleSpecifier) {
        if (!st.exportClause) {
          // export * from './x'
          unresolved.set(
            '*',
            '`export * from` re-exports handlers that are not read here'
          );
        } else if (ts.isNamespaceExport(st.exportClause)) {
          // export * as ns from './x': not a handler name
        } else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            if (isMethod(el.name.text))
              unresolved.set(el.name.text, 're-exported from another module');
          }
        }
      } else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) {
          const local = (el.propertyName ?? el.name).text;
          const target = decls.get(local);
          if (target) handlers.set(el.name.text, target);
          else if (isMethod(el.name.text)) {
            unresolved.set(
              el.name.text,
              imports.has(local)
                ? 'an imported function exported as the handler'
                : 'no declaration found in this file'
            );
          }
        }
      }
    }
  }
  return { handlers, unresolved };
}

export function scanRouteSource(
  source: string,
  guardNames: readonly string[] = KNOWN_GUARDS,
  file = 'app/api/x/route.ts',
  softNames: readonly string[] = SOFT_RESOLVERS
): HandlerScan[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const decls = topLevelDeclarations(sf);
  const imports = collectImports(sf, file);
  const guards = new Set(guardNames);
  const soft = new Set(softNames);
  const { handlers, unresolved } = collectExports(sf, decls, imports);

  const result: HandlerScan[] = [];
  const methods: string[] = [...HANDLER_METHODS];
  for (const method of methods) {
    const why = unresolved.get(method);
    if (why) {
      result.push({
        method,
        guarded: false,
        guards: [],
        softOnly: false,
        softResolvers: [],
        unresolved: why,
      });
      continue;
    }
    const node = handlers.get(method);
    if (!node) continue;
    const called = callsIn(node, decls, imports, guards, soft);
    const g = [...called.guards].sort();
    const s = [...called.soft].sort();
    result.push({
      method,
      guarded: g.length > 0,
      guards: g,
      softOnly: g.length === 0 && s.length > 0,
      softResolvers: s,
    });
  }
  const star = unresolved.get('*');
  if (star) {
    result.push({
      method: '*',
      guarded: false,
      guards: [],
      softOnly: false,
      softResolvers: [],
      unresolved: star,
    });
  }
  return result;
}
