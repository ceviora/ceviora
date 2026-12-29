import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('the bcrypt thread script and the build', () => {
  it('scripts/build-server.mjs builds password-hash-thread from the file the source points to', () => {
    const build = readFileSync('scripts/build-server.mjs', 'utf8');
    expect(build).toContain(
      "'password-hash-thread': 'app/lib/auth/password-hash-thread.mjs'"
    );
  });

  it('the thread script imports only node:worker_threads and bcryptjs, and logs nothing', () => {
    const script = readFileSync(
      'app/lib/auth/password-hash-thread.mjs',
      'utf8'
    );
    const imports = [...script.matchAll(/^import .* from '([^']+)'/gm)].map(
      m => m[1]
    );
    expect(imports.sort()).toEqual(['bcryptjs', 'node:worker_threads']);
    expect(script).not.toMatch(/console\.|logger/);
  });
});
