/**
 * Static check of what a route handler does with its guard.
 *
 * route-auth-scan.ts only sees that a guard is called. This reads the handler's control flow in one fixed shape and
 * reports every handler that is not in it. A handler passes when ONE of these holds:
 *
 *   wrapper   its exported value is `createProtectedHandler(...)` / `withRBAC(...)` (possibly inside other wrappers):
 *             the wrapper runs the inner function only after the guard passed.
 *   gate      in the handler body (or in a `try` block that is a top-level statement of the body) a statement at the
 *             top level of that block is the gate: `const X = await GUARD(...)` followed IMMEDIATELY by an `if` whose
 *             condition is the failure test of that guard and whose then-branch always ends in `return` / `throw`
 *             (and, for guards that hand back the failure response, returns it). A gate in a `try` counts only when
 *             the `catch` (if any) always returns / throws and the `finally` has no return / throw: otherwise a
 *             guard that throws is swallowed and the code after the `try` runs without it. Everything after the gate
 *             is therefore behind the guard on every path.
 *
 * Reported (each with a `kind`):
 *   unreadable          the handler function cannot be found (a call that is not a wrapper, an import, ...).
 *   no-gate             no gate statement: the guard is only called in a branch, in a helper, not awaited, its result
 *                       is dropped or destructured, the failure test is on the wrong side or not followed by return,
 *                       or the gate sits in a `try` whose `catch` / `finally` lets the code after it run.
 *   return-before-gate  a `return` outside nested functions appears before the gate: a path that answers without
 *                       the guard (a rate limiter's 429 is the usual false positive).
 *   await-before-gate   a statement before the gate awaits something (work done for a caller who is not yet known).
 *   processed-failure   the gate's `if` is in place but its then-branch is more than `return F` alone (F is the
 *                       failure: `X.response`, or X itself for a denial): it always exits and every return keeps the
 *                       failure, but it may do other things on the way.
 *   The last three can be listed in route-guard-flow-allowlist.ts; the entry pins the statements before the gate,
 *   and for `processed-failure` also the gate's `if` statement.
 *
 * Guard kinds decide what the failure test must look like (GUARD_KINDS):
 *   response  requireRequestUser / authenticate: `X.response`, `'response' in X`, `!X.user` or `!('user' in X)`,
 *             then a then-branch that is `return X.response` alone (also `const { response } = await ...;
 *             if (response) return response;`), through parentheses / `as` / `!`. `X.response` is the property
 *             access: `'response' in X` is a boolean, `X['response']` and `String(X)` are not the failure.
 *   denial    authorizeMetricsScrape: `if (X)` (X is the denial response or null), then a then-branch that is
 *             `return X` alone (through parentheses / `as` / `!`; a response built from X is no gate).
 *   Both need X to be declared with `const` (a `let` / `var` or a destructured `let` is no gate).
 *   throws    verifyAuth / verifyAuthWithBearer: the call itself throws on failure; it must be awaited at the gate
 *             position (the result may be unused).
 *
 * Limits: a then-branch with anything else in it (a call, a declaration, a nested `if`, an `await`, a returned
 * expression that builds on `X.response`) is reported as `processed-failure`, not accepted. Plain forms keep an
 * `await` only as `return await F` (it waits for the failure itself).
 * Limits: this is a syntactic check on one function body, not a data-flow analysis. It does not follow a guard
 * called inside a helper function (report it, then fix or allowlist with the reason), does not know that a later
 * statement re-reads data through another variable, and trusts that the guards themselves are tested where they
 * live. It does not see a declaration inside the handler that hides a guard's name or the variable `X` (a local
 * `const requireRequestUser = ...` is read as the import), nor a `break` / `continue` that leaves the `try`.
 * X must be a `const` and the `if` the next statement, which closes the reassignment between the call and the `if`;
 * inside the then-branch a plain gate has no statement that could redeclare X or write into it.
 * What it does not see before the gate (so none of it is reported): a call without `await` (`void prisma.x.create()`,
 * a Promise that is dropped or only stored), work in a `catch` block of the gate's `try` (the catch only has to exit),
 * and `.then()` chains. It does report an `await` / `for await` before the gate, in a statement before the `try`, in
 * the part of the `try` before the gate, and in the `finally` of the gate's `try` (the `finally` also runs when
 * the guard refuses, with a return or a throw, so an await in it is work done for a caller nobody has identified), in
 * an `await using` declaration, and in the arguments of the guard call itself.
 * Guards are identified like route-auth-scan.ts (named and namespace imports from an approved module; a default
 * import is none); the import, declaration and export helpers are the ones that file exports.
 */
