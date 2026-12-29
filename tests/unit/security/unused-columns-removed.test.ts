// @vitest-environment node
/**
 * Four columns that no code read or wrote, and the index on one of them, are gone from the Prisma schema. This file checks the schema itself, so a later edit cannot bring
 * one back with no code using it. Comments do not count: a name in prose is not a schema element.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const schema = readFileSync(
  resolve(__dirname, '../../../prisma/schema.prisma'),
  'utf8'
).replace(/\/\/.*$/gm, '');

/** The body of `model <name> { ... }`; the test fails when the model itself is missing. */
function modelBody(name: string): string {
  const match = new RegExp(
    `^\\s*model\\s+${name}\\s*\\{([\\s\\S]*?)^\\s*\\}`,
    'm'
  ).exec(schema);
  expect(match, `model ${name} is in the schema`).not.toBeNull();
  return match![1]!;
}

/** The names of the fields of a model body (the first word of each line that is not a block attribute). */
function fieldNames(body: string): string[] {
  return body
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('@@'))
    .map(line => line.split(/\s+/)[0]!);
}

describe('PR-J1: columns with no reader and no writer are dropped', () => {
  it.each([
    ['SecurityNews', 'cvssScore'],
    ['SecurityNews', 'modifiedAt'],
    ['SecurityNews', 'vector'],
    ['User', 'lastActive'],
  ])('%s has no field %s', (model, field) => {
    const names = fieldNames(modelBody(model));
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain(field);
  });

  it('SecurityNews has no index on cvssScore', () => {
    const indexes = modelBody('SecurityNews')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('@@index'));
    expect(indexes.length).toBeGreaterThan(0);
    expect(indexes.some(line => /\bcvssScore\b/.test(line))).toBe(false);
  });

  it('no field maps back onto a dropped column under another name', () => {
    const mapped = (model: string) =>
      [
        ...modelBody(model).matchAll(
          /@map\(\s*(?:name\s*:\s*)?"([^"]+)"\s*\)/g
        ),
      ].map(m => m[1]);
    for (const column of ['cvssScore', 'modifiedAt', 'vector']) {
      expect(mapped('SecurityNews')).not.toContain(column);
    }
    expect(mapped('User')).not.toContain('lastActive');
  });

  it('the fields that stay are still there, so the check reads the right models', () => {
    // Columns with no removal planned: the later column drops must not have to edit this test
    expect(fieldNames(modelBody('SecurityNews'))).toEqual(
      expect.arrayContaining(['title', 'publishedAt', 'sourceId'])
    );
    expect(fieldNames(modelBody('User'))).toEqual(
      expect.arrayContaining(['email', 'passwordHash', 'role'])
    );
  });
});
