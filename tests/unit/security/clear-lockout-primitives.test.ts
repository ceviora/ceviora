/**
 * The calls inside the account lockout, pinned by normalised name and count (#427 CRO-8 / SEC-12). The callers test
 * (clear-lockout-callers.test.ts) pins who may call `clearLockout`; this file pins what the definition itself does, so a
 * new way to clear or write the state inside it fails here, however it is spelled:
 *
 * - Each call, tagged template and `new` in app/lib/auth/accountLockout.ts is named after its callee with the outer
 *   expressions taken off at every step of the receiver chain (`x!`, `x as T`, `<T>x`, `x satisfies T`, `(x)`), a string
 *   element access read as a property (`redis['del']` is `redis.del`) and any other element access as `<computed>`.
 *   `this` is named too, so `this['clearDatabaseState']` is `this.clearDatabaseState`.
 * - Every name outside a short list of pure ones (the logger, `Date`, `Math`, `JSON`, `Boolean()`, `super()`, `new Date`)
 *   is compared with a table of name:count as a whole, so an unknown spelling is a new name and fails; Prisma calls
 *   (`prisma.auditLog.*`, `prisma.$executeRaw` as a tagged template) and Redis calls are in the same table.
 * - The module's Redis state (`redisClient`, `redisConfiguredButUnavailable`) is named a pinned number of times each
 *   (declaration, the one write and the reads), and its writes are counted once each in every form (`=`, a compound
 *   assignment, `++`, a destructuring pattern, a `for…of` / `for…in` variable): a write added anywhere, or a read
 *   turned into a write, fails one of the two. Setting the client to null would send a configured Redis to the database
 *   path, where a locked account reads as open.
 * - Decorators are counted as `@<name>` with the calls. The definition's default exports, and the loopback route's 403
 *   branch, are read as syntax (a comment that spells the 403 does not count, an anonymous default export does).
 *
 * When a change to the definition fails here: the table and the counts are a test, so changing them is a change of an
 * existing test (a stop for the User's approval) and goes with a security audit of the definition's change, as a new
 * caller of `clearLockout` does in the callers test. Do not rewrite the table to make a failure pass.
 *
 * What it cannot see: a pinned call moved to another place with the same name and count, or called with other
 * arguments; the one write of a state name moved (turned into a read while another read becomes the write, so both
 * counts stay), and the value that write gives; a name on the pure list shadowed by a local of the same name; and effects outside the file (the callers
 * test covers the other files, a review covers the rest). Writes that are not calls and not the two state names (a
 * setting such as `LOCKOUT_CONFIG.maxAttempts`, `process.env`) and changes of control or values that keep the table
 * (`if (redis && false)`, another return value) are left to the behaviour tests of the lockout
 * (tests/unit/auth/account-lockout-*.test.ts). The callers test also cannot see a Markdown `lockout*` glob, a
 * NUL in an extensionless script, or a tracked directory link or a tracked file deleted only in the working tree (those
 * fail its read, closed); they stay outside both nets. It reads the two files and needs neither git nor another test
 * file, so it runs in the exported tree as it is.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const DEFINITION = 'app/lib/auth/accountLockout.ts';
const LOOPBACK_ROUTE = 'app/api/auth/clear-lockout/route.ts';
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const parse = (text: string) =>
  ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);

/** The expression without its outer wrappers (`(x)`, `x as T`, `<T>x`, `x!`, `x satisfies T`), by the public guards. */
function unwrap(node: ts.Expression): ts.Expression {
  let e = node;
  for (;;) {
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isTypeAssertionExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isPartiallyEmittedExpression(e)
    )
      e = e.expression;
    else return e;
  }
}