import { createHash } from 'node:crypto';
import ts from 'typescript';
import {
  HANDLER_METHODS,
  KNOWN_GUARDS,
  PINNED_MODULES,
  collectExports,
  collectImports,
  isApprovedModule,
  topLevelDeclarations,
  type ImportBinding,
} from './route-auth-scan';

export type GuardKind = 'response' | 'denial' | 'throws' | 'wrapper';

/** Every name in KNOWN_GUARDS needs a kind here (the test checks that none is missing). */
export const GUARD_KINDS: Readonly<Record<string, GuardKind>> = {
  requireRequestUser: 'response',
  authenticate: 'response',
  authorizeMetricsScrape: 'denial',
  verifyAuth: 'throws',
  verifyAuthWithBearer: 'throws',
  createProtectedHandler: 'wrapper',
  withRBAC: 'wrapper',
};

export type FlowKind =
  | 'unreadable'
  | 'no-gate'
  | 'return-before-gate'
  | 'await-before-gate'
  | 'processed-failure';

export interface FlowFinding {
  method: string;
  kind: FlowKind;
  detail: string;
  /** 1-based line of the offending statement, when there is one */
  line?: number;
  /** return / await-before-gate: how many statements come before the gate and a digest of their text */
  before?: { count: number; digest: string };
  /** processed-failure: a digest of the text of the gate's `if` statement */
  then?: { digest: string };
}

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n);

function unwrap(n: ts.Expression): ts.Expression {
  let cur = n;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isAwaitExpression(cur)
  )
    cur = cur.expression;
  return cur;
}

/** The guard that `call` invokes: `f(...)` or `ns.f(...)`, by the import rules of route-auth-scan. */
function guardOf(
  call: ts.CallExpression,
  imports: Map<string, ImportBinding>
): { name: string; kind: GuardKind } | null {
  const callee = call.expression;
  let name: string;
  let b: ImportBinding | undefined;
  if (ts.isIdentifier(callee)) {
    b = imports.get(callee.text);
    name = b?.imported ?? '';
  } else if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression)
  ) {
    b = imports.get(callee.expression.text);
    if (b?.imported !== '*') return null;
    name = callee.name.text;
  } else return null;
  if (!b || !isApprovedModule(b.module)) return null;
  const pinned = PINNED_MODULES[name];
  if (pinned !== undefined && pinned !== b.module) return null;
  const kind = GUARD_KINDS[name];
  if (!kind || !KNOWN_GUARDS.includes(name)) return null;
  return { name, kind };
}

/** Does the exported value wrap the handler in a `wrapper` guard (outer wrappers allowed)? */
function hasWrapperGuard(
  node: ts.Node,
  imports: Map<string, ImportBinding>,
  decls: Map<string, ts.Node>,
  seen = new Set<ts.Node>()
): boolean {
  if (seen.has(node)) return false;
  seen.add(node);
  if (ts.isExpression(node)) {
    const e = unwrap(node);
    if (ts.isCallExpression(e)) {
      const g = guardOf(e, imports);
      if (g?.kind === 'wrapper') return true;
      return e.arguments.some(a => hasWrapperGuard(a, imports, decls, seen));
    }
    if (ts.isIdentifier(e)) {
      const t = decls.get(e.text);
      return t ? hasWrapperGuard(t, imports, decls, seen) : false;
    }
  }
  return false;
}

/** The function that is the handler's body: through wrapper calls (`rateLimited(async () => ...)`) and local names. */
function findHandlerFunction(
  node: ts.Node,
  decls: Map<string, ts.Node>,
  seen = new Set<ts.Node>()
): ts.FunctionLikeDeclaration | null {
  if (seen.has(node)) return null;
  seen.add(node);
  if (isFunctionLike(node)) return node;
  if (!ts.isExpression(node)) return null;
  const e = unwrap(node);
  if (isFunctionLike(e)) return e;
  if (ts.isIdentifier(e)) {
    const t = decls.get(e.text);
    return t ? findHandlerFunction(t, decls, seen) : null;
  }
  if (ts.isCallExpression(e)) {
    for (const a of e.arguments) {
      const f = findHandlerFunction(a, decls, seen);
      if (f) return f;
    }
  }
  return null;
}

