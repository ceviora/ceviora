/**
 * Who may clear the account lockout (#426 TDA-25). Clearing an address' count after a login success would let an
 * attacker reset it with an account of their own, so the callers are pinned: the password change on its own key
 * (`pwchange:<user id>`, after the current password was verified) and the development-only loopback route. A new caller
 * fails this test and needs a security review before it joins the list.
 *
 * What is pinned:
 * - The name `clearLockout` in the tracked source files (.ts .tsx .mts .cts .js .jsx .mjs .cjs) outside tests/, e2e/,
 *   k6/ and .claude/: only the declaration and the two routes' calls.
 * - The definition, read as TypeScript: the exports, the members of AccountLockout that are not private (methods,
 *   properties, accessors, static ones), the calls that write the state, and the Redis operations by name and count. A
 *   new way to clear inside it (a method, a property, a module function, another Redis operation, another state write)
 *   fails.
 * - The loopback route, read as TypeScript: it exports POST only, POST begins with the development check, and the
 *   clears are inside POST after it.
 * - The key prefix (`lockout:` or a `lockout*` glob) and the state rows (`LOCKOUT_STATE`) in every tracked text file
 *   (scripts and workflows too; Markdown only where it reads as a key): only in the files that own them.
 *
 * What it cannot see: a name or a key built at run time from pieces (`obj['clear' + 'Lockout']`, `'lock' + 'out:'`), a
 * Redis operation called through another name than `redis` / `redisClient`, or a clear that reuses the pinned calls'
 * own places (an empty state passed to one of the counted writes). This is a net for honest mistakes, not a boundary against deliberate
 * evasion; a review is. It reads the git index (as the gate and the exported tree do) and needs no other test file.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEXT =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|sh|bash|zsh|ya?ml|json|md|sql|txt|toml|ini|conf|env|example|prisma)$/;
const DEFINITION = 'app/lib/auth/accountLockout.ts';
const LOOPBACK_ROUTE = 'app/api/auth/clear-lockout/route.ts';
const PASSWORD_ROUTE = 'app/api/user/profile/route.ts';

/**
 * The tracked text files outside the test and private tooling directories, as [path, text]. Kept in this file (not the
 * shared lister of tests/unit/docs) because that directory is left out of the exported tree, where this test also runs.
 */
/** The scan's scope: everything tracked outside the test and private tooling directories (no other exclusion). */
function inScope(path: string): boolean {
  return path !== '' && !/^(tests|e2e|k6|\.claude)\//.test(path);
}

function trackedTexts(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const listed = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).split('\0');
  for (const path of listed) {
    if (!inScope(path)) continue;
    const bytes = readFileSync(join(ROOT, path));
    // Binary as git decides it (a NUL in the first 8000 bytes), unless the extension says text: a script with a stray NUL
    // still runs, so it is read
    if (!TEXT.test(path) && bytes.subarray(0, 8000).includes(0)) continue;
    out.push([path, bytes.toString('utf8')]);
  }
  return out;
}

/** Each mention of the name, as the text from the start of its line to the first `)` after it (whitespace collapsed). */
function uses(source: string): string[] {
  const found: string[] = [];
  const re = /\bclearLockout\b/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    const start = source.lastIndexOf('\n', m.index) + 1;
    const end = source.indexOf(')', m.index);
    found.push(
      source
        .slice(start, end === -1 ? undefined : end + 1)
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^await /, '')
    );
  }
  return found;
}