/** The callee's name with the outer expressions off at every step; a string element access reads as a property. */
function calleeName(node: ts.Expression): string {
  const e = unwrap(node);
  if (ts.isIdentifier(e) || ts.isPrivateIdentifier(e)) return e.text;
  if (e.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (e.kind === ts.SyntaxKind.SuperKeyword) return 'super';
  if (ts.isPropertyAccessExpression(e))
    return `${calleeName(e.expression)}.${e.name.text}`;
  if (ts.isElementAccessExpression(e))
    return `${calleeName(e.expression)}.${
      ts.isStringLiteralLike(e.argumentExpression)
        ? e.argumentExpression.text
        : '<computed>'
    }`;
  if (ts.isCallExpression(e)) return `${calleeName(e.expression)}()`;
  return `<${ts.SyntaxKind[e.kind]}>`;
}

// One member of a pure receiver, no chain after it (`JSON.parse(x).del()` stays in the table)
const PURE_RECEIVERS = /^(authLogger|Date|Math|JSON)\.[\w$]+$/;
const PURE_NAMES = new Set(['Boolean', 'super', 'new Date']);

/** name:count of every call, tagged template and `new` outside the pure ones, sorted. */
function callTable(file: ts.SourceFile): string[] {
  const counts = new Map<string, number>();
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) add(calleeName(n.expression));
    else if (ts.isTaggedTemplateExpression(n)) add(`${calleeName(n.tag)}\`\``);
    else if (ts.isNewExpression(n)) add(`new ${calleeName(n.expression)}`);
    else if (ts.isDecorator(n)) add(`@${calleeName(n.expression)}`);
    ts.forEachChild(n, walk);
  };
  walk(file);
  return [...counts]
    .filter(([k]) => !PURE_RECEIVERS.test(k) && !PURE_NAMES.has(k))
    .map(([k, n]) => `${k}:${n}`)
    .sort();
}

/** `a = b` and the compound assignments (`+=`, `??=`, …). */
function isAssignment(n: ts.Node): n is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(n) &&
    n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

/** `for (x of …)` / `for (x in …)` over an existing binding (not a declaration of a new one). */
function isLoopOverAName(
  n: ts.Node
): n is ts.ForOfStatement | ts.ForInStatement {
  return (
    (ts.isForOfStatement(n) || ts.isForInStatement(n)) &&
    !ts.isVariableDeclarationList(n.initializer)
  );
}

/** `++x`, `x++`, `--x`, `x--`. */
function isIncDec(
  n: ts.Node
): n is ts.PrefixUnaryExpression | ts.PostfixUnaryExpression {
  return (
    (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
    (n.operator === ts.SyntaxKind.PlusPlusToken ||
      n.operator === ts.SyntaxKind.MinusMinusToken)
  );
}

/**
 * The identifiers written anywhere in the file: the left side of `=` and the compound assignments, `++` / `--`, and
 * inside a destructuring target (array and object patterns, spread, `a: x`, the shorthand `{ x }`) and the variable of
 * `for…of` / `for…in`. A default inside a pattern (`[x = v]`) is itself an assignment and is met once, by the walk.
 */
function writtenIdentifiers(file: ts.SourceFile): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const target = (e: ts.Expression): void => {
    const t = unwrap(e);
    if (ts.isIdentifier(t)) found.push(t);
    else if (ts.isArrayLiteralExpression(t))
      for (const el of t.elements)
        target(ts.isSpreadElement(el) ? el.expression : el);
    else if (ts.isObjectLiteralExpression(t))
      for (const p of t.properties) {
        if (ts.isShorthandPropertyAssignment(p)) found.push(p.name);
        else if (ts.isPropertyAssignment(p)) target(p.initializer);
        else if (ts.isSpreadAssignment(p)) target(p.expression);
      }
  };
  const walk = (n: ts.Node): void => {
    if (isAssignment(n)) target(n.left);
    if (isLoopOverAName(n)) target(n.initializer as ts.Expression);
    if (isIncDec(n)) target(n.operand);
    ts.forEachChild(n, walk);
  };
  walk(file);
  return found;
}

/** How many times each name is written (see writtenIdentifiers), anywhere in the file. */
function writes(file: ts.SourceFile, names: string[]): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(
    names.map(n => [n, 0])
  );
  for (const id of writtenIdentifiers(file))
    if (Object.hasOwn(out, id.text)) out[id.text]! += 1;
  return out;
}

