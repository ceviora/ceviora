// @vitest-environment node
/**
 * The GitHub App sync reads uv.lock, poetry.lock and Cargo.lock (ADR-0032 section 7) and writes checkedLockfile,
 * uncheckedLockfiles and syncDetails (ADR-0026 section 11) through `syncRepository` against a real PostgreSQL: the choice
 * with the project's head and the synced ecosystems, the three columns, the 422 and the limit, and the skips.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=<throwaway> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/github-app-lockfile-kinds.db.test.ts
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { SyncDeps } from '@/app/lib/github-app/deps';
import { syncRepository } from '@/app/lib/github-app/repo-sync';
import { MAX_LOCKFILE_BYTES } from '@/app/lib/github-app/client';
import { EcosystemMismatchError } from '@/app/lib/supply-chain/check-service';
import {
  dep,
  poetryLock,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';
import { githubInstallationData } from '../../helpers/github-db-fixtures';
import { FakeGithub, hex, lockOf, makeSyncDeps } from './github-app-fakes';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `ghk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const base = BigInt(9_700_000_000) + BigInt(Date.now() % 1_000_000) * 1000n;

const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
const cargoLock = (name = 'serde') =>
  `version = 4\n\n[[package]]\nname = "${name}"\nversion = "1.0.0"\nsource = "${CRATES}"\nchecksum = "${'a'.repeat(64)}"\n`;
const uv = (name = 'requests') =>
  uvLock([root({ dependencies: [dep(name)] }), reg(name, '2.32.3')]);
const poetry = () =>
  poetryLock([{ name: 'requests', version: '2.32.3', groups: ['main'] }]);

const ALL = ['npm', 'pypi', 'crates.io'];

/** A GitHub whose root holds the files in `files` (a name -> text map), and whose `.github` has one workflow. */
class RootGithub extends FakeGithub {
  files: Record<string, string> = { 'pnpm-lock.yaml': lockOf('left-pad') };
  extraEntries: Array<{ path: string; type: string; size?: number }> = [];
  truncated = false;
  oversize: string | null = null;
  private shaOf(text: string) {
    return hex(BigInt('0x' + createHash('sha1').update(text).digest('hex')));
  }
  override async getTree() {
    this.calls.push('tree');
    return {
      truncated: this.truncated,
      tree: [
        ...Object.entries(this.files).map(([path, text]) => ({
          path,
          type: 'blob',
          sha: this.shaOf(text),
          size: path === this.oversize ? MAX_LOCKFILE_BYTES + 1 : text.length,
          mode: '100644',
        })),
        ...this.extraEntries.map(e => ({
          sha: hex(5),
          mode: '100644',
          ...e,
        })),
        { path: '.github', type: 'tree', sha: this.githubSha },
      ],
    };
  }
  override async getBlob(_token: string, _repo: bigint, sha: string) {
    this.calls.push('blob');
    const text = Object.values(this.files).find(t => this.shaOf(t) === sha);
    if (text === undefined) throw new Error('no such blob');
    return Buffer.from(text);
  }
}

