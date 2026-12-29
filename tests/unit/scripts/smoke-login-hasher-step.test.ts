import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The gate must prove that a production-built login route reaches the bcrypt threads that server.ts registered
 * (ADR-0027 section 3): one same-origin login for an email with no account must answer 401 (not 503).
 */
describe.each(['scripts/smoke-server.sh', 'scripts/smoke-image.sh'])(
  '%s',
  script => {
    const text = readFileSync(resolve(__dirname, '../../..', script), 'utf8');

    it('posts one login for an unknown email with the origin and same-origin headers, and requires 401', () => {
      expect(text).toContain('/api/auth/login');
      expect(text).toContain('Sec-Fetch-Site');
      expect(text).toContain('Origin');
      expect(text).toMatch(/!= "401"/);
    });

    it('fails when the log says the password hasher is unavailable', () => {
      expect(text).toContain('the password hasher is unavailable');
    });
  }
);