/** How many times each name appears as an identifier (declaration, writes in any form, reads), anywhere in the file. */
function mentions(
  file: ts.SourceFile,
  names: string[]
): Record<string, number> {
  const out: Record<string, number> = Object.fromEntries(
    names.map(n => [n, 0])
  );
  const walk = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && Object.hasOwn(out, n.text)) out[n.text]! += 1;
    ts.forEachChild(n, walk);
  };
  walk(file);
  return out;
}

/** The places where `name` is read (not declared, not written), found by syntax, as source ranges. */
function reads(
  text: string,
  name: string
): Array<{ start: number; end: number }> {
  const file = parse(text);
  const written = new Set<ts.Node>(writtenIdentifiers(file));
  const found: Array<{ start: number; end: number }> = [];
  const walk = (n: ts.Node): void => {
    if (
      ts.isIdentifier(n) &&
      n.text === name &&
      !written.has(n) &&
      !(ts.isVariableDeclaration(n.parent) && n.parent.name === n)
    )
      found.push({ start: n.getStart(file), end: n.getEnd() });
    ts.forEachChild(n, walk);
  };
  walk(file);
  return found;
}

function defaultExports(file: ts.SourceFile): string[] {
  return file.statements
    .filter(
      s =>
        ts.isExportAssignment(s) ||
        (ts.canHaveModifiers(s) &&
          (ts.getModifiers(s) ?? []).some(
            m => m.kind === ts.SyntaxKind.DefaultKeyword
          ))
    )
    .map(s => s.getText(file).replace(/\s+/g, ' ').slice(0, 60));
}

const TABLE = [
  'createFailFastRedisClient:1',
  'firstConnection:3',
  'isUnwritable:1',
  'markUnwritable:2',
  'new AccountLockout:1',
  'new LockoutStateUnavailableError:7',
  'new Map:1',
  'prisma.auditLog.count:1',
  'prisma.auditLog.create:2',
  'prisma.auditLog.findFirst:1',
  'rateLimitIpKey:3',
  'reconnectAfterTimeout:3',
  'redis.del:1',
  'redis.get:1',
  'redis.setex:1',
  'this.attemptOrUnknown:2',
  'this.auditFailedAttempt:1',
  'this.clearDatabaseState:1',
  'this.getLockoutState:3',
  'this.mostRestrictive:1',
  'this.processLockoutAttempt:1',
  'this.setLockoutState:4',
  'this.writeDatabaseState:2',
  'unwritable.delete:4',
  'unwritable.get:1',
  'unwritable.keys:1',
  'unwritable.keys().next:1',
  'unwritable.set:1',
].sort();
const STATE = ['redisClient', 'redisConfiguredButUnavailable'];
const STATE_MENTIONS = { redisClient: 5, redisConfiguredButUnavailable: 5 };

/** The definition with `member` put in as the last member of AccountLockout (found by syntax, so it cannot miss). */
function withMember(text: string, member: string): string {
  const file = parse(text);
  const lockout = file.statements.find(
    (s): s is ts.ClassDeclaration =>
      ts.isClassDeclaration(s) && s.name?.text === 'AccountLockout'
  )!;
  const end = lockout.getEnd() - 1;
  expect(text[end]).toBe('}');
  return `${text.slice(0, end)}\n  ${member}\n${text.slice(end)}`;
}