describe.skipIf(!url)(
  'lockfiles of other ecosystems against PostgreSQL',
  () => {
    let db: PrismaClient;
    let realCheck: SyncDeps['check'];
    let NOW = new Date();
    let seq = 0;
    const teamIds: string[] = [];

    beforeAll(async () => {
      process.env['DATABASE_URL'] = url;
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 6 });
      realCheck = (await import('@/app/lib/supply-chain/check-service'))
        .runCheck;
      const queue = await import('@/app/lib/supply-chain/notify-queue');
      queue.setNotifyQueueForTesting({ add: (async () => undefined) as never });
      for (const slug of ['stripe', 'sentry'])
        await db.saasVendor.upsert({
          where: { slug },
          create: { slug, displayName: slug },
          update: {},
        });
    });
    afterAll(async () => {
      if (!db) return;
      await db.supplyChainProject.deleteMany({
        where: { teamId: { in: teamIds } },
      });
      await db.team.deleteMany({ where: { id: { in: teamIds } } });
      await db.$disconnect();
    });

    const rowOf = (id: string) =>
      db.githubRepository.findUniqueOrThrow({ where: { id } });
    const columnsOf = async (id: string) => {
      const row = await rowOf(id);
      return {
        status: row.syncStatus,
        checked: row.checkedLockfile,
        unchecked: row.uncheckedLockfiles,
        details: row.syncDetails,
      };
    };
    const hintOf = async (repositoryId: string, slug: string) =>
      (
        await db.githubRepositoryVendorHint.findFirst({
          where: { repositoryId, vendor: { slug } },
        })
      )?.evidence ?? null;

    /** A repository with a project; `sync` runs one sync with the given ecosystems, check and workflow flag. */
    async function fixture(files: Record<string, string>) {
      const fake = new RootGithub();
      fake.files = files;
      fake.listingFailure = null;
      NOW = new Date();
      const team = await db.team.create({
        data: { name: `${tag}-${++seq}`, slug: `${tag}-${seq}` },
      });
      teamIds.push(team.id);
      const inst = await db.githubInstallation.create({
        data: githubInstallationData(team.id, base + BigInt(++seq), {
          workflowScanEnabledAt: NOW,
        }),
      });
      const project = await db.supplyChainProject.create({
        data: {
          teamId: team.id,
          name: `${tag}-p${++seq}`,
          slug: `${tag}-p${seq}`,
        },
      });
      const repo = await db.githubRepository.create({
        data: {
          installationId: inst.id,
          githubRepositoryId: base + 50_000n + BigInt(++seq),
          fullName: 'octo-org/app',
          private: true,
          defaultBranch: 'main',
          projectId: project.id,
          syncRequestedAt: new Date(NOW.getTime() - 1000),
        },
      });
      const sync = async (
        options: {
          synced?: string[];
          check?: SyncDeps['check'];
          workflowScan?: boolean;
        } = {}
      ) => {
        await db.githubRepository.update({
          where: { id: repo.id },
          data: { syncRequestedAt: new Date(NOW.getTime() - 1000) },
        });
        NOW = new Date(NOW.getTime() + 60_000);
        fake.calls = [];
        return syncRepository(
          makeSyncDeps(db, fake, () => NOW, {
            check: options.check ?? realCheck,
            workflowScan: options.workflowScan ?? false,
            ...(options.synced ? { syncedEcosystems: options.synced } : {}),
          }),
          repo.id
        );
      };
      return { fake, repo, project, sync };
    }

    /** The real check (it makes the ref's head, which the skips need), with the fields of `extra` added to its answer. */
    const through = (extra: Record<string, unknown> = {}) =>
      vi.fn(async (...args: Parameters<SyncDeps['check']>) => ({
        ...(await realCheck(...args)),
        ...extra,
      })) as unknown as SyncDeps['check'] & ReturnType<typeof vi.fn>;

    const stub = (response: unknown = { status: 'ok' }) =>
      vi.fn(async () => response) as unknown as SyncDeps['check'] &
        ReturnType<typeof vi.fn>;

    describe('the choice', () => {
      it.each([
        ['uv.lock', uv(), 'uv-lock'],
        ['poetry.lock', poetry(), 'poetry-lock'],
        ['Cargo.lock', cargoLock(), 'cargo-lock'],
      ])(
        '%s alone, ecosystems synced: ok, checked, nothing unchecked',
        async (name, text, kind) => {
          const { repo, sync } = await fixture({ [name]: text });
          const check = stub();
          expect(await sync({ synced: ALL, check })).toMatchObject({
            result: 'synced',
            status: 'ok',
          });
          expect(await columnsOf(repo.id)).toEqual({
            status: 'ok',
            checked: name,
            unchecked: [],
            details: [],
          });
          expect(check).toHaveBeenCalledTimes(1);
          const request = (check.mock.calls[0] as unknown as unknown[])[2];
          expect(request).toMatchObject({ lockfileKind: kind });
          expect((await rowOf(repo.id)).lastLockfileSha).not.toBeNull();
        }
      );

      it('with every ecosystem synced the order is pnpm > package-lock > uv > poetry > Cargo, and the rest are listed', async () => {
        const files = {
          'Cargo.lock': cargoLock(),
          'poetry.lock': poetry(),
          'uv.lock': uv(),
          'package-lock.json': '{}',
          'pnpm-lock.yaml': lockOf('left-pad'),
          'yarn.lock': '# yarn',
          'go.sum': 'x',
        };
        const { repo, sync } = await fixture(files);
        await sync({ synced: ALL, check: stub() });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'ok',
          checked: 'pnpm-lock.yaml',
          unchecked: [
            'package-lock.json',
            'uv.lock',
            'poetry.lock',
            'Cargo.lock',
            'yarn.lock',
            'go.sum',
          ],
          details: ['ecosystem-mismatch'],
        });
      });

      it('with npm only (the default) uv.lock beside pnpm-lock.yaml is ecosystem-off, and it is not fetched', async () => {
        const { fake, repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
          'uv.lock': uv(),
        });
        await sync({ check: stub() });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'ok',
          checked: 'pnpm-lock.yaml',
          unchecked: ['uv.lock'],
          details: ['ecosystem-off'],
        });
        expect(fake.calls.filter(c => c === 'blob')).toHaveLength(1);
      });

      it('nothing checkable because the ecosystem is off: unsupported-lockfile, ecosystem-off, no blob, no lockfile sha', async () => {
        const { fake, repo, sync } = await fixture({ 'uv.lock': uv() });
        const check = stub();
        expect(await sync({ check })).toMatchObject({
          result: 'failed',
          status: 'unsupported-lockfile',
        });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'unsupported-lockfile',
          checked: null,
          unchecked: ['uv.lock'],
          details: ['ecosystem-off'],
        });
        expect(fake.calls).not.toContain('blob');
        expect(check).not.toHaveBeenCalled();
        expect((await rowOf(repo.id)).lastLockfileSha).toBeNull();
      });

      it('a lockfile name is read from the root only, as a blob, with its exact name', async () => {
        const { fake, repo, sync } = await fixture({
          'sub/uv.lock': uv(),
          'cargo.lock': cargoLock(),
        });
        fake.extraEntries = [{ path: 'poetry.lock', type: 'tree' }];
        await sync({ synced: ALL, check: stub() });
        // a directory named like a known lockfile marks the tool (as before), nothing was read
        expect(await columnsOf(repo.id)).toEqual({
          status: 'unsupported-lockfile',
          checked: null,
          unchecked: ['poetry.lock'],
          details: [],
        });
        expect(fake.calls).not.toContain('blob');
      });

      it('stores only names of the known table: a hostile tree name is never written', async () => {
        const { repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
          '<script>.lock': 'x',
          'a\nb.lock': 'x',
          __proto__: 'x',
          'yarn.lock': 'x',
        });
        await sync({ synced: ALL, check: stub() });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'ok',
          checked: 'pnpm-lock.yaml',
          unchecked: ['yarn.lock'],
          details: [],
        });
      });

      it('no known file: no-lockfile with the three columns emptied (after a result that had them)', async () => {
        const { fake, repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
          'uv.lock': uv(),
        });
        await sync({ check: stub() });
        expect((await columnsOf(repo.id)).unchecked).toEqual(['uv.lock']);
        fake.files = { 'README.md': 'x' };
        fake.head = hex(2);
        await sync({ check: stub() });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'no-lockfile',
          checked: null,
          unchecked: [],
          details: [],
        });
      });
    });

    describe('the project s ecosystem', () => {
      it('a project whose head is npm: a pnpm lockfile is taken before a uv.lock, a lone uv.lock is refused before any blob (422)', async () => {
        const { fake, repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
        });
        // The real check makes the head (npm)
        expect(await sync({ synced: ALL })).toMatchObject({ status: 'ok' });
        fake.files = { 'uv.lock': uv() };
        fake.head = hex(2);
        expect(await sync({ synced: ALL })).toMatchObject({
          result: 'failed',
          status: 'unsupported-lockfile',
        });
        expect(fake.calls).not.toContain('blob');
        expect(await columnsOf(repo.id)).toEqual({
          status: 'unsupported-lockfile',
          checked: null,
          unchecked: ['uv.lock'],
          details: ['ecosystem-mismatch'],
        });
        const row = await rowOf(repo.id);
        expect(row.lastLockfileSha).toBeNull();
        expect(row.syncRequestedAt).toBeNull();
      });

      it('a project whose head is pypi takes the uv.lock beside a pnpm-lock.yaml, which is the mismatch', async () => {
        const { fake, repo, sync } = await fixture({ 'uv.lock': uv() });
        expect(await sync({ synced: ALL })).toMatchObject({ status: 'ok' });
        fake.files = { 'pnpm-lock.yaml': lockOf('left-pad'), 'uv.lock': uv() };
        fake.head = hex(2);
        expect(await sync({ synced: ALL })).toMatchObject({ status: 'ok' });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'ok',
          checked: 'uv.lock',
          unchecked: ['pnpm-lock.yaml'],
          details: ['ecosystem-mismatch'],
        });
      });

      it('a head of a kind this code does not know matches nothing (fail-closed)', async () => {
        const { fake, repo, project, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
        });
        await sync({ synced: ALL });
        await db.dependencySnapshot.updateMany({
          where: { projectId: project.id },
          data: { lockfileKind: 'zz-lock' },
        });
        fake.head = hex(2);
        await sync({ synced: ALL });
        expect(await columnsOf(repo.id)).toMatchObject({
          status: 'unsupported-lockfile',
          checked: null,
          details: ['ecosystem-mismatch'],
        });
        expect(fake.calls).not.toContain('blob');
      });

      it('an EcosystemMismatchError thrown by the check (the head moved meanwhile) gives the same result', async () => {
        const { fake, repo, sync } = await fixture({ 'uv.lock': uv() });
        const check = vi.fn(async () => {
          throw new EcosystemMismatchError();
        }) as unknown as SyncDeps['check'];
        expect(await sync({ synced: ALL, check })).toMatchObject({
          result: 'failed',
          status: 'unsupported-lockfile',
        });
        expect(fake.calls).toContain('blob');
        expect(await columnsOf(repo.id)).toEqual({
          status: 'unsupported-lockfile',
          checked: null,
          unchecked: ['uv.lock'],
          details: ['ecosystem-mismatch'],
        });
        const row = await rowOf(repo.id);
        expect(row.lastLockfileSha).toBeNull();
        expect(row.syncRequestedAt).toBeNull();
      });

      it('any other error of the check is not turned into a result: the mark stays', async () => {
        const { repo, sync } = await fixture({ 'uv.lock': uv() });
        const check = vi.fn(async () => {
          throw new Error('boom');
        }) as unknown as SyncDeps['check'];
        await sync({ synced: ALL, check });
        const row = await rowOf(repo.id);
        expect(row.syncStatus).toBe('error');
        expect(row.checkedLockfile).toBeNull();
        expect(row.lastLockfileSha).toBeNull();
      });
    });

    describe('the limit', () => {
      it('ok + match-limited, kept through the same-lockfile skip, cleared by a new lockfile without a limit', async () => {
        const { fake, repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
        });
        await sync({ check: through({ limit: 'evaluations' }) });
        expect(await columnsOf(repo.id)).toMatchObject({
          status: 'ok',
          checked: 'pnpm-lock.yaml',
          details: ['match-limited'],
        });

        // A new head, the same lockfile: the check does not run, the limit stays, and the other columns are recomputed
        fake.head = hex(2);
        fake.files = {
          'pnpm-lock.yaml': lockOf('left-pad'),
          'uv.lock': uv(),
        };
        const skipped = through();
        await sync({ check: skipped });
        expect(skipped).not.toHaveBeenCalled();
        expect(fake.calls).not.toContain('blob');
        expect(await columnsOf(repo.id)).toEqual({
          status: 'ok',
          checked: 'pnpm-lock.yaml',
          unchecked: ['uv.lock'],
          details: ['ecosystem-off', 'match-limited'],
        });

        // A new lockfile, a check without a limit
        fake.head = hex(3);
        fake.files = { 'pnpm-lock.yaml': lockOf('right-pad') };
        await sync({ check: through() });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'ok',
          checked: 'pnpm-lock.yaml',
          unchecked: [],
          details: [],
        });
      });

      it('a check that returns nothing (a stand-in) is no limit', async () => {
        const { repo, sync } = await fixture({ 'uv.lock': uv() });
        await sync({ synced: ALL, check: stub(undefined) });
        expect((await columnsOf(repo.id)).details).toEqual([]);
      });
    });

    describe('the skips', () => {
      it('an ok row an older code wrote (checkedLockfile null) is read once on the same head, then skipped', async () => {
        const { fake, repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
        });
        await sync({ check: through() });
        await db.githubRepository.update({
          where: { id: repo.id },
          data: { checkedLockfile: null },
        });
        const again = through();
        await sync({ check: again });
        expect(fake.calls).toContain('tree');
        expect(fake.calls).toContain('blob');
        expect(again).toHaveBeenCalledTimes(1);
        expect((await rowOf(repo.id)).checkedLockfile).toBe('pnpm-lock.yaml');
        await sync({ check: through() });
        expect(fake.calls).not.toContain('tree');
        expect(fake.calls).not.toContain('blob');
      });

      it('the same lockfile on a new head needs the same name too (null: read once)', async () => {
        const { fake, repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
        });
        await sync({ check: through() });
        await db.githubRepository.update({
          where: { id: repo.id },
          data: { checkedLockfile: null },
        });
        fake.head = hex(2);
        await sync({ check: through() });
        expect(fake.calls).toContain('blob');
        expect((await rowOf(repo.id)).checkedLockfile).toBe('pnpm-lock.yaml');
      });

      it('an ecosystem turned off defeats the same-head skip', async () => {
        const { fake, repo, sync } = await fixture({ 'uv.lock': uv() });
        await sync({ synced: ALL, check: through() });
        await sync({ synced: ALL, check: through() });
        expect(fake.calls).not.toContain('tree');
        const check = through();
        expect(await sync({ synced: ['npm'], check })).toMatchObject({
          result: 'failed',
          status: 'unsupported-lockfile',
        });
        expect(fake.calls).toContain('tree');
        expect(check).not.toHaveBeenCalled();
        expect(await columnsOf(repo.id)).toEqual({
          status: 'unsupported-lockfile',
          checked: null,
          unchecked: ['uv.lock'],
          details: ['ecosystem-off'],
        });
      });

      it('the same-head skip does not touch the columns', async () => {
        const { repo, sync } = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
          'uv.lock': uv(),
        });
        await sync({ check: through() });
        const before = await columnsOf(repo.id);
        await sync({ check: through() });
        expect(await columnsOf(repo.id)).toEqual(before);
      });

      it('with the workflow check on, an unchanged non-npm lockfile is not read again', async () => {
        const { fake, repo, sync } = await fixture({ 'uv.lock': uv() });
        await sync({ synced: ALL, check: through(), workflowScan: true });
        expect((await columnsOf(repo.id)).checked).toBe('uv.lock');
        fake.head = hex(2);
        const check = through();
        await sync({ synced: ALL, check, workflowScan: true });
        expect(fake.calls).toContain('tree');
        expect(fake.calls).not.toContain('blob');
        expect(check).not.toHaveBeenCalled();
        // and the hints were made from this lockfile (the column the workflow part compares)
        const row = await rowOf(repo.id);
        expect(row.lastHintLockfileSha).toBe(row.lastLockfileSha);
      });
    });

    describe('results that leave the columns as they were', () => {
      async function withColumns() {
        const made = await fixture({
          'pnpm-lock.yaml': lockOf('left-pad'),
          'uv.lock': uv(),
        });
        await made.sync({ check: through() });
        const before = await columnsOf(made.repo.id);
        expect(before.checked).toBe('pnpm-lock.yaml');
        return { ...made, before };
      }

      it('a truncated tree (too-large)', async () => {
        const { fake, repo, sync, before } = await withColumns();
        fake.truncated = true;
        fake.head = hex(2);
        await sync({ check: stub() });
        const after = await columnsOf(repo.id);
        expect(after.status).toBe('too-large');
        expect({ ...after, status: 'ok' }).toEqual(before);
      });

      it('a lockfile over the byte cap (too-large)', async () => {
        const { fake, repo, sync, before } = await withColumns();
        fake.oversize = 'pnpm-lock.yaml';
        fake.head = hex(2);
        await sync({ check: stub() });
        const after = await columnsOf(repo.id);
        expect(after.status).toBe('too-large');
        expect({ ...after, status: 'ok' }).toEqual(before);
      });

      it('an error of the check, and a lockfile that takes too long', async () => {
        const { fake, repo, sync, before } = await withColumns();
        fake.files = { 'pnpm-lock.yaml': lockOf('right-pad'), 'uv.lock': uv() };
        fake.head = hex(2);
        const check = vi.fn(async () => {
          throw new Error('timeout');
        }) as unknown as SyncDeps['check'];
        await sync({ check });
        const after = await columnsOf(repo.id);
        expect(after.status).toBe('error');
        expect({ ...after, status: 'ok' }).toEqual(before);
      });
    });

    describe('a lockfile that is read and not understood', () => {
      it('is unsupported-lockfile with every known name unchecked (its own included) and its sha kept', async () => {
        const { repo, sync } = await fixture({
          'uv.lock': 'version = 2\n',
          'Cargo.lock': cargoLock(),
        });
        await sync({ synced: ALL, check: stub() });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'unsupported-lockfile',
          checked: null,
          unchecked: ['uv.lock', 'Cargo.lock'],
          details: ['ecosystem-mismatch'],
        });
        expect((await rowOf(repo.id)).lastLockfileSha).not.toBeNull();
      });

      it('every package private: nothing-checkable is unsupported-lockfile, with the lockfile listed', async () => {
        const { repo, sync } = await fixture({
          'uv.lock': uvLock([
            root({ dependencies: [dep('a')] }),
            reg('a', '1.0.0', undefined, {
              source: '{ registry = "https://pypi.corp.example/simple" }',
            }),
          ]),
        });
        const check = stub();
        await sync({ synced: ALL, check });
        expect(await columnsOf(repo.id)).toEqual({
          status: 'unsupported-lockfile',
          checked: null,
          unchecked: ['uv.lock'],
          details: [],
        });
        expect(check).not.toHaveBeenCalled();
      });
    });

    describe('the vendor hints', () => {
      const stripePnpm = lockOf('stripe');

      it('a uv.lock direct dependency named like an npm package is not npm evidence', async () => {
        const { repo, sync } = await fixture({ 'uv.lock': uv('stripe') });
        await sync({ synced: ALL, check: stub(), workflowScan: true });
        expect((await columnsOf(repo.id)).checked).toBe('uv.lock');
        expect(await hintOf(repo.id, 'stripe')).toBeNull();
      });

      it('the same name in a pnpm lockfile is (the control)', async () => {
        const { repo, sync } = await fixture({ 'pnpm-lock.yaml': stripePnpm });
        await sync({ check: stub(), workflowScan: true });
        expect(await hintOf(repo.id, 'stripe')).toEqual([
          { kind: 'dependency', value: 'stripe' },
        ]);
      });

      it('a Cargo.lock and a poetry.lock make no dependency hint either, and the hint column follows the lockfile', async () => {
        for (const [name, text] of [
          ['Cargo.lock', cargoLock('stripe')],
          [
            'poetry.lock',
            poetryLock([
              { name: 'stripe', version: '1.0.0', groups: ['main'] },
            ]),
          ],
        ] as const) {
          const { repo, sync } = await fixture({ [name]: text });
          await sync({ synced: ALL, check: stub(), workflowScan: true });
          expect((await columnsOf(repo.id)).checked).toBe(name);
          expect(await hintOf(repo.id, 'stripe')).toBeNull();
          const row = await rowOf(repo.id);
          expect(row.lastHintLockfileSha).toBe(row.lastLockfileSha);
        }
      });

      describe('the same-head skip and the reasons (both directions)', () => {
        const NPM_PYPI = ['npm', 'pypi'];

        it('pypi turned on: ecosystem-off becomes ecosystem-mismatch with no blob read and no check; turned off again: back', async () => {
          const { fake, repo, sync } = await fixture({
            'pnpm-lock.yaml': lockOf('left-pad'),
            'uv.lock': uv(),
          });
          await sync({ check: through() });
          expect((await columnsOf(repo.id)).details).toEqual(['ecosystem-off']);

          const on = through();
          await sync({ synced: NPM_PYPI, check: on });
          expect(fake.calls).toContain('tree');
          expect(fake.calls).not.toContain('blob');
          expect(on).not.toHaveBeenCalled();
          expect(await columnsOf(repo.id)).toEqual({
            status: 'ok',
            checked: 'pnpm-lock.yaml',
            unchecked: ['uv.lock'],
            details: ['ecosystem-mismatch'],
          });
          // now the reasons are current: the same head is skipped again
          await sync({ synced: NPM_PYPI, check: through() });
          expect(fake.calls).not.toContain('tree');

          await sync({ check: through() });
          expect(fake.calls).toContain('tree');
          expect(fake.calls).not.toContain('blob');
          expect((await columnsOf(repo.id)).details).toEqual(['ecosystem-off']);
        });

        it('adding crates.io re-reads once: the reason of Cargo.lock becomes the right one', async () => {
          const { fake, repo, sync } = await fixture({
            'pnpm-lock.yaml': lockOf('left-pad'),
            'Cargo.lock': cargoLock(),
          });
          await sync({ synced: NPM_PYPI, check: through() });
          expect((await columnsOf(repo.id)).details).toEqual(['ecosystem-off']);
          await sync({ synced: [...NPM_PYPI, 'crates.io'], check: through() });
          expect(fake.calls).toContain('tree');
          expect((await columnsOf(repo.id)).details).toEqual([
            'ecosystem-mismatch',
          ]);
        });

        it('a match-limited reason does not make the skip read again', async () => {
          const { fake, sync } = await fixture({
            'pnpm-lock.yaml': lockOf('left-pad'),
          });
          await sync({ check: through({ limit: 'findings' }) });
          await sync({ check: through() });
          expect(fake.calls).not.toContain('tree');
        });
      });

      describe('npm hints beside a lockfile of another ecosystem', () => {
        it.each(['yarn.lock', 'package-lock.json'])(
          'a uv.lock is checked and %s is in the root: the npm hints are kept and the sha advances, so nothing is read twice',
          async beside => {
            const { fake, repo, sync } = await fixture({
              'uv.lock': uv(),
              [beside]: beside === 'yarn.lock' ? '# yarn' : '{}',
            });
            // package-lock.json is readable npm: it sits beside uv.lock unselected only when npm is not synced
            const synced = beside === 'yarn.lock' ? ALL : ['pypi'];
            const vendor = await db.saasVendor.findUniqueOrThrow({
              where: { slug: 'sentry' },
            });
            await db.githubRepositoryVendorHint.create({
              data: {
                repositoryId: repo.id,
                vendorId: vendor.id,
                evidence: [{ kind: 'dependency', value: '@sentry/node' }],
              },
            });
            await sync({ synced, check: through(), workflowScan: true });
            const row = await rowOf(repo.id);
            expect(row.checkedLockfile).toBe('uv.lock');
            expect(row.lastHintLockfileSha).toBe(row.lastLockfileSha);
            expect(await hintOf(repo.id, 'sentry')).toEqual([
              { kind: 'dependency', value: '@sentry/node' },
            ]);
            fake.head = hex(2);
            await sync({ synced, check: through(), workflowScan: true });
            expect(fake.calls).not.toContain('blob');
            expect(await hintOf(repo.id, 'sentry')).toEqual([
              { kind: 'dependency', value: '@sentry/node' },
            ]);
          }
        );
      });
    });
  }
);
