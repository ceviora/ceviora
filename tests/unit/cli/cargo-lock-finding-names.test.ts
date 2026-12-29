import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main, restoreCrateNames } from '../../../cli/ceviora-check.mjs';
import { tempDir } from './temp-dirs';

const SUM = 'a'.repeat(64);
const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
const LOCK = `version = 4\n\n[[package]]\nname = "serde_json"\nversion = "1.0.133"\nsource = "${CRATES}"\nchecksum = "${SUM}"\n\n[[package]]\nname = "Tokio"\nversion = "1.40.0"\nsource = "${CRATES}"\nchecksum = "${SUM}"\n`;

const finding = (name: string, version: string, ecosystem = 'crates.io') => ({
  advisoryId: 'RUSTSEC-2026-0001',
  isMalicious: false,
  summary: 'x',
  aliases: [],
  ecosystem,
  name,
  version,
  direct: false,
  dev: false,
  reason: 'semver-range',
});

describe('findings of a Cargo.lock name the package by the lockfile spelling', () => {
  it('maps the stored name back, by name and version, and leaves other findings alone', () => {
    const request = {
      components: [
        { ecosystem: 'crates.io', name: 'serde_json', version: '1.0.133' },
        { ecosystem: 'crates.io', name: 'Tokio', version: '1.40.0' },
      ],
    };
    const verdict = {
      status: 'vulnerable',
      findings: [
        finding('serde-json', '1.0.133'),
        finding('tokio', '1.40.0'),
        finding('serde-json', '9.9.9'),
        finding('serde-json', '1.0.133', 'npm'),
      ],
    };
    expect(
      restoreCrateNames(verdict, request).findings.map(
        (f: { name: string }) => f.name
      )
    ).toEqual(['serde_json', 'Tokio', 'serde-json', 'serde-json']);
  });

  it('returns the verdict untouched when no crates.io component was sent', () => {
    const verdict = { status: 'clean', findings: [finding('a-b', '1.0.0')] };
    expect(
      restoreCrateNames(verdict, {
        components: [{ ecosystem: 'npm', name: 'a_b', version: '1.0.0' }],
      })
    ).toBe(verdict);
  });

  it('writes the lockfile spelling into the findings file of a run', async () => {
    const dir = tempDir('ceviora-cargo-');
    writeFileSync(join(dir, 'Cargo.lock'), LOCK);
    const out = join(dir, 'findings.json');
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            status: 'vulnerable',
            contractVersion: 1,
            fail: true,
            malicious: 0,
            vulnerable: 1,
            unknown: 0,
            findings: [finding('serde-json', '1.0.133')],
            dataSyncedAt: null,
          }),
          { status: 200 }
        )
    );
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    await main(
      [
        '--lockfile',
        join(dir, 'Cargo.lock'),
        '--ref',
        'main',
        '--findings-out',
        out,
      ],
      { CEVIORA_URL: 'https://ceviora.example', CEVIORA_TOKEN: `cvr_test_x` },
      fetchImpl as unknown as typeof fetch
    );
    stdout.mockRestore();
    const written = readFileSync(out, 'utf8');
    expect(written).toContain('serde_json');
    expect(written).not.toContain('serde-json');
  });
});
