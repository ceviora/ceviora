import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The seeded accounts are created in prisma/seed*.ts with hash('<password>'). None of those passwords, and none of the
// seeded addresses as a prefilled placeholder, may appear in anything a browser can receive: a login page that shows
// the admin password lets anyone who can reach it sign in.
const SEED_FILES = readdirSync('prisma')
  .filter(f => /^seed.*\.ts$/.test(f))
  .map(f => join('prisma', f));

function seedText(): string {
  return SEED_FILES.map(f => readFileSync(f, 'utf8')).join('\n');
}

/** Every hash(...) call must yield a literal; a call we cannot read fails the test instead of being skipped. */
function seededPasswords(): { calls: number; passwords: string[] } {
  const text = seedText();
  const calls = [...text.matchAll(/\bhash\(/g)].length;
  const passwords = [...text.matchAll(/\bhash\(\s*(['"`])([^'"`]{6,})\1/g)].map(
    m => m[2]!
  );
  return { calls, passwords: [...new Set(passwords)] };
}

function seededEmails(): string[] {
  return [
    ...new Set(
      [...seedText().matchAll(/email:\s*['"`]([^'"`]+@[^'"`]+)['"`]/g)].map(
        m => m[1]!
      )
    ),
  ];
}

// Everything that can end up in a browser: client code, static files, and API documents served as JSON
const ROOTS = ['app', 'hooks', 'contexts', 'lib', 'types', 'public'];
const SHIPPED = /\.(tsx?|jsx?|mjs|json|html)$/;

function files(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (
      entry === 'node_modules' ||
      entry === '__tests__' ||
      entry === 'generated' ||
      entry.startsWith('.')
    )
      continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files(path, out);
    else if (SHIPPED.test(entry) && !/\.test\./.test(entry)) out.push(path);
  }
  return out;
}

function shippedFiles(): string[] {
  return ROOTS.flatMap(root => files(root)).filter(
    // Route handlers run on the server; the JSON documents next to them (OpenAPI) are served as they are
    file => !file.startsWith(join('app', 'api') + '/') || file.endsWith('.json')
  );
}

describe('seeded credentials stay out of the UI', () => {
  it('reads a password from every hash() call in the seed files', () => {
    const { calls, passwords } = seededPasswords();

    expect(calls).toBeGreaterThan(0);
    // The seed reads its passwords from SEED_*_PASSWORD or generates them; no literal password may come back
    expect(passwords).toEqual([]);
  });

  it('nothing shipped to browsers contains a seeded password', () => {
    const { passwords } = seededPasswords();
    const offending = shippedFiles().filter(file => {
      const text = readFileSync(file, 'utf8');
      return passwords.some(password => text.includes(password));
    });

    // Only file names are reported, never the values
    expect(offending).toEqual([]);
  });

  it('no form prefills a seeded account address', () => {
    const emails = seededEmails();
    expect(emails.length).toBeGreaterThan(0);
    const offending = shippedFiles().filter(file => {
      const text = readFileSync(file, 'utf8');
      return [
        ...text.matchAll(
          /(?:placeholder|defaultValue)=\{?\s*['"`]([^'"`]*)['"`]/g
        ),
      ].some(m => emails.includes(m[1]!));
    });

    expect(offending).toEqual([]);
  });
});
