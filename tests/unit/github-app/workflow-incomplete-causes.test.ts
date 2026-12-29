// @vitest-environment node
/**
 * What makes an incomplete workflow check reproducible (ADR-0028 section 4), kind by kind: only a cause the input alone
 * decides is skipped from the first run; a status GitHub answered with, a timeout and a refusal wait for two in a row.
 * A failed run that parsed the lockfile also carries its dependency hints.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GithubApiError } from '@/app/lib/github-app/client';
import type { WorkflowScanResult } from '@/app/lib/github-app/workflow-scan';
import {
  readWorkflowsForSync,
  type WorkflowSyncInput,
} from '@/app/lib/github-app/workflow-sync';

const scanResult = vi.hoisted(() => ({ next: null as unknown }));
vi.mock('@/app/lib/github-app/workflow-scan', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/lib/github-app/workflow-scan')
  >()),
  scanWorkflowsIsolated: vi.fn(async () => scanResult.next),
}));

const sha = (n: number) => n.toString(16).padStart(40, '0');
const ROOT = [{ path: '.github', type: 'tree', sha: sha(1) }];
const LISTING = {
  truncated: false,
  tree: [
    { path: 'workflows', type: 'tree', sha: sha(2) },
    {
      path: 'workflows/a.yml',
      type: 'blob',
      sha: sha(10),
      size: 100,
      mode: '100644',
    },
  ],
};
const OK: WorkflowScanResult = {
  ok: true,
  checked: new Set(['.github/workflows/a.yml']),
  callable: new Set(),
  failedFiles: false,
  findings: [],
  uses: [],
};

function run(
  over: {
    stopAt?: number;
    listing?: Error;
    blob?: Error;
    components?: WorkflowSyncInput['components'];
  } = {}
) {
  const client = {
    getGithubTree: vi.fn(async () => {
      if (over.listing) throw over.listing;
      return LISTING;
    }),
    getWorkflowBlob: vi.fn(async () => {
      if (over.blob) throw over.blob;
      return Buffer.from('on: push\n');
    }),
  };
  return readWorkflowsForSync({
    client,
    token: 't',
    repositoryId: 7n,
    installationId: 8n,
    headSha: sha(99),
    root: ROOT,
    rootTruncated: false,
    isPrivate: true,
    row: {
      workflowInputSha: null,
      workflowScanVersion: null,
      workflowScanStatus: 'pending',
    },
    components: over.components ?? null,
    stopAt: over.stopAt ?? 1_000_000,
    clock: () => 0,
    now: () => new Date(0),
  });
}

beforeEach(() => {
  scanResult.next = OK;
});

describe('which causes are reproducible', () => {
  it('a response that cannot be read (no status) is unsupported and reproducible', async () => {
    expect(
      await run({ listing: new GithubApiError('bad-response') })
    ).toMatchObject({ status: 'unsupported', incompleteReproducible: true });
  });

  it.each([400, 408, 422])(
    'a bad-response with the status %i is unsupported but not reproducible',
    async status => {
      const out = await run({
        listing: new GithubApiError('bad-response', status),
      });
      expect(out.status).toBe('unsupported');
      expect(out.incompleteInputSha).toBeDefined();
      expect(out.incompleteReproducible).toBeUndefined();
    }
  );

  it('a check that timed out is an error, not reproducible', async () => {
    scanResult.next = { ok: false, reason: 'timeout' };
    const out = await run();
    expect(out.status).toBe('error');
    expect(out.keepMark).toBe(false);
    expect(out.incompleteInputSha).toBeDefined();
    expect(out.incompleteReproducible).toBeUndefined();
  });

  it('a check that ended invalid is unsupported and reproducible', async () => {
    scanResult.next = { ok: false, reason: 'invalid', detail: 'heap' };
    expect(await run()).toMatchObject({
      status: 'unsupported',
      incompleteReproducible: true,
    });
  });

  it('a file that failed to parse is a partial that is reproducible', async () => {
    scanResult.next = { ...OK, failedFiles: true };
    expect(await run()).toMatchObject({
      status: 'partial',
      incompleteReproducible: true,
    });
  });

  it.each(['forbidden', 'unauthorized'] as const)(
    'a %s listing or file is an error, not reproducible',
    async kind => {
      for (const over of [
        { listing: new GithubApiError(kind) },
        { blob: new GithubApiError(kind) },
      ]) {
        const out = await run(over);
        expect(out.status).toBe('error');
        expect(out.keepMark).toBe(false);
        expect(out.incompleteInputSha).toBeDefined();
        expect(out.incompleteReproducible).toBeUndefined();
      }
    }
  );
});

describe('the dependency hints of a failed run', () => {
  it('error and unsupported carry the dependency hints when the lockfile was parsed', async () => {
    for (const listing of [
      new GithubApiError('forbidden'),
      new GithubApiError('bad-response'),
    ]) {
      const out = await run({ listing, components: [{ name: 'x' }] });
      expect(out.hints).toMatchObject({
        scope: 'dependencies',
        keepDependencies: false,
      });
    }
  });

  it('a failure that keeps the mark carries them too, and no input', async () => {
    const out = await run({
      listing: new GithubApiError('server'),
      components: [],
    });
    expect(out).toMatchObject({ status: 'error', keepMark: true });
    expect(out.hints?.scope).toBe('dependencies');
    expect(out.incompleteInputSha).toBeUndefined();
  });

  it('none when the lockfile was not parsed on this run (the stored dependency hints stay)', async () => {
    const out = await run({
      listing: new GithubApiError('forbidden'),
      components: null,
    });
    expect(out.hints).toBeUndefined();
  });

  it('a run postponed for time carries them too (the lockfile is not parsed again next time)', async () => {
    const out = await run({ stopAt: 0, components: [{ name: 'x' }] });
    expect(out).toMatchObject({ status: 'partial', keepMark: true });
    expect(out.hints).toMatchObject({
      scope: 'dependencies',
      keepDependencies: false,
    });
    expect((await run({ stopAt: 0 })).hints).toBeUndefined();
  });
});
