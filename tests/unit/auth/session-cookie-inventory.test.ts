// @vitest-environment node
/**
 * Same idea as route-auth-inventory: the session cookie names (`access_token`, `refresh_token`, with or without the
 * `__Host-` prefix) are written, read and cleared only through app/api/_lib/auth/session-cookie.ts. A direct
 * `cookies.get('access_token')` elsewhere would bypass the production rule (read only the `__Host-` name) and the
 * both-names clearing.
 *
 * Rules:
 *  - a quoted literal that is exactly one of the names is forbidden outside session-cookie.ts, except as the `kind`
 *    argument of readSessionCookie / readSessionCookieFromHeader (those calls are removed before the scan);
 *  - unquoted occurrences are not cookie accesses and are ignored: the object keys of the GitHub OAuth token response
 *    (`access_token: z.string()`, `{ access_token: token }`), the URL `.../login/oauth/access_token`, the installation
 *    `.../access_tokens` path, and comments.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const HELPER = 'app/api/_lib/auth/session-cookie.ts';
const SCAN = ['app', 'lib', 'contexts', 'hooks'];
const SCAN_FILES = ['proxy.ts', 'server.ts', 'worker.ts'];
const SKIP_DIRS = new Set(['node_modules', 'generated', '.next']);

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(full);
  }
}

const HELPER_CALL =
  /readSessionCookie(?:FromHeader)?\((?:[^()]|\([^()]*\))*\)/g;
const COMMENTS = /\/\*[\s\S]*?\*\/|(?:^|\s)\/\/.*$/gm;
const QUOTED_NAME = /(['"`])(?:__Host-)?(?:access|refresh)_token\1/;

/** The only places that read the refresh cookie (ADR-0027): everything else authenticates with the access token. */
const REFRESH_READERS = new Set([
  'app/api/auth/refresh/route.ts',
  'app/api/auth/logout/route.ts',
  'proxy.ts',
  'app/login/page.tsx',
  // the sid of the browser's session, for `isCurrent` in the session list (current-session.ts)
  'app/api/_lib/auth/current-session.ts',
]);
const REFRESH_READ =
  /readSessionCookie(?:FromHeader)?\((?:[^()]|\([^()]*\))*['"]refresh_token['"]/;

describe('session cookie names live in session-cookie.ts only', () => {
  it('has no direct use of a session cookie name elsewhere', () => {
    const files: string[] = [];
    for (const d of SCAN) walk(path.join(ROOT, d), files);
    for (const f of SCAN_FILES) files.push(path.join(ROOT, f));
    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(ROOT, file);
      if (rel === HELPER) continue;
      const code = readFileSync(file, 'utf8')
        .replace(COMMENTS, '')
        .replace(HELPER_CALL, '');
      // (line numbers shift after the removals, so the offending text is reported instead)
      for (const line of code.split('\n'))
        if (QUOTED_NAME.test(line)) offenders.push(`${rel}: ${line.trim()}`);
    }
    expect(offenders).toEqual([]);
  });

  it('the scan catches a direct access (self-check)', () => {
    const bad = `store.set('__Host-access_token', v);\nreq.cookies.get("refresh_token")`;
    expect(
      bad
        .replace(HELPER_CALL, '')
        .split('\n')
        .filter(l => QUOTED_NAME.test(l))
    ).toHaveLength(2);
    const ok = `readSessionCookie(await cookies(), 'access_token')`;
    expect(ok.replace(HELPER_CALL, '')).toBe('');
  });
});

describe('the refresh cookie is read in five places only', () => {
  it('no other file reads it', () => {
    const files: string[] = [];
    for (const d of SCAN) walk(path.join(ROOT, d), files);
    for (const f of SCAN_FILES) files.push(path.join(ROOT, f));
    const readers = files
      .map(file => path.relative(ROOT, file))
      .filter(rel => rel !== HELPER)
      .filter(rel =>
        REFRESH_READ.test(
          readFileSync(path.join(ROOT, rel), 'utf8').replace(COMMENTS, '')
        )
      )
      .sort();
    expect(readers).toEqual([...REFRESH_READERS].sort());
  });

  it('the scan catches a read (self-check)', () => {
    expect(
      REFRESH_READ.test(`readSessionCookie(await cookies(), 'refresh_token')`)
    ).toBe(true);
    expect(REFRESH_READ.test(`readSessionCookie(jar, 'access_token')`)).toBe(
      false
    );
  });
});
