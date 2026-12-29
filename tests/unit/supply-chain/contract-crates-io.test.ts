// @vitest-environment node
/**
 * The CI check request for crates.io (ADR-0032 section 7): `cargo-lock` decides the ecosystem, a crate's name and
 * version, and the refusal of npm or PyPI components in a cargo-lock request (and the reverse). The contract version
 * does not change.
 */
import { describe, expect, it } from 'vitest';
import {
  CRATE_NAME_PATTERN,
  CONTRACT_VERSION,
  CheckRequestSchema,
} from '@/app/lib/supply-chain/contract';

const request = (lockfileKind: string, components: unknown[]) => ({
  ref: 'main',
  lockfileKind,
  components,
});
const crate = (name: string, version: string) => ({
  ecosystem: 'crates.io',
  name,
  version,
});
const ok = (body: unknown) => CheckRequestSchema.safeParse(body).success;

describe('a crates.io request', () => {
  it('is accepted from a Cargo.lock, with the names as the lockfile spells them', () => {
    expect(
      ok(
        request('cargo-lock', [
          crate('serde_json', '1.0.133'),
          crate('Serde-Json', '1.0.133'),
          crate('x', '1.0.0-rc.1+build.5'),
        ])
      )
    ).toBe(true);
  });

  it.each([
    ['', '1.0.0'],
    ['1abc', '1.0.0'],
    ['-x', '1.0.0'],
    ['a/b', '1.0.0'],
    ['..', '1.0.0'],
    ['a.b', '1.0.0'],
    ['naïve', '1.0.0'],
    ['x'.repeat(65), '1.0.0'],
    ['a\nb', '1.0.0'],
    ['serde', ''],
    ['serde', '1.0.0\n'],
    ['serde', '1.0 .0'],
    ['serde', '1.0'],
    ['serde', '01.0.0'],
    ['serde', 'not.a.version'],
    ['serde', 'x'.repeat(257)],
  ])('refuses the name %j or the version %j', (name, version) => {
    expect(ok(request('cargo-lock', [crate(name, version)]))).toBe(false);
  });

  it('refuses npm or PyPI components in a cargo-lock request, and crates in the other kinds', () => {
    expect(
      ok(
        request('cargo-lock', [
          { ecosystem: 'npm', name: 'left-pad', version: '1.0.0' },
        ])
      )
    ).toBe(false);
    expect(
      ok(
        request('cargo-lock', [
          { ecosystem: 'pypi', name: 'requests', version: '2.0' },
        ])
      )
    ).toBe(false);
    expect(
      ok(
        request('cargo-lock', [
          crate('serde', '1.0.0'),
          { ecosystem: 'npm', name: 'left-pad', version: '1.0.0' },
        ])
      )
    ).toBe(false);
    for (const kind of ['pnpm-lock', 'package-lock', 'uv-lock', 'poetry-lock'])
      expect(ok(request(kind, [crate('serde', '1.0.0')])), kind).toBe(false);
  });

  it('refuses an ecosystem spelled another way', () => {
    for (const ecosystem of ['Crates.io', 'cargo', 'crates'])
      expect(
        ok(
          request('cargo-lock', [
            { ecosystem, name: 'serde', version: '1.0.0' },
          ])
        ),
        ecosystem
      ).toBe(false);
  });

  it('does not fold a Kelvin sign into an ASCII k: the name pattern has no i flag', () => {
    expect(CRATE_NAME_PATTERN.flags).not.toContain('i');
    for (const name of ['\u212Aey', 'serde\u212A'])
      expect(ok(request('cargo-lock', [crate(name, '1.0.0')])), name).toBe(
        false
      );
  });

  it('keeps the contract version', () => {
    expect(CONTRACT_VERSION).toBe(1);
  });
});
