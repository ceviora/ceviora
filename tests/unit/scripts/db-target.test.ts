// @vitest-environment node
/** The database line that the scripts print (scripts/lib/db-target.ts): what it shows, and what it never shows. */
import { describe, expect, it } from 'vitest';
import { describeTarget } from '@/scripts/lib/db-target';

describe('describeTarget', () => {
  it.each([
    'postgresql://u:Ab@Cd/Ef?Gh@h:5432/db',
    'postgresql://u:Ab@Cd/Ef#Gh@h:5432/db',
    'postgresql://u:12/ss@h:5432/db',
    'postgresql://user@db.example:5432/x?host=/cloudsql/x',
    'postgresql://user@db.example:5432/x?port=6432',
    'postgresql://user@db.example:5432/x#frag',
    'no scheme at all',
    ' postgresql://user:pw@h:5432/db',
    'postgresql:///db',
    'postgresql://user:pw@h:5432/',
    'postgresql:/db',
    'postgresql://user@h:5432/db#',
    'postgresql://u:pw@h/db/..',
    'postgresql://@h/db',
    'postgresql://u:1234/ss@h/db',
  ])('is unknown (null) for %s', url => {
    expect(describeTarget(url)).toBeNull();
  });

  it.each([
    ['postgresql://user@db.example:5432/x', 'db.example:5432/x'],
    [
      'postgresql://user@db.example:5432/x?sslmode=require',
      'db.example:5432/x',
    ],
    ['postgresql://db.example/x', 'db.example/x'],
    ['postgresql://user:pw@db.example:5432/x', 'db.example:5432/x'],
    ['postgresql://u:p@ss@h/db', 'h/db'],
    ['POSTGRESQL://u:pw@h/db', 'h/db'],
    ['PostgreSQL://user@h:5432/db?sslmode=require', 'h:5432/db'],
    ['postgresql://u:pw@[::1]:5432/db', '[::1]:5432/db'],
  ])('shows the host and the database of %s', (url, expected) => {
    expect(describeTarget(url)).toBe(expected);
  });
});

describe('describeTarget never shows a password', () => {
  // a password made of capitals and the characters that split a URL; the user, host and database are lowercase, so any
  // capital or any of @ ? # space in a result can only come from the password
  const PASSWORDS = [
    'AB@CD/EF?GH',
    'AB@CD/EF?GH#IJ:KL[M]N% O',
    'AB@CD',
    'EF/GH',
    'IJ?KL',
    'MN#OP',
    'QR:ST',
    'U[V]W',
    'X% Y',
  ];
  const schemes = ['postgresql', 'postgres'];
  const hosts = ['db.example', '10.1.2.3', '[::1]'];
  const ports = ['', ':5432'];
  const users = ['', 'user'];
  const queries = ['', '?sslmode=require'];

  it('every combination: a result is never carrying a capital, @, ?, # or a space', () => {
    let shown = 0;
    let total = 0;
    for (const scheme of schemes)
      for (const host of hosts)
        for (const port of ports)
          for (const user of users)
            for (const query of queries)
              for (const pw of PASSWORDS) {
                const auth = user ? `${user}:${pw}@` : '';
                const url = `${scheme}://${auth}${host}${port}/db${query}`;
                const result = describeTarget(url);
                total++;
                if (result === null) continue;
                shown++;
                expect(result, url).not.toMatch(/[A-Z@?# ]/);
              }
    // the check is not vacuous: many combinations do show a target (those with a password that is plain enough), and
    // the ones that do not are fine too
    expect(total).toBeGreaterThan(100);
    expect(shown).toBeGreaterThan(0);
  });
});

describe('describeTarget without a value', () => {
  it('is null for undefined and for an empty string', () => {
    expect(describeTarget(undefined)).toBeNull();
    expect(describeTarget('')).toBeNull();
  });
});
