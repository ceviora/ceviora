// @vitest-environment node
/**
 * The global role tool has no screen and no API (TPA-8): only the operator's command and tests import it. A route,
 * the server or the worker that imported it would hand the first SUPER_ADMIN to the network.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory())
      return name === 'node_modules' || name === 'generated' ? [] : files(path);
    return /\.(ts|tsx|mjs|js)$/.test(name) ? [path] : [];
  });
}

describe('role-admin importers', () => {
  it('nothing the server runs imports app/lib/auth/role-admin', () => {
    const root = process.cwd();
    const served = [
      ...files(join(root, 'app')),
      ...files(join(root, 'lib')),
      join(root, 'server.ts'),
      join(root, 'worker.ts'),
      join(root, 'proxy.ts'),
    ].filter(p => !p.endsWith('app/lib/auth/role-admin.ts'));
    const importers = served.filter(p =>
      /from ['"][^'"]*auth\/role-admin['"]|import\(['"][^'"]*auth\/role-admin['"]\)/.test(
        readFileSync(p, 'utf8')
      )
    );
    expect(importers).toEqual([]);
  });
});
