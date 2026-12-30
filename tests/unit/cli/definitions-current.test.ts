// @vitest-environment node
/** What the steps of the definitions recommend, where a version that was fine to name at first no longer is. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const root = resolve(__dirname, '../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const definition = (id: string) =>
  JSON.parse(read(`cli/incidents/${id}.json`)) as {
    steps: { text: string; link?: string }[];
    unverified: string[];
  };

// What a step must not go back to. The versions that it names now change with every review of the definitions.
it('the step for WPPConnect does not name the versions without provenance', () => {
  const step = definition('wppconnect-2026-11').steps.find(s =>
    s.text.startsWith('Take ')
  )!.text;
  expect(step).toMatch(/wppconnect \d+\.\d+\.\d+ or later/);
  expect(step).not.toMatch(/2\.4\.6|2\.10\.93/);
});

it('the Checkmarx action is pinned to a commit from after the incident', () => {
  const { steps, unverified } = definition('checkmarx-ast-action-2026-04');
  const pin = steps.find(s => s.text.startsWith('Pin '))!.text;
  expect(pin).toMatch(/the commit of \d+\.\d+\.\d+ \([0-9a-f]{40}\)/);
  expect(pin).not.toMatch(/2\.3\.3[56]|e3f1356c/);
  // Release 0.2.0 told people to pin this commit: they have to find what is known about it.
  expect(unverified.join('\n')).toContain(
    'e3f1356c077fcb2ad2062ccc8c9f1631bae59128'
  );
});

it('the step that comes before every revocation links the instructions', () => {
  const { steps } = definition('tensorlake-2026-10');
  expect(steps[1]!.text).toMatch(/^Do not revoke a GitHub token yet\./);
  expect(steps[1]!.link).toBe(
    'https://github.com/tensorlakeai/tensorlake/security/advisories/GHSA-8g63-53c9-65j2'
  );
});

it('the help of ceviora-replay fits in 120 columns', () => {
  const help = execFileSync(
    process.execPath,
    [resolve(root, 'cli/bin/ceviora-replay.mjs'), '--help'],
    { encoding: 'utf8' }
  );
  for (const line of help.split('\n'))
    expect(line.length, line).toBeLessThanOrEqual(120);
});
