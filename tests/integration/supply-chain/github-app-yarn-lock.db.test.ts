// @vitest-environment node
/**
 * The GitHub App and a `yarn.lock` in the root (ADR-0033 section 3) against a real PostgreSQL: a repository that was
 * `unsupported-lockfile` because of it is read at its next sync although nothing changed, and one with another
 * readable lockfile keeps that one. GitHub is a `fetch` that answers from memory.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://... pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-yarn-lock.db.test.ts
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubClient } from '@/app/lib/github-app/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { RateLimitGate } from '@/app/lib/github-app/rate-limit';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { listProjectDependencies } from '@/app/lib/supply-chain/project-dependencies';
import {
  githubInstallationData,
  githubRepositoryData,
} from '../../helpers/github-db-fixtures';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghy-${Date.now()}`;
const base = BigInt(7_700_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;
const hex = (n: number) => n.toString(16).padStart(40, '0');
const YARN = readFileSync(
  join(process.cwd(), 'tests/fixtures/yarn-lockfiles/yarn-4.19.0.lock'),
  'utf8'
);
const PNPM = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a1:\n        specifier: ^1.0.0\n        version: 1.0.0\n\npackages:\n\n  a1@1.0.0:\n    resolution: {integrity: sha512-x}\n`;

describe.skipIf(!url)('GitHub App sync of a yarn.lock', () => {
  let db: PrismaClient;
  let deps: SyncDeps;
  let teamId: string;
  let userId: string;
  let seq = 0;
  let files: Record<string, string> = {};

  const answer = (status: number, body: unknown) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
    });
  const fakeGithub = async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/access_tokens'))
      return answer(201, {
        token: ['ghs', 'fake'].join('_'),
        expires_at: '2099-01-01T00:00:00Z',
      });
    const rest = path.replace(/^\/repositories\/\d+/, '');
    if (rest === '')
      return answer(200, {
        full_name: 'octo-org/y',
        private: true,
        default_branch: 'main',
      });
    if (rest.startsWith('/git/ref/'))
      return answer(200, { object: { sha: hex(100) } });
    const names = Object.keys(files);
    if (rest.startsWith('/git/trees/'))
      return answer(200, {
        truncated: false,
        tree: names.map((name, i) => ({
          path: name,
          type: 'blob',
          sha: hex(i + 1),
          size: files[name]!.length,
        })),
      });
    const blob = names.find((_, i) => rest === `/git/blobs/${hex(i + 1)}`);
    if (blob) return answer(200, files[blob]!);
    throw new Error(`unexpected request ${path}`);
  };
  /** A connected repository; `before` is what an earlier sync left on its row. */
  const repository = async (before: Record<string, unknown> = {}) => {
    const inst = await db.githubInstallation.create({
      data: githubInstallationData(teamId, base + BigInt(++seq), {
        boundById: userId,
      }),
    });
    const project = await db.supplyChainProject.create({
      data: { teamId, name: `y${++seq}`, slug: `${tag}-${seq}` },
    });
    const row = await db.githubRepository.create({
      data: {
        ...githubRepositoryData(inst.id, base + BigInt(++seq), {
          fullName: 'octo-org/y',
          projectId: project.id,
          syncRequestedAt: new Date(Date.now() - 1000),
        }),
        ...before,
      },
    });
    await syncRepository(deps, row.id);
    return {
      row: await db.githubRepository.findUniqueOrThrow({
        where: { id: row.id },
      }),
      list: (await listProjectDependencies(db, userId, project.id))!,
    };
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    for (const level of ['debug', 'info', 'warn', 'error'] as const)
      vi.spyOn(IsomorphicLogger.prototype, level).mockImplementation(
        () => undefined
      );
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 4 });
    const { runCheck } = await import('@/app/lib/supply-chain/check-service');
    const queue = await import('@/app/lib/supply-chain/notify-queue');
    queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
    deps = {
      db,
      client: new GithubClient({ fetchImpl: fakeGithub as typeof fetch }),
      signer: { sign: async () => 'c2ln' },
      appId: '12345',
      now: () => new Date(),
      gate: new RateLimitGate(() => new Date()),
      check: runCheck as unknown as SyncDeps['check'],
    };
    teamId = (await db.team.create({ data: { name: tag, slug: tag } })).id;
    userId = (
      await db.user.create({
        data: { email: `${tag}@example.test`, passwordHash: 'x' },
      })
    ).id;
    await db.teamMember.create({ data: { teamId, userId, role: 'OWNER' } });
  });
  afterAll(async () => {
    if (!db) return;
    await db.githubInstallation.deleteMany({ where: { teamId } });
    await db.supplyChainProject.deleteMany({ where: { teamId } });
    await db.team.deleteMany({ where: { id: teamId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  it('reads one that an earlier version left as unsupported, at the same commit', async () => {
    files = { 'yarn.lock': YARN };
    const { row, list } = await repository({
      lastSyncedSha: hex(100),
      syncStatus: 'unsupported-lockfile',
      uncheckedLockfiles: ['yarn.lock'],
    });
    expect(row).toMatchObject({
      syncStatus: 'ok',
      checkedLockfile: 'yarn.lock',
      uncheckedLockfiles: [],
    });
    expect(list.sources).toMatchObject([
      { lockfileKind: 'yarn-lock', componentCount: 25, directKnown: true },
    ]);
    expect(
      list.items.filter(i => ['is-number', 'is-odd'].includes(i.name))
    ).toMatchObject([
      { version: '6.0.0', relation: 'transitive' },
      { version: '7.0.0', relation: 'direct' },
      { name: 'is-odd', relation: 'direct' },
    ]);
  });

  it('keeps to the pnpm lockfile beside it, and names it as not checked', async () => {
    files = { 'yarn.lock': YARN, 'pnpm-lock.yaml': PNPM };
    const { row, list } = await repository();
    expect(row).toMatchObject({
      syncStatus: 'ok',
      checkedLockfile: 'pnpm-lock.yaml',
      uncheckedLockfiles: ['yarn.lock'],
    });
    expect(list.items.map(i => i.name)).toEqual(['a1']);
  });

  it('says it could not read one that is not a yarn lockfile', async () => {
    files = { 'yarn.lock': 'not a lockfile\n' };
    const { row, list } = await repository();
    expect(row).toMatchObject({
      syncStatus: 'unsupported-lockfile',
      checkedLockfile: null,
      uncheckedLockfiles: ['yarn.lock'],
    });
    expect(list.sources).toEqual([]);
  });
});