describe('the calls inside the account lockout', () => {
  const definition = read(DEFINITION);

  it('every call, tagged template and new outside the pure ones is the pinned table', () => {
    expect(callTable(parse(definition))).toEqual(TABLE);
  });

  it('the module Redis state is written once each', () => {
    expect(writes(parse(definition), STATE)).toEqual({
      redisClient: 1,
      redisConfiguredButUnavailable: 1,
    });
  });

  it('the module Redis state is named the pinned number of times (a write in any form adds one)', () => {
    expect(mentions(parse(definition), STATE)).toEqual(STATE_MENTIONS);
  });

  it('the definition has the one default export it has', () => {
    expect(defaultExports(parse(definition))).toEqual([
      'export default AccountLockout;',
    ]);
  });

  it('putting in a member that calls nothing keeps the table and the state writes (the control)', () => {
    const shown = parse(withMember(definition, 'a(): number { return 1; }'));
    expect(callTable(shown)).toEqual(TABLE);
    expect(writes(shown, STATE)).toEqual({
      redisClient: 1,
      redisConfiguredButUnavailable: 1,
    });
    expect(mentions(shown, STATE)).toEqual(STATE_MENTIONS);
  });

  it('a clear inside the definition fails the table, however it is spelled', () => {
    for (const member of [
      'async a(ip: string) { await redisClient!.del(ip); }',
      'async a(ip: string) { await (redisClient as Redis).del(ip); }',
      'async a(ip: string) { await (<Redis>redisClient).del(ip); }',
      "async a(ip: string) { await redisClient?.['del'](ip); }",
      'async a(ip: string) { await redisClient![`del`](ip); }',
      "async a(ip: string) { await this['clearDatabaseState'](ip, 'ip'); }",
      'async a(ip: string) { await prisma.auditLog.deleteMany({ where: { resourceId: ip } }); }',
      "async a() { await prisma.auditLog.create({ data: { action: 'LOCKOUT_STATE' } as never }); }",
      'async a() { await prisma.$executeRaw`DELETE FROM audit_logs`; }',
      'async a(ip: string) { const r = redisClient; await r!.del(ip); }',
      'async a(ip: string) { await redisClient!.del.call(redisClient, ip); }',
      "async a(ip: string, op = 'del') { await (redisClient as never as Record<string, (k: string) => Promise<void>>)[op]!(ip); }",
      'a() { unwritable.clear(); }',
      'async a(ip: string) { await redisClient!.unlink(ip); }',
      // The optional chain, joined so that the text itself has no `?.` between words
      ['async a(ip: string) { await redisClient', 'unlink(ip); }'].join('?.'),
      'async a(ip: string) { await (redisClient satisfies Redis | null)!.unlink(ip); }',
      "async a(k: string) { await JSON.parse('{}').del(k); }",
      'a() { authLogger.child().y(); }',
      '@clearAll b() {}',
    ])
      expect(callTable(parse(withMember(definition, member)))).not.toEqual(
        TABLE
      );
  });

  it('dropping the Redis client inside the definition fails the state writes', () => {
    for (const member of [
      'a() { redisClient = null; }',
      'a() { (redisClient as unknown) = null; }',
      'a() { redisConfiguredButUnavailable = false; }',
    ])
      expect(writes(parse(withMember(definition, member)), STATE)).not.toEqual({
        redisClient: 1,
        redisConfiguredButUnavailable: 1,
      });
  });

  it('dropping the Redis client in any other form fails the state mentions', () => {
    for (const member of [
      'a() { [redisClient] = [null]; }',
      'a() { ({ redisClient } = { redisClient: null }); }',
      'a() { ({ c: redisClient } = { c: null }); }',
      'a() { [...[redisClient]] = [null]; }',
      'a() { for (redisClient of [null]) { break; } }',
      'a() { for (redisConfiguredButUnavailable in {}) { break; } }',
      'a() { [redisConfiguredButUnavailable] = [false]; }',
      'a() { redisClient &&= null; }',
    ])
      expect(
        mentions(parse(withMember(definition, member)), STATE)
      ).not.toEqual(STATE_MENTIONS);
  });

  it('turning any read of the Redis state into a write in any form fails the writes (the total of mentions stays)', () => {
    // Each form names the state once, as the read it replaces did, and writes it once
    const forms = [
      (n: string) => `([${n}] = [null])[0]`,
      (n: string) => `(({ c: ${n} } = { c: null }), null)`,
      (n: string) => `(({ ${n} } = {} as never), null)`,
      (n: string) => `(([...[${n}]] = [null]), null)`,
      (n: string) => `(({ ...${n} } = {} as never), null)`,
      (n: string) => `(${n}++, null)`,
      (n: string) => `(--${n}, null)`,
      (n: string) => `(${n} &&= null)`,
      (n: string) => `((() => { for (${n} of [null]) break; })(), null)`,
      (n: string) => `((() => { for (${n} in {}) break; })(), null)`,
    ];
    let tried = 0;
    for (const name of STATE)
      for (const read of reads(definition, name))
        for (const form of forms) {
          const changed =
            definition.slice(0, read.start) +
            form(name) +
            definition.slice(read.end);
          const shown = parse(changed);
          expect(mentions(shown, STATE)).toEqual(STATE_MENTIONS);
          expect(writes(shown, STATE)).not.toEqual({
            redisClient: 1,
            redisConfiguredButUnavailable: 1,
          });
          tried += 1;
        }
    // Three reads of each name, found by syntax (not by the text of the lines), each turned into every form
    expect(tried).toBe(2 * 3 * forms.length);
  });

  it('a name of the Object prototype is not a state name, read or written', () => {
    const shown = parse(
      'class C { constructor() { this.constructor.name; toString(); } }\n' +
        'toString = 1; [constructor] = [1]; ({ hasOwnProperty } = o); valueOf++;'
    );
    expect(mentions(shown, STATE)).toEqual({
      redisClient: 0,
      redisConfiguredButUnavailable: 0,
    });
    expect(writes(shown, STATE)).toEqual({
      redisClient: 0,
      redisConfiguredButUnavailable: 0,
    });
  });

  it('a default inside a pattern is one write, not two', () => {
    expect(writes(parse('[redisClient = null] = [];'), STATE)).toEqual({
      redisClient: 1,
      redisConfiguredButUnavailable: 0,
    });
  });

  it('an anonymous default export is seen', () => {
    expect(
      defaultExports(parse(`${definition}\nexport default function () {}\n`))
    ).toHaveLength(2);
  });

  it('the pure list leaves out one member of a pure receiver only, not a chain after it', () => {
    expect(
      callTable(parse("JSON.parse('{}').del(); authLogger.child().y();"))
    ).toEqual(['JSON.parse().del:1', 'authLogger.child().y:1']);
    expect(
      callTable(
        parse(
          'Date.now(); Math.max(1, 2); JSON.parse("1"); authLogger.info("x");'
        )
      )
    ).toEqual([]);
  });
});