/** Does every path through `st` end in return / throw? (a conservative reading: block's last, if-else both) */
function alwaysExits(st: ts.Statement): boolean {
  if (ts.isReturnStatement(st) || ts.isThrowStatement(st)) return true;
  if (ts.isBlock(st))
    return st.statements.length > 0 && alwaysExits(st.statements.at(-1)!);
  if (ts.isIfStatement(st))
    return (
      !!st.elseStatement &&
      alwaysExits(st.thenStatement) &&
      alwaysExits(st.elseStatement)
    );
  return false;
}

/** Is `test` true for `n` or for an expression inside it? */
function holds(n: ts.Node, test: (e: ts.Expression) => boolean): boolean {
  let found = false;
  const visit = (x: ts.Node) => {
    if (found) return;
    if (ts.isExpression(x) && test(x)) found = true;
    else ts.forEachChild(x, visit);
  };
  visit(n);
  return found;
}

/** The nodes of `st` that satisfy `pick`, outside nested functions. */
function collect<T extends ts.Node>(
  st: ts.Node,
  pick: (n: ts.Node) => n is T
): T[] {
  const out: T[] = [];
  const visit = (x: ts.Node) => {
    if (isFunctionLike(x)) return;
    if (pick(x)) out.push(x);
    ts.forEachChild(x, visit);
  };
  visit(st);
  return out;
}

