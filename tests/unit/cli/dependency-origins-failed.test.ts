// ceviora-check when where the packages come from cannot be worked out (ADR-0033 section 2): it says so, and checks.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { buildRequest, parseArgs } from '@/cli/ceviora-check.mjs';
import { tempDir } from './temp-dirs';

vi.mock('@/cli/lib/origins.mjs', async original => {
  const real = await original<typeof import('@/cli/lib/origins.mjs')>();
  return {
    ...real,
    withOrigins: (result: never) =>
      real.withOrigins(result, () => {
        throw new TypeError('a shape nobody thought of');
      }),
  };
});

it('checks the packages all the same, with one line on stderr', () => {
  const dir = tempDir('ceviora-origins-');
  writeFileSync(
    join(dir, 'yarn.lock'),
    [
      '__metadata:',
      '  version: 10',
      '',
      '"a@npm:^1.0.0":',
      '  version: 1.0.0',
      '  resolution: "a@npm:1.0.0"',
      '  linkType: hard',
      '',
      '"app@workspace:.":',
      '  version: 0.0.0-use.local',
      '  resolution: "app@workspace:."',
      '  dependencies:',
      '    a: "npm:^1.0.0"',
      '  linkType: soft',
      '',
    ].join('\n')
  );
  const warn = vi.fn();
  const body = buildRequest(parseArgs(['--ref', 'main'], {}), dir, {}, warn);
  expect(body.components).toHaveLength(1);
  expect(body).not.toHaveProperty('paths');
  expect(body).not.toHaveProperty('originsFailed');
  expect(warn.mock.calls).toEqual([
    [
      'ceviora: could not work out which direct dependency each package comes from; the packages are checked as usual',
    ],
  ]);
});