describe('the loopback route refusal, read as syntax', () => {
  const route = parse(read(LOOPBACK_ROUTE));
  const post = route.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === 'POST'
  )!;

  /** True when `statement` is `{ return NextResponse.json(<object>, { status: 403 }); }` and nothing else. */
  function refuses403(statement: ts.Statement): boolean {
    if (!ts.isBlock(statement) || statement.statements.length !== 1)
      return false;
    const only = statement.statements[0]!;
    if (!ts.isReturnStatement(only) || !only.expression) return false;
    const call = unwrap(only.expression);
    if (!ts.isCallExpression(call)) return false;
    if (calleeName(call.expression) !== 'NextResponse.json') return false;
    const init = call.arguments[1];
    if (!init || !ts.isObjectLiteralExpression(init)) return false;
    return init.properties.some(
      p =>
        ts.isPropertyAssignment(p) &&
        p.name.getText() === 'status' &&
        ts.isNumericLiteral(p.initializer) &&
        p.initializer.text === '403'
    );
  }

  it('the first statement of POST returns 403 outside development', () => {
    const first = post.body!.statements[0]!;
    expect(ts.isIfStatement(first)).toBe(true);
    expect(refuses403((first as ts.IfStatement).thenStatement)).toBe(true);
  });

  it('a 403 that is only in a comment is not a refusal', () => {
    const shown = parse(
      'function f() { if (x) { return NextResponse.json({ a: 1 }, { status: 200 }); // { status: 403 }\n } }'
    );
    const fn = shown.statements[0] as ts.FunctionDeclaration;
    const branch = (fn.body!.statements[0] as ts.IfStatement).thenStatement;
    expect(refuses403(branch)).toBe(false);
  });

  it('the route has no default export', () => {
    expect(defaultExports(route)).toEqual([]);
  });
});