const returnsIn = (st: ts.Node) => collect(st, ts.isReturnStatement);
/** An `await`, a `for await` loop or an `await using` declaration. */
const awaitsIn = (st: ts.Node) =>
  collect(
    st,
    (
      n
    ): n is
      ts.AwaitExpression | ts.ForOfStatement | ts.VariableDeclarationList =>
      ts.isAwaitExpression(n) ||
      (ts.isForOfStatement(n) && !!n.awaitModifier) ||
      // `await using x = ...` awaits the disposal at the end of the scope
      (ts.isVariableDeclarationList(n) &&
        (n.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing)
  );
const exitsIn = (st: ts.Node) =>
  collect(
    st,
    (n): n is ts.ReturnStatement | ts.ThrowStatement =>
      ts.isReturnStatement(n) || ts.isThrowStatement(n)
  );

function isId(e: ts.Expression, x: string): boolean {
  const s = unwrap(e);
  return ts.isIdentifier(s) && s.text === x;
}

/** `X.response` as a value (the property access only: `'response' in X` is a boolean). */
function isResponseOf(e: ts.Expression, x: string): boolean {
  const s = unwrap(e);
  return (
    ts.isPropertyAccessExpression(s) &&
    s.name.text === 'response' &&
    isId(s.expression, x)
  );
}

/** `X.name` or `'name' in X`. */
function isMember(e: ts.Expression, x: string, name: string): boolean {
  if (ts.isPropertyAccessExpression(e))
    return e.name.text === name && isId(e.expression, x);
  if (
    ts.isBinaryExpression(e) &&
    e.operatorToken.kind === ts.SyntaxKind.InKeyword
  ) {
    const left = unwrap(e.left);
    return ts.isStringLiteral(left) && left.text === name && isId(e.right, x);
  }
  return false;
}

/** The operand of `!operand`, else null. */
function negated(e: ts.Expression): ts.Expression | null {
  return ts.isPrefixUnaryExpression(e) &&
    e.operator === ts.SyntaxKind.ExclamationToken
    ? unwrap(e.operand)
    : null;
}

/** `X.key` / `'key' in X` / `!X.other` / `!('other' in X)`: the failure test of a guard that returns { key } or { other }. */
function isKeyFailure(
  cond: ts.Expression,
  x: string,
  key: string,
  other: string
): boolean {
  const c = unwrap(cond);
  const inner = negated(c);
  return inner ? isMember(inner, x, other) : isMember(c, x, key);
}

/** The failure test of the guard kind, the right way round (a throwing guard or a wrapper has none). */
function failureTest(st: ts.IfStatement, kind: GuardKind, x: string): boolean {
  if (kind === 'response')
    return isKeyFailure(st.expression, x, 'response', 'user');
  return kind === 'denial' && isId(st.expression, x);
}

/** Is the then-branch `return F` alone (or a block holding only that)? */
function isPlainReturn(
  then: ts.Statement,
  isFailure: (e: ts.Expression) => boolean
): boolean {
  const only = ts.isBlock(then)
    ? then.statements.length === 1
      ? then.statements[0]
      : undefined
    : then;
  return (
    !!only &&
    ts.isReturnStatement(only) &&
    !!only.expression &&
    isFailure(only.expression)
  );
}

/**
 * The gate's `if`: the failure test of the guard the right way round, and a then-branch that answers with the failure.
 *   plain      the then-branch is `return F` alone (or a block holding only that), F being `X.response` / X itself
 *   processed  it always exits and every return keeps the failure (`response`: an expression that holds `X.response`;
 *              `denial`: X itself), but it is not the plain form: reported as `processed-failure`
 */
function gateForm(
  st: ts.Statement,
  kind: GuardKind,
  x: string
): { form: 'plain' | 'processed'; ifSt: ts.IfStatement } | null {
  if (
    !ts.isIfStatement(st) ||
    !alwaysExits(st.thenStatement) ||
    !failureTest(st, kind, x)
  )
    return null;
  const isFailure = (e: ts.Expression) =>
    kind === 'response' ? isResponseOf(e, x) : isId(e, x);
  if (isPlainReturn(st.thenStatement, isFailure))
    return { form: 'plain', ifSt: st };
  const keeps = (e: ts.Expression) =>
    kind === 'response' ? holds(e, isFailure) : isFailure(e);
  const rs = returnsIn(st.thenStatement);
  return rs.length > 0 && rs.every(r => !!r.expression && keeps(r.expression))
    ? { form: 'processed', ifSt: st }
    : null;
}

interface Gate {
  index: number;
  block: readonly ts.Statement[];
  /** the arguments of the guard call: they are evaluated before the guard runs */
  args: readonly ts.Expression[];
  /** the gate's `if` when its then-branch is not the plain `return` of the failure */
  processed?: ts.IfStatement;
}

/** Statement `const X = await GUARD(...)` -> the guard and X; `await GUARD(...)` for a throwing guard has no X. */
function guardStatement(
  st: ts.Statement,
  imports: Map<string, ImportBinding>
): {
  kind: GuardKind;
  name: string;
  x: string | null;
  args: readonly ts.Expression[];
} | null {
  let expr: ts.Expression | undefined;
  let x: string | null = null;
  let viaResponse = false;
  if (ts.isVariableStatement(st)) {
    const decls = st.declarationList.declarations;
    if (decls.length !== 1) return null;
    const d = decls[0];
    if (!d.initializer) return null;
    if (ts.isIdentifier(d.name)) x = d.name.text;
    else if (ts.isObjectBindingPattern(d.name)) {
      // `const { user, response } = await requireRequestUser(...)`: the failure test is on `response` itself
      const el = d.name.elements.find(
        e =>
          !e.dotDotDotToken &&
          (e.propertyName ?? e.name).getText() === 'response' &&
          ts.isIdentifier(e.name)
      );
      if (!el) return null;
      x = (el.name as ts.Identifier).text;
      viaResponse = true;
    } else return null;
    expr = d.initializer;
  } else if (ts.isExpressionStatement(st)) {
    expr = st.expression;
  } else return null;
  // an async guard must be awaited: a Promise is truthy and has no `response`, so an un-awaited guard fails open
  let e = expr;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  const awaited = ts.isAwaitExpression(e);
  const call = unwrap(e);
  if (!ts.isCallExpression(call)) return null;
  const g = guardOf(call, imports);
  if (!g || g.kind === 'wrapper') return null;
  if (!awaited) return null;
  // a destructured `response` is the denial itself: truthy means refuse, and it is what to return
  if (viaResponse && g.kind !== 'response') return null;
  // X must be a `const`: a `let` / `var` can be reassigned before it is returned (a throwing guard has no X to test)
  if (
    g.kind !== 'throws' &&
    ts.isVariableStatement(st) &&
    (st.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const
  )
    return null;
  return {
    kind: viaResponse ? 'denial' : g.kind,
    name: g.name,
    x,
    args: call.arguments,
  };
}

/** Look for the gate in `statements`; returns the statements before it. */
function findGateIn(
  statements: readonly ts.Statement[],
  imports: Map<string, ImportBinding>
): Gate | null {
  for (let i = 0; i < statements.length; i++) {
    const g = guardStatement(statements[i], imports);
    if (!g) continue;
    if (g.kind === 'throws')
      return { index: i, block: statements, args: g.args };
    if (!g.x || i + 1 >= statements.length) continue;
    const gate = gateForm(statements[i + 1], g.kind, g.x);
    if (gate)
      return {
        index: i,
        block: statements,
        args: g.args,
        processed: gate.form === 'processed' ? gate.ifSt : undefined,
      };
  }
  return null;
}

function lineOf(sf: ts.SourceFile, n: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
}

/** A `try` that cannot let the code after it run without the gate: its catch always exits and its finally never does. */
function tryKeepsGate(st: ts.TryStatement): boolean {
  const catchOk = !st.catchClause || alwaysExits(st.catchClause.block);
  const finallyOk = !st.finallyBlock || exitsIn(st.finallyBlock).length === 0;
  return catchOk && finallyOk;
}

/** The statements that run before the gate, or null when there is no (safe) gate. */
function statementsBeforeGate(
  statements: readonly ts.Statement[],
  imports: Map<string, ImportBinding>
): {
  before: ts.Node[];
  args: readonly ts.Expression[];
  processed?: ts.IfStatement;
} | null {
  const top = findGateIn(statements, imports);
  if (top)
    return {
      before: statements.slice(0, top.index),
      args: top.args,
      processed: top.processed,
    };
  for (let i = 0; i < statements.length; i++) {
    const st = statements[i];
    if (!ts.isTryStatement(st) || !tryKeepsGate(st)) continue;
    const inner = findGateIn(st.tryBlock.statements, imports);
    // the finally also runs when the guard refuses (return / throw), so an await in it is work done for a caller nobody has identified
    if (inner)
      return {
        before: [
          ...statements.slice(0, i),
          ...st.tryBlock.statements.slice(0, inner.index),
          ...(st.finallyBlock?.statements ?? []),
        ],
        args: inner.args,
        processed: inner.processed,
      };
  }
  return null;
}

const normalized = (sts: readonly ts.Node[], sf: ts.SourceFile) =>
  sts.map(st => st.getText(sf).replace(/\s+/g, ' ')).join('\n');

const digestOf = (sts: readonly ts.Node[], sf: ts.SourceFile) =>
  createHash('sha256').update(normalized(sts, sf)).digest('hex').slice(0, 12);

function checkFunction(
  fn: ts.FunctionLikeDeclaration,
  imports: Map<string, ImportBinding>,
  sf: ts.SourceFile
): Omit<FlowFinding, 'method'>[] {
  const body = fn.body;
  const found =
    body && ts.isBlock(body)
      ? statementsBeforeGate(body.statements, imports)
      : null;
  if (!found)
    return [
      {
        kind: 'no-gate',
        detail:
          'no `const X = await GUARD(...)` followed by its failure `if` that returns / throws, at the top level of the handler (or of its top-level try, whose catch must exit and whose finally must not)',
      },
    ];
  const { before, args, processed } = found;
  const argAwaits = args.flatMap(a => awaitsIn(a));
  // an await in the guard's own arguments is pinned too, but a call without one keeps the digest of its statements
  const pinned = argAwaits.length > 0 ? [...before, ...args] : before;
  const pin = { count: before.length, digest: digestOf(pinned, sf) };
  const out: Omit<FlowFinding, 'method'>[] = [];
  const ret = before.flatMap(st => returnsIn(st))[0];
  if (ret)
    out.push({
      kind: 'return-before-gate',
      detail: 'a return before the guard answers without it',
      line: lineOf(sf, ret),
      before: pin,
    });
  const aw = [...before.flatMap(st => awaitsIn(st)), ...argAwaits][0];
  if (aw)
    out.push({
      kind: 'await-before-gate',
      detail:
        'an await before the guard does work for a caller who is not known yet',
      line: lineOf(sf, aw),
      before: pin,
    });
  if (processed)
    out.push({
      kind: 'processed-failure',
      detail:
        'the failure branch of the gate does more than `return X.response` (or `return X` for a denial)',
      line: lineOf(sf, processed),
      before: pin,
      then: { digest: digestOf([processed], sf) },
    });
  return out;
}

/**
 * Check every exported handler of one route file that the inventory counts as guarded (it is given the names of the
 * methods to check; the others are public / soft handlers handled in route-auth-inventory.test.ts).
 */
export function checkRouteFlow(
  source: string,
  methods: readonly string[] = HANDLER_METHODS,
  file = 'app/api/x/route.ts'
): FlowFinding[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const decls = topLevelDeclarations(sf);
  const imports = collectImports(sf, file);
  const exported = collectExports(sf, decls, imports).handlers;
  const findings: FlowFinding[] = [];
  for (const method of methods) {
    const node = exported.get(method);
    if (!node) continue;
    if (hasWrapperGuard(node, imports, decls)) continue;
    const fn = findHandlerFunction(node, decls);
    if (!fn) {
      findings.push({
        method,
        kind: 'unreadable',
        detail: 'the handler function was not found in this file',
      });
      continue;
    }
    for (const f of checkFunction(fn, imports, sf))
      findings.push({ method, ...f });
  }
  return findings;
}
