// @vitest-environment node
/**
 * --findings-out writes no file from a list that lacks a finding the answer speaks of: the Issue of a missing finding would
 * be closed. A repeated finding is one, and a status that says compromised needs a compromised version in the list.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { main } from '../../../cli/ceviora-check.mjs';

const finding = (isMalicious: boolean, over = {}) => ({
  advisoryId: 'X-1',
  isMalicious,
  summary: null,
  aliases: [],
  ecosystem: 'npm',
  name: 'keyv',
  version: '5.5.1',
  direct: true,
  dev: false,
  reason: 'listed-version',
  ...over,
});
const answer = (status: string, findings: object[], counts = {}) => ({
  contractVersion: 1,
  status,
  fail: status === 'compromised',
  findings,
  unknown: 0,
  syncId: null,
  dataSyncedAt: '2026-12-29T00:00:00.000Z',
  remediation: [],
  ...counts,
});

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cv-findings-'));
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({
      name: 'x',
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { keyv: '5.5.1' } },
        'node_modules/keyv': {
          version: '5.5.1',
          resolved: 'https://registry.npmjs.org/keyv/-/keyv-5.5.1.tgz',
        },
      },
    })
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function run(body: object) {
  const file = join(dir, 'findings.json');
  const quiet = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  try {
    const code = await main(
      [
        '--lockfile',
        join(dir, 'package-lock.json'),
        '--ref',
        'main',
        '--findings-out',
        file,
      ],
      { CEVIORA_URL: 'http://localhost:1', CEVIORA_TOKEN: 'x', HOME: dir },
      async () => new Response(JSON.stringify(body))
    );
    return { code, written: existsSync(file) };
  } finally {
    quiet.mockRestore();
  }
}

const bad = finding(true);
const known = finding(false);
it.each<[string, object, number, boolean]>([
  [
    'compromised, without a list entry or a count',
    answer('compromised', []),
    1,
    false,
  ],
  [
    'compromised, with only a known vulnerability',
    answer('compromised', [known]),
    1,
    false,
  ],
  ['compromised, with the version', answer('compromised', [bad]), 1, true],
  [
    'the same version twice for a count of two',
    answer('compromised', [bad, bad], { malicious: 2 }),
    1,
    false,
  ],
  [
    'the same vulnerability twice for a count of two',
    answer('vulnerable', [known, known], { vulnerable: 2 }),
    0,
    false,
  ],
  [
    'a repeat beyond the count',
    answer('compromised', [bad, bad], { malicious: 1 }),
    1,
    true,
  ],
  [
    'two advisories of one version',
    answer('compromised', [bad, finding(true, { advisoryId: 'X-2' })], {
      malicious: 2,
    }),
    1,
    true,
  ],
  [
    'two versions of one package',
    answer('vulnerable', [known, finding(false, { version: '5.5.2' })], {
      vulnerable: 2,
    }),
    0,
    true,
  ],
  [
    'one name in two ecosystems',
    answer('vulnerable', [known, finding(false, { ecosystem: 'PyPI' })], {
      vulnerable: 2,
    }),
    0,
    true,
  ],
  [
    'two names',
    answer('vulnerable', [known, finding(false, { name: 'flat' })], {
      vulnerable: 2,
    }),
    0,
    true,
  ],
])('%s', async (_name, body, code, written) => {
  expect(await run(body)).toEqual({ code, written });
});
