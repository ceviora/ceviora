// @vitest-environment node
/**
 * The CI check request for PyPI (ADR-0032 section 4, decision 01a24da6): a PyPI component's name and version, the
 * lockfile kind that decides the ecosystem, and the refusal of a component of another ecosystem (a mixed request too).
 * npm's rules do not change.
 */
import { describe, expect, it } from 'vitest';
import {
  CheckRequestSchema,
  CheckResponseSchema,
} from '@/app/lib/supply-chain/contract';

const request = (lockfileKind: string, components: unknown[]) => ({
  ref: 'main',
  lockfileKind,
  components,
});
const pypi = (name: string, version: string) => ({
  ecosystem: 'pypi',
  name,
  version,
});
const npm = (name: string, version: string) => ({
  ecosystem: 'npm',
  name,
  version,
});
const ok = (body: unknown) => CheckRequestSchema.safeParse(body).success;

describe('a PyPI request', () => {
  it('is accepted from a uv.lock or a poetry.lock', () => {
    for (const kind of ['uv-lock', 'poetry-lock'])
      expect(ok(request(kind, [pypi('Requests', '2.31.0')]))).toBe(true);
  });

  it('accepts a version PEP 440 allows (an epoch, a local label) and one it does not (unknown, not a 400)', () => {
    for (const version of ['1!2.0', '2.0+cu118', '1.0-RC1', 'not_a_version'])
      expect(ok(request('uv-lock', [pypi('torch', version)]))).toBe(true);
  });

  it.each([
    ['-leading', '1.0'],
    ['trailing-', '1.0'],
    ['has space', '1.0'],
    ['naïve', '1.0'],
    ['x'.repeat(513), '1.0'],
    ['torch', ''],
    ['torch', '1.0 '],
    ['torch', '1.0/2'],
    ['torch', 'x'.repeat(257)],
  ])('refuses the name %j or the version %j', (name, version) => {
    expect(ok(request('uv-lock', [pypi(name, version)]))).toBe(false);
  });

  it('refuses a component whose ecosystem is not the lockfile kind, and a mixed request', () => {
    expect(ok(request('uv-lock', [npm('left-pad', '1.0.0')]))).toBe(false);
    expect(ok(request('pnpm-lock', [pypi('requests', '2.0')]))).toBe(false);
    expect(
      ok(
        request('poetry-lock', [
          pypi('requests', '2.0'),
          npm('left-pad', '1.0.0'),
        ])
      )
    ).toBe(false);
  });

  it('refuses an ecosystem or a lockfile kind it does not know', () => {
    expect(
      ok(request('uv-lock', [{ ecosystem: 'PyPI', name: 'x', version: '1.0' }]))
    ).toBe(false);
    expect(ok(request('bun-lock', []))).toBe(false);
  });
});

describe('npm requests are unchanged', () => {
  it('still accept an npm component, and still refuse an epoch', () => {
    expect(ok(request('pnpm-lock', [npm('@scope/a', '1.0.0')]))).toBe(true);
    expect(ok(request('package-lock', [npm('a', '1!1.0.0')]))).toBe(false);
  });
});

describe('the response', () => {
  it('may carry the reason ecosystem-range', () => {
    const finding = {
      advisoryId: 'PYSEC-1',
      isMalicious: false,
      summary: null,
      aliases: [],
      ecosystem: 'pypi',
      name: 'requests',
      version: '2.30.0',
      direct: true,
      dev: false,
      reason: 'ecosystem-range',
    };
    expect(
      CheckResponseSchema.safeParse({
        contractVersion: 1,
        status: 'vulnerable',
        fail: false,
        malicious: 0,
        vulnerable: 1,
        unknown: 0,
        syncId: 's',
        dataSyncedAt: null,
        remediation: [],
        findings: [finding],
      }).success
    ).toBe(true);
  });
});
