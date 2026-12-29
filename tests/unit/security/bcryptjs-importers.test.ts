import { describe, expect, it } from 'vitest';
import { applicationSources } from '../_shared/source-files';

/**
 * bcrypt runs behind one seam (app/lib/auth/password-hasher.ts) and in the one thread script. Any other import of
 * bcryptjs in app/ would run a comparison on the event loop again, outside the pool and its limits (ADR-0027 section 3).
 */
describe('who imports bcryptjs', () => {
  it('inside app/, only the seam and the thread script', () => {
    const sources = applicationSources();
    expect(sources.length).toBeGreaterThan(100);
    const importers = sources
      .filter(([rel]) => rel.startsWith('app/'))
      .filter(([, text]) =>
        /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]bcryptjs['"]/.test(text)
      )
      .map(([rel]) => rel)
      .sort();
    expect(importers).toEqual([
      'app/lib/auth/password-hash-thread.mjs',
      'app/lib/auth/password-hasher.ts',
    ]);
  });
});
