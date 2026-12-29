// @vitest-environment node
/**
 * A crates.io CI check against a real PostgreSQL (ADR-0032 section 7): the boundary stores the lower-case name with
 * `_` as `-`, a SEMVER range matches with `semver-range`, a compromised verdict carries the crates remediation,
 * freshness is the crates.io sync's own, an npm or PyPI component in a cargo-lock request is a 400, and a ref that
 * holds a lockfile of another ecosystem refuses a Cargo.lock with 422.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/t DATABASE_URL=... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/ci-check-crates-io.db.test.ts
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import {
  clearCheckDb,
  closeCheckDb,
  openCheckDb,
  type CheckDb,
} from './check-db-fixture';
import { ciRateLimit } from '@/app/lib/supply-chain/ci-rate-limit';
import {
  COMPROMISED_REMEDIATION,
  CRATES_COMPROMISED_REMEDIATION,
} from '@/app/lib/supply-chain/match';

markClientIpHeadersTrusted();

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
// Far from the real clock and from the other integration tests' NOW
const NOW = new Date('2098-07-01T12:00:00Z');
const HOUR = 60 * 60 * 1000;

describe.skipIf(!url)('a crates.io CI check against PostgreSQL', () => {
  let fx: CheckDb;
  let db: PrismaClient;
  let teamId: string;
  let stamp: number;
  let counter = 0;
  let runCheck: typeof import('@/app/lib/supply-chain/check-service').runCheck;
  let POST: (request: NextRequest) => Promise<Response>;
  const advisoryIds: string[] = [];

  const unique = (label: string) => `${label}-${stamp}-${++counter}`;

  const newProject = async () => {
    const n = unique('cr');
    const project = await db.supplyChainProject.create({
      data: { teamId, name: n, slug: n },
    });
    const t = generateProjectToken();
    const token = await db.projectToken.create({
      data: {
        projectId: project.id,
        name: 'ci',
        prefix: t.prefix,
        tokenHash: t.tokenHash,
        scopes: ['check:submit'],
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { projectId: project.id, tokenId: token.id, token: t.token };
  };
  type Fx = Awaited<ReturnType<typeof newProject>>;

  const syncRun = (ecosystem: string, startedAt = NOW) =>
    db.osvSyncRun.create({
      data: {
        ecosystem,
        status: 'succeeded',
        startedAt,
        finishedAt: new Date(startedAt.getTime() + 1000),
      },
    });

  /** A crates.io advisory as the sync stores it: lower-case `-` name, SEMVER ranges, listed versions. */
  const newAdvisory = async (
    name: string,
    opts: {
      malicious?: boolean;
      introduced?: string;
      fixed?: string;
      versions?: string[];
    } = {}
  ) => {
    const id = unique(opts.malicious ? 'MAL-cr' : 'RUSTSEC');
    advisoryIds.push(id);
    await db.osvAdvisory.create({
      data: {
        id,
        modified: NOW,
        syncedAt: NOW,
        isMalicious: opts.malicious ?? false,
        aliases: [],
        summary: `advisory for ${name}`,
        raw: {},
        ranges: {
          create: [
            {
              ecosystem: 'crates.io',
              name,
              rangeType: 'SEMVER',
              introduced: opts.introduced ?? '0',
              fixed: opts.fixed ?? null,
            },
          ],
        },
        versions: opts.versions
          ? {
              create: opts.versions.map(version => ({
                ecosystem: 'crates.io',
                name,
                version,
              })),
            }
          : undefined,
      },
    });
    return id;
  };

  const check = (fx: Fx, packages: Array<[string, string]>) =>
    runCheck(db, { projectId: fx.projectId, tokenId: fx.tokenId, now: NOW }, {
      ref: 'main',
      lockfileKind: 'cargo-lock',
      failOnVulnerable: false,
      components: packages.map(([name, version]) => ({
        ecosystem: 'crates.io',
        name,
        version,
        direct: false,
        dev: false,
      })),
    } as never);

  const send = async (fx: Fx, body: unknown, ip: string) =>
    POST(
      new NextRequest('http://localhost:33000/api/ci/check', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ceviora-client-ip': ip,
          authorization: `Bearer ${fx.token}`,
        },
        body: JSON.stringify(body),
      })
    );

  beforeAll(async () => {
    stamp = Date.now();
    fx = await openCheckDb(url!, 'cr', stamp);
    ({ db, teamId } = fx);
    ({ runCheck } = fx.service);
    ({ POST } = await import('@/app/api/ci/check/route'));
  });
  afterEach(async () => {
    await clearCheckDb(fx, advisoryIds);
    await db.osvSyncRun.deleteMany({
      where: { ecosystem: { in: ['npm', 'pypi', 'crates.io'] } },
    });
  });
  afterAll(async () => {
    await closeCheckDb(fx);
  });

  it('matches a SEMVER range on the stored name, and stores the name as crates.io spells it', async () => {
    await syncRun('crates.io');
    const name = unique('parse-duration');
    const id = await newAdvisory(name, { introduced: '1.0.0', fixed: '2.2.0' });
    const fx = await newProject();

    const verdict = await check(fx, [
      [name.toUpperCase().replace(/-/g, '_'), '2.1.1'],
    ]);

    expect(verdict.status).toBe('vulnerable');
    expect(verdict.findings).toEqual([
      expect.objectContaining({
        advisoryId: id,
        ecosystem: 'crates.io',
        name,
        version: '2.1.1',
        reason: 'semver-range',
      }),
    ]);
    const stored = await db.setComponent.findMany({
      where: { componentSet: { projectId: fx.projectId } },
      select: { ecosystem: true, name: true, version: true },
    });
    expect(stored).toEqual([
      { ecosystem: 'crates.io', name, version: '2.1.1' },
    ]);
  });

  it('merges two spellings of one crate version into one component (no 500)', async () => {
    await syncRun('crates.io');
    const name = unique('serde-json');
    const fx = await newProject();
    const verdict = await check(fx, [
      [name.replace(/-/g, '_'), '1.0.0'],
      [name, '1.0.0'],
    ]);
    expect(verdict.status).toBe('clean');
    expect(
      await db.setComponent.count({
        where: { componentSet: { projectId: fx.projectId } },
      })
    ).toBe(1);
  });

  it('answers compromised with the crates remediation, a listed version naming a build-metadata one too', async () => {
    await syncRun('crates.io');
    const name = unique('evil');
    const id = await newAdvisory(name, {
      malicious: true,
      introduced: '9.0.0',
      versions: ['1.0.0'],
    });
    const fx = await newProject();

    const verdict = await check(fx, [[name, '1.0.0+local']]);

    expect(verdict.status).toBe('compromised');
    expect(verdict.findings.map(f => [f.advisoryId, f.reason])).toEqual([
      [id, 'listed-version'],
    ]);
    expect(verdict.remediation).toEqual([...CRATES_COMPROMISED_REMEDIATION]);
    expect(verdict.remediation).not.toEqual([...COMPROMISED_REMEDIATION]);
  });

  it('counts a version that does not parse as unknown', async () => {
    await syncRun('crates.io');
    const fx = await newProject();
    const verdict = await check(fx, [[unique('other'), 'not.a.version']]);
    expect([verdict.status, verdict.unknown, verdict.fail]).toEqual([
      'unknown',
      1,
      true,
    ]);
  });

  it('reads the freshness of the crates.io sync only: another ecosystem’s run, or none, is stale', async () => {
    const fx = await newProject();
    await syncRun('npm');
    await syncRun('pypi');
    const stale = await check(fx, [[unique('a'), '1.0.0']]);
    expect([stale.status, stale.dataSyncedAt]).toEqual(['stale', null]);
    expect(stale.fail).toBe(true);

    const run = await syncRun('crates.io', new Date(NOW.getTime() - HOUR));
    const fresh = await check(fx, [[unique('a'), '1.0.0']]);
    expect([fresh.status, fresh.syncId]).toEqual(['clean', run.id]);
  });

  it('refuses an npm or PyPI component in a cargo-lock request, and a crate in the other kinds, with 400', async () => {
    ciRateLimit.reset();
    const fx = await newProject();
    const cr = { ecosystem: 'crates.io', name: 'serde', version: '1.0.0' };
    const js = { ecosystem: 'npm', name: 'left-pad', version: '1.3.0' };
    const py = { ecosystem: 'pypi', name: 'requests', version: '2.0' };
    const status = async (lockfileKind: string, components: unknown[]) =>
      (
        await send(
          fx,
          { ref: 'main', lockfileKind, components },
          '198.51.100.21'
        )
      ).status;
    expect(await status('cargo-lock', [js])).toBe(400);
    expect(await status('cargo-lock', [cr, py])).toBe(400);
    expect(await status('pnpm-lock', [cr])).toBe(400);
    expect(await status('uv-lock', [cr])).toBe(400);
  });

  it('refuses a Cargo.lock for a ref that holds a lockfile of another ecosystem with 422, and the reverse', async () => {
    ciRateLimit.reset();
    await syncRun('npm');
    await syncRun('crates.io');
    const fx = await newProject();
    const body = (lockfileKind: string, component: object) => ({
      ref: 'main',
      lockfileKind,
      components: [component],
    });
    const cr = { ecosystem: 'crates.io', name: 'serde', version: '1.0.0' };
    const js = { ecosystem: 'npm', name: 'left-pad', version: '1.3.0' };

    expect(
      (await send(fx, body('pnpm-lock', js), '198.51.100.22')).status
    ).toBe(200);
    const refused = await send(fx, body('cargo-lock', cr), '198.51.100.22');
    expect(refused.status).toBe(422);

    const other = await newProject();
    expect(
      (await send(other, body('cargo-lock', cr), '198.51.100.23')).status
    ).toBe(200);
    expect(
      (await send(other, body('pnpm-lock', js), '198.51.100.23')).status
    ).toBe(422);
  });
});
