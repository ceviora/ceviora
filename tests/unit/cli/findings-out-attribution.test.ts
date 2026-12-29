/**
 * #387 CRO-4: the file `ceviora-check --findings-out` writes (read by `ceviora-issues` for the GitHub Issue body)
 * ends a finding's body with the advisory attribution when it shows a summary, and keeps the key unchanged.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { main as checkMain } from '../../../cli/ceviora-check.mjs';
import { ADVISORY_ATTRIBUTION } from '@/app/lib/supply-chain/advisory-attribution';

const dir = mkdtempSync(join(tmpdir(), 'ceviora-attr-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const verdict = (summary: string | null) => ({
  contractVersion: 1,
  status: 'compromised',
  fail: true,
  malicious: 1,
  vulnerable: 0,
  unknown: 0,
  syncId: null,
  dataSyncedAt: null,
  remediation: [],
  findings: [
    {
      advisoryId: 'MAL-1',
      isMalicious: true,
      summary,
      aliases: [],
      ecosystem: 'npm',
      name: 'foo',
      version: '1.0.0',
      direct: true,
      dev: false,
      reason: 'listed-version',
    },
  ],
});
let n = 0;

async function written(answer: unknown) {
  const id = `case-${n++}`;
  const lockfile = join(dir, `${id}-package-lock.json`);
  writeFileSync(
    lockfile,
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {},
        'node_modules/foo': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/foo/-/foo-1.0.0.tgz',
        },
      },
    })
  );
  const out = join(dir, `${id}-out.json`);
  const fetchImpl = (async () =>
    new Response(JSON.stringify(answer), {
      status: 200,
    })) as unknown as typeof fetch;
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    await checkMain(
      ['--lockfile', lockfile, '--ref', 'main', '--findings-out', out],
      { CEVIORA_URL: 'https://c.example', CEVIORA_TOKEN: 'x' },
      fetchImpl
    );
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return JSON.parse(readFileSync(out, 'utf8')) as Array<{
    key: string;
    body: string;
  }>;
}

describe('ceviora-check --findings-out and the advisory attribution', () => {
  it('ends the body of a finding with a summary with the attribution, keeping the key', async () => {
    const [withSummary] = await written(verdict('Steals tokens'));
    const [without] = await written(verdict(null));
    expect(withSummary!.body.split('\n').at(-1)).toBe(ADVISORY_ATTRIBUTION);
    expect(withSummary!.body).toContain('Summary: Steals tokens');
    expect(withSummary!.key).toBe(without!.key);
  });

  it('adds nothing when the finding has no summary', async () => {
    const [f] = await written(verdict(null));
    expect(f!.body).not.toContain(ADVISORY_ATTRIBUTION);
  });
});
