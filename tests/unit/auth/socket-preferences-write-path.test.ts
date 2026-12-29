/**
 * The socket handler of `notifications:update-preferences` writes every save through savePreference (the merge with
 * the stored secrets, under the row lock) and answers only with the redacted stored rows. The handler lives inline in
 * server.ts, so its wiring is read from the source; the behaviour of each piece is tested in its own file.
 * The checks are allow-lists (what may be written, what may be emitted), and each is run against mutated copies of the
 * handler below, so a check that stops catching its regression fails here too.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const server = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');
const start = server.indexOf("socket.on('notifications:update-preferences'");
const end = server.indexOf("socket.on('disconnect'", start);
const handler = server.slice(start, end);

// comments must not satisfy the checks below
const codeOf = (src: string) =>
  src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

/** Every save goes through savePreference: the loop body is that one call, with no condition, ternary or skip */
function loopBodyIsOnlySavePreference(src: string): boolean {
  const code = codeOf(src);
  return (
    (code.match(/\bfor\b/g) ?? []).length === 1 &&
    /for \(const pref of parsed\.data\) \{\s*saved\.push\(await savePreference\(prisma, socket\.data\.userId, pref\)\);\s*\}/.test(
      code
    )
  );
}

/** Nothing else writes: one savePreference call, no upsert, no builder, no merge test, no `prisma.` access, no raw SQL */
function writesNothingElse(src: string): boolean {
  const code = codeOf(src);
  return (
    (code.match(/savePreference\(/g) ?? []).length === 1 &&
    !/notificationSetting\.(upsert|update|create|updateMany|createMany|delete)\(/.test(
      code
    ) &&
    !/\bprisma\./.test(code) &&
    !/buildPreferenceUpsert|needsSecretMerge/.test(code) &&
    !/\$executeRaw|\$queryRaw/.test(code)
  );
}

/** Every emit carries either a fixed error object or the redacted stored rows, and the rows have no other way out */
function emitsOnlyRedactedRows(src: string): boolean {
  const code = codeOf(src);
  const emits = [...code.matchAll(/\.emit\(\s*'[^']*'\s*,\s*/g)];
  if (emits.length === 0) return false;
  for (const m of emits) {
    const rest = code.slice((m.index ?? 0) + m[0].length);
    const redacted = /^saved\.map\(redactPreference\)\s*\)/.test(rest);
    const errorObject =
      /^\{\s*(?:(?:message|code)\s*:\s*'[^']*'\s*,?\s*)+\}\s*\)/.test(rest);
    if (!redacted && !errorObject) return false;
  }
  return (
    // declared, pushed, mapped: an alias, a spread or an element would add a use
    (code.match(/\bsaved\b/g) ?? []).length === 3 &&
    // validated once, iterated once; the loop variable is used by the loop's one call only
    (code.match(/\bparsed\.data\b/g) ?? []).length === 1 &&
    (code.match(/\bpref\b/g) ?? []).length === 2 &&
    !/\bredactPreference\s*=|function\s+redactPreference\b/.test(code)
  );
}

describe('notifications:update-preferences write path', () => {
  it('the handler is found in server.ts', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  it('every save goes through savePreference: the loop body is that one call', () => {
    expect(loopBodyIsOnlySavePreference(handler)).toBe(true);
  });

  it('there is no other write in the handler: no upsert, no builder, no merge test, no raw SQL', () => {
    expect(writesNothingElse(handler)).toBe(true);
  });

  it('the answer is the stored rows, redacted, and nothing else is emitted with them', () => {
    expect(emitsOnlyRedactedRows(handler)).toBe(true);
  });

  it('redactPreference is the shared one from preference-redact', () => {
    expect(server).toMatch(
      /import\s*\{[^}]*\bredactPreference\b[^}]*\}\s*from\s*'\.\/app\/lib\/notifications\/preference-redact'/
    );
  });
});

describe('the checks catch their regressions', () => {
  const merge =
    'saved.push(await savePreference(prisma, socket.data.userId, pref));';
  const loopHead = 'for (const pref of parsed.data) {';
  const answer = 'saved.map(redactPreference)\n        );';

  it('the handler holds the text the mutations below replace', () => {
    expect(handler).toContain(merge);
    expect(handler).toContain(loopHead);
    expect(handler).toContain(answer);
  });

  const caught = (src: string) =>
    !loopBodyIsOnlySavePreference(src) || !writesNothingElse(src);

  it.each([
    [
      'the old ternary brought back',
      'saved.push(needsSecretMerge(pref) ? await savePreference(prisma, socket.data.userId, pref) : await prisma.notificationSetting.upsert(buildPreferenceUpsert(socket.data.userId, pref)));',
    ],
    [
      'a skip inserted before the write',
      `if (!needsSecretMerge(pref)) continue;\n          ${merge}`,
    ],
    ['the write left in a comment', `// ${merge}`],
    [
      'a user id taken from the payload',
      merge.replace('socket.data.userId', 'pref.userId'),
    ],
    [
      'a second write next to it',
      `${merge}\n          await prisma.notificationSetting.upsert({ where: { id: 'x' }, update: {}, create: {} });`,
    ],
  ])('%s is caught', (_name, replacement) => {
    const mutated = handler.replace(merge, replacement);
    expect(mutated).not.toBe(handler);
    expect(caught(mutated)).toBe(true);
  });

  it('a filtered list is caught', () => {
    const mutated = handler.replace(
      loopHead,
      'for (const pref of parsed.data.filter(p => p.isEnabled)) {'
    );
    expect(mutated).not.toBe(handler);
    expect(loopBodyIsOnlySavePreference(mutated)).toBe(false);
  });

  it('the unmutated handler passes both checks', () => {
    expect(caught(handler)).toBe(false);
  });

  it.each([
    ['the rows as they are', 'saved\n        );'],
    ['the request as it came', 'parsed.data\n        );'],
    [
      'an alias of the rows',
      "saved.map(redactPreference)\n        );\n        const rows = saved;\n        socket.emit('x', rows);",
    ],
    [
      'the rows wrapped',
      "saved.map(redactPreference)\n        );\n        socket.emit('x', { rows: saved });",
    ],
    [
      'the rows spread',
      "saved.map(redactPreference)\n        );\n        socket.emit('x', [...saved]);",
    ],
    [
      'one row',
      "saved.map(redactPreference)\n        );\n        socket.emit('x', saved[0]);",
    ],
    [
      'each request item',
      "saved.map(redactPreference)\n        );\n        for (const p of parsed.data) socket.emit('x', p);",
    ],
    [
      'a shadowed redactPreference',
      'saved.map(redactPreference)\n        );\n        const redactPreference = (r: unknown) => r;',
    ],
  ])('%s is caught', (_name, replacement) => {
    expect(emitsOnlyRedactedRows(handler.replace(answer, replacement))).toBe(
      false
    );
  });

  it('an emit of a request item inside the loop is caught', () => {
    const mutated = handler.replace(
      'for (const pref of parsed.data) {',
      "for (const pref of parsed.data) {\n          socket.emit('x', pref);"
    );
    expect(mutated).not.toBe(handler);
    expect(emitsOnlyRedactedRows(mutated)).toBe(false);
  });

  it('a second write is caught', () => {
    const mutated = handler.replace(
      answer,
      `${answer}\n        await prisma.notificationSetting.update({ where: { id: 'x' }, data: {} });`
    );
    expect(writesNothingElse(mutated)).toBe(false);
  });
});
