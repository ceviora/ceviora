// @vitest-environment node
// An inventory of another form read as an empty list, and the card then said that no other secret could have been read.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { main } from '../../../cli/lib/replay-cli.mjs';
import {
  END,
  START,
  collection,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const secret = { name: 'OTHER', updated_at: '2025-03-20T00:00:00Z' };

async function card(inventory: unknown) {
  dir = mkdtempSync(join(tmpdir(), 'ceviora-inventory-'));
  const file = (name: string, value: unknown) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  let err = '';
  let out = '';
  const code = await main(
    [
      'card',
      '--collection',
      file(
        'collection.json',
        collection(
          [run(1)],
          wfFile(workflow(usesStep('tj-actions/changed-files@v45')))
        )
      ),
      '--incident',
      file('incident.json', {
        schema: 'ceviora-incident/1',
        id: 'test-incident',
        title: 'Test incident',
        kind: 'action',
        period: { start: START, end: END },
        match: {
          action: {
            repo: 'tj-actions/changed-files',
            mutableRefsAffected: true,
          },
        },
        variants: {
          readsRunnerMemory: true,
          wiper: false,
          selfPropagating: false,
        },
        steps: [{ text: 'Revoke it' }],
        sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
      }),
      '--inventory',
      file('inventory.json', inventory),
      '--stdout',
    ],
    {},
    {
      stdout: (s: string) => (out += s),
      stderr: (s: string) => (err += s),
    }
  );
  return { code, err, out };
}

it.each([
  ['the output of the API as it is', { total_count: 1, secrets: [secret] }],
  ['a list', [secret]],
  ['an empty object', {}],
  ['a known list beside an unknown key', { repository: [secret], org: [] }],
  ['a list that is not one', { repository: secret }],
  ['an entry without a name', { repository: [{ updated_at: 'x' }] }],
  ['environments that are a list', { environments: [secret] }],
  ['an environment that is not a list', { environments: { prod: 'x' } }],
  ['null', null],
])('refuses %s: exit 2, no card, and the form to use', async (_n, value) => {
  const { code, err, out } = await card(value);
  expect(code).toBe(2);
  expect(err).toContain('--inventory:');
  expect(err).toContain('"repository": [...]');
  expect(out).toBe('');
});

it.each([
  ['a repository list', { repository: { total_count: 45, secrets: [secret] } }],
  [
    'the list of an environment',
    {
      repository: [secret],
      environments: { prod: { total_count: 2, secrets: [secret] } },
    },
  ],
  ['an empty page', { organization: { total_count: 1, secrets: [] } }],
])(
  'refuses %s that is cut off, and says how many are missing',
  async (_n, value) => {
    const { code, err, out } = await card(value);
    expect(code).toBe(2);
    expect(err).toMatch(/cut off: it holds \d+ of \d+ names/);
    expect(err).toContain('per_page=100');
    expect(out).toBe('');
  }
);

it.each([
  ['a list', { repository: [secret] }],
  [
    'an empty list beside it',
    { repository: [secret], dependabot: { total_count: 0, secrets: [] } },
  ],
  [
    'the output of the API under a known key',
    { repository: { total_count: 1, secrets: [secret] } },
  ],
])('reads %s', async (_n, value) => {
  const { code, err, out } = await card(value);
  expect(err).not.toContain('--inventory');
  expect(code).not.toBe(2);
  expect(out).toMatch(/upper bound\): OTHER/);
});

it('the form in the message is the one the guide shows', () => {
  const guide = readFileSync('cli/README.md', 'utf8');
  expect(guide).toContain(
    '{"repository": [...], "environments": {"name": [...]}, "organization": [...], "dependabot": [...]}'
  );
});
