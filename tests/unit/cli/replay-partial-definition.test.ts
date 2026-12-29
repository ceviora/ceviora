// @vitest-environment node
// A definition whose package list is partial makes the card incomplete (exit 2), with or without a hit, so that "0 affected"
// is never read as "not affected". The definition is made up: no shipped one is partial.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../../../cli/lib/replay-cli.mjs';
import {
  END,
  NOW,
  SHA,
  START,
  collection,
  run,
  wfFile,
  workflow,
} from './replay-fixtures';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function cardOf(
  partial: boolean,
  runs: ReturnType<typeof run>[],
  files: Record<string, string> = wfFile(workflow('      - run: echo ok\n'))
) {
  const dir = mkdtempSync(join(tmpdir(), 'ceviora-partial-'));
  dirs.push(dir);
  const definition = {
    schema: 'ceviora-incident/1',
    id: 'test-incident',
    title: 'Made-up npm campaign',
    kind: 'npm-campaign',
    drill: false,
    period: { start: START, end: END },
    match: { npm: ['example-package@1.2.3'], partial },
    variants: {
      readsRunnerMemory: false,
      wiper: false,
      selfPropagating: false,
    },
    steps: [{ text: 'Revoke it' }],
    sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
    unverified: ['everything: this definition is made up'],
  };
  writeFileSync(join(dir, 'incident.json'), JSON.stringify(definition));
  writeFileSync(
    join(dir, 'collection.json'),
    JSON.stringify(collection(runs, files))
  );
  let out = '';
  let err = '';
  const code = await main(
    [
      'card',
      '--incident',
      join(dir, 'incident.json'),
      '--collection',
      join(dir, 'collection.json'),
      '--stdout',
    ],
    {},
    {
      stdout: (s: string) => (out += s),
      stderr: (s: string) => (err += s),
      nowMs: () => NOW,
    }
  );
  return { code, out, err };
}

describe('a definition with a partial package list', () => {
  it.each([
    ['no run', []],
    ['a run that pulls nothing affected', [run(1)]],
  ])('gives exit 2 with %s, and says why', async (_name, runs) => {
    const { code, out, err } = await cardOf(true, runs);
    expect(err).toBe('');
    expect(code).toBe(2);
    expect(out).toMatch(/partial/i);
  });

  it('gives exit 2 with an affected run too', async () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/example-package': {
          version: '1.2.3',
          resolved:
            'https://registry.npmjs.org/example-package/-/example-package-1.2.3.tgz',
          integrity: 'sha512-x',
        },
      },
    });
    const files = {
      ...wfFile(workflow('      - run: npm ci\n')),
      [`${SHA}:package-lock.json`]: lock,
    };
    const partial = await cardOf(true, [run(1)], files);
    expect(partial.out).toContain('[affected] run 1');
    expect(partial.code).toBe(2);
    const complete = await cardOf(false, [run(1)], files);
    expect(complete.out).toContain('[affected] run 1');
    expect(complete.code).not.toBe(2);
  });

  it('gives exit 0 for the same data once the list is complete', async () => {
    const { code, out, err } = await cardOf(false, []);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).not.toMatch(/partial/i);
  });
});