/** A key of the lockout: `lockout:` not followed by a blank, or a `lockout*` glob. In Markdown, only a key-like form. */
const KEY_PREFIX = /lockout(?::(?![ \t])|\*)/;
const KEY_PREFIX_MARKDOWN = /lockout:(?:[\w${]|\*(?!\*))/;
function namesKey(path: string, body: string): boolean {
  return (path.endsWith('.md') ? KEY_PREFIX_MARKDOWN : KEY_PREFIX).test(body);
}

const ALLOWED: Record<string, string[]> = {
  [DEFINITION]: ['async clearLockout(userId?: string, ipAddress?: string)'],
  [PASSWORD_ROUTE]: ['lockout.clearLockout(undefined, lockKey)'],
  [LOOPBACK_ROUTE]: [
    "lockout.clearLockout(undefined, '::1')",
    "lockout.clearLockout(undefined, '127.0.0.1')",
  ],
};
const KEY_OWNERS = [DEFINITION];
const STATE_ROW_OWNERS = [DEFINITION, 'app/lib/audit/retention.ts'];

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}
function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(m => m.kind === kind)
  );
}
function exportedNames(file: ts.SourceFile): string[] {
  const names: string[] = [];
  for (const node of file.statements) {
    if (ts.isExportDeclaration(node) || ts.isExportAssignment(node)) {
      names.push(node.getText(file));
      continue;
    }
    if (!hasModifier(node, ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isVariableStatement(node))
      for (const d of node.declarationList.declarations)
        names.push(d.name.getText(file));
    else if ('name' in node && node.name)
      names.push((node.name as ts.Identifier).text);
  }
  return names;
}
/** The calls in `node` whose callee is `a.b(...)`, counted as `a.b`, and the plain calls `f(...)`, counted as `f`. */
function callCounts(node: ts.Node, file: ts.SourceFile): Map<string, number> {
  const counts = new Map<string, number>();
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const key = ts.isPropertyAccessExpression(callee)
        ? `${callee.expression.getText(file).replace(/^this\./, 'this.')}.${callee.name.text}`
        : callee.getText(file);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return counts;
}

describe('clearLockout callers', () => {
  const texts = trackedTexts();
  const sources = texts.filter(([p]) => SOURCE.test(p));
  const text = (path: string) => texts.find(([p]) => p === path)![1];

  it('scans the whole tracked tree: the definition, application test files, .cjs and scripts included', () => {
    const paths = sources.map(([p]) => p);
    expect(paths).toContain(DEFINITION);
    expect(paths).toContain('server.ts');
    expect(paths.length).toBeGreaterThan(300);
    // The scope rule itself, not the tree's contents (the exported tree has fewer files): a new exclusion fails here
    for (const path of [
      'app/lib/__tests__/x.ts',
      'app/lib/x.spec.ts',
      'app/lib/x.test.tsx',
      'scripts/x.cjs',
      'scripts/x.sh',
      'instrumentation.ts',
      'cli/lib/x.mjs',
      'docs/x.md',
      '.github/workflows/x.yml',
    ])
      expect(inScope(path)).toBe(true);
    for (const path of ['tests/x.ts', 'e2e/x.ts', 'k6/x.js', '.claude/x.cjs'])
      expect(inScope(path)).toBe(false);
    for (const path of ['x.cjs', 'x.cts', 'x.jsx', 'x.mts'])
      expect(SOURCE.test(path)).toBe(true);
  });

  it('only the pinned files mention clearLockout, with exactly the pinned mentions', () => {
    const seen: Record<string, string[]> = {};
    for (const [path, body] of sources) {
      const found = uses(body);
      if (found.length) seen[path] = found;
    }
    expect(seen).toEqual(ALLOWED);
  });

  it('only the lockout spells its key, and only it and the retention name its state rows (every text file)', () => {
    const keys = texts.filter(([path, body]) => namesKey(path, body));
    const rows = texts.filter(([, body]) => body.includes('LOCKOUT_STATE'));
    expect(keys.map(([p]) => p)).toEqual(KEY_OWNERS);
    expect(rows.map(([p]) => p).sort()).toEqual([...STATE_ROW_OWNERS].sort());
  });

  it('the definition exports, members, state writes and Redis operations are the pinned ones', () => {
    const file = parse(DEFINITION, text(DEFINITION));
    expect(exportedNames(file)).toEqual([
      'LockoutStateUnavailableError',
      'AccountLockout',
      'getAccountLockout',
      'export default AccountLockout;',
    ]);
    const lockout = file.statements.find(
      (n): n is ts.ClassDeclaration =>
        ts.isClassDeclaration(n) && n.name?.text === 'AccountLockout'
    )!;
    const notPrivate = lockout.members
      .filter(m => !hasModifier(m, ts.SyntaxKind.PrivateKeyword))
      .map(m => (m.name ? m.name.getText(file) : ts.SyntaxKind[m.kind]));
    expect(notPrivate).toEqual([
      'recordFailedAttempt',
      'isLocked',
      'clearLockout',
      'getLockoutStats',
    ]);

    const calls = callCounts(file, file);
    expect(calls.get('this.setLockoutState')).toBe(4);
    expect(calls.get('this.writeDatabaseState')).toBe(2);
    expect(calls.get('this.clearDatabaseState')).toBe(1);
    const redisOps = [...calls]
      .filter(([k]) => /^(redis|redisClient)\./.test(k))
      .map(([k, n]) => `${k.split('.')[1]}:${n}`)
      .sort();
    expect(redisOps).toEqual(['del:1', 'get:1', 'setex:1']);
  });

  it('the loopback route exports POST only, POST begins with the development check, and the clears are inside it after', () => {
    const file = parse(LOOPBACK_ROUTE, text(LOOPBACK_ROUTE));
    expect(exportedNames(file)).toEqual(['POST']);
    const post = file.statements.find(
      (n): n is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(n) && n.name?.text === 'POST'
    )!;
    const [first, ...rest] = post.body!.statements;
    expect(ts.isIfStatement(first!)).toBe(true);
    const gate = first as ts.IfStatement;
    expect(gate.expression.getText(file)).toBe(
      "process.env.NODE_ENV !== 'development'"
    );
    expect(gate.elseStatement).toBeUndefined();
    expect(gate.thenStatement.getText(file)).toMatch(
      /^\{\s*return NextResponse\.json\([\s\S]*\{ status: 403 \}\s*\);\s*\}$/
    );
    const after = rest.map(s => s.getText(file)).join('\n');
    expect(uses(after)).toEqual(ALLOWED[LOOPBACK_ROUTE]);
    expect(text(LOOPBACK_ROUTE).match(/process\.env\.NODE_ENV/g)).toHaveLength(
      1
    );
  });

  it('the password change clears its own key, built from the verified user id, declared once', () => {
    const route = text(PASSWORD_ROUTE);
    expect(route.match(/const lockKey\b/g)).toHaveLength(1);
    expect(route).toContain('const lockKey = `pwchange:${user.id}`;');
  });

  it('the checks find what they are shown', () => {
    expect(namesKey('x.ts', "r.keys('*lockout:*')")).toBe(true);
    expect(namesKey('x.sh', 'redis-cli --scan --pattern "lockout*"')).toBe(
      true
    );
    expect(namesKey('x.sh', 'PREFIX=lockout:\n')).toBe(true);
    expect(namesKey('x.ts', 'the account lockout: the state')).toBe(false);
    expect(namesKey('x.md', '**Account lockout:** text')).toBe(false);
    expect(namesKey('x.md', 'run `redis-cli DEL lockout:ip:1.2.3.4`')).toBe(
      true
    );
    expect(uses('const { clearLockout } = lockout;')).toHaveLength(1);

    const variant = (member: string) => {
      const file = parse(
        'v.ts',
        `export class AccountLockout {\n  ${member}\n  async isLocked() {}\n}\n`
      );
      const cls = file.statements[0] as ts.ClassDeclaration;
      return cls.members
        .filter(m => !hasModifier(m, ts.SyntaxKind.PrivateKeyword))
        .map(m => (m.name ? m.name.getText(file) : ''));
    };
    for (const member of [
      'public async resetIp(ip: string) {}',
      'static async resetIp(ip: string) {}',
      'resetIp = async (ip: string) => {};',
      'async resetIp<T extends string>(ip: T) {}',
      'get resetIp() { return 1; }',
    ])
      expect(variant(member)).toContain('resetIp');
    const exported = parse(
      'e.ts',
      'export async function resetIp() {}\nexport { a as b };'
    );
    expect(exportedNames(exported)).toEqual(['resetIp', 'export { a as b };']);
  });
});
