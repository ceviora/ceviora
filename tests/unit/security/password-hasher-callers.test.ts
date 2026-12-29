import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applicationSources } from '../_shared/source-files';

/**
 * Registering the password hasher says "server.ts made and checked the bcrypt threads". Only server.ts may register
 * one; any other caller would replace the checked pool with something that was never checked (ADR-0027 section 3).
 */
describe('who can register the password hasher', () => {
  const sources = applicationSources();

  it('only server.ts calls registerPasswordHasher(', () => {
    expect(sources.length).toBeGreaterThan(100);
    const callers = sources
      .filter(([, text]) =>
        text
          .replace('function registerPasswordHasher(', '')
          .includes('registerPasswordHasher(')
      )
      .map(([rel]) => rel);
    expect(callers).toEqual(['server.ts']);
  });

  it('only app/lib/auth/password-hasher.ts names the key of the registration', () => {
    const users = sources
      .filter(([, text]) => text.includes('ceviora.passwordHasher'))
      .map(([rel]) => rel);
    expect(users).toEqual(['app/lib/auth/password-hasher.ts']);
  });

  it('the seam imports neither node:worker_threads nor password.ts', () => {
    const text = readFileSync('app/lib/auth/password-hasher.ts', 'utf8');
    expect(text).not.toMatch(/from\s+['"]node:worker_threads['"]/);
    expect(text).not.toMatch(/from\s+['"]\.\/password['"]/);
  });
});
