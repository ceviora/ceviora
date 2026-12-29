// @vitest-environment node
/** The purge looks at its time budget after each project: one project may take minutes. */
import { afterEach, expect, it, vi } from 'vitest';
import { purgeDeletedProjectFindings } from '@/app/lib/supply-chain/deleted-projects';

afterEach(() => {
  vi.useRealTimers();
});

function fakeDb(ids: string[], minutesEach: number, fails = false) {
  const left = [...ids];
  const none = () => ({ count: 0 });
  return {
    left,
    db: {
      supplyChainProject: {
        findMany: async () => left.map(id => ({ id })),
      },
      $executeRaw: none,
      workflowFinding: { deleteMany: none },
      projectFinding: { deleteMany: none },
      githubRepositoryVendorHint: { deleteMany: none },
      dependencySnapshot: { deleteMany: none },
      componentSet: { deleteMany: none },
      $transaction: async (steps: unknown[]) => {
        vi.setSystemTime(Date.now() + minutesEach * 60_000);
        left.shift();
        if (fails) throw new Error('timed out');
        return steps;
      },
    },
  };
}

it.each([
  ['stops within a round when the budget is spent', 4, 3, 2],
  ['takes one project even when it alone is over the budget', 30, 1, 4],
  ['takes them all within the budget', 1, 5, 0],
])('%s', async (_name, minutesEach, done, left) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fakeDb(['a', 'b', 'c', 'd', 'e'], minutesEach);
  const total = await purgeDeletedProjectFindings(
    f.db as never,
    () => new Date(),
    10 * 60_000
  );
  expect(total.projects).toBe(done);
  expect(f.left).toHaveLength(left);
});

it('stops within a round when the projects fail, too', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fakeDb(['a', 'b', 'c', 'd', 'e'], 5, true);
  const total = await purgeDeletedProjectFindings(
    f.db as never,
    () => new Date(),
    10 * 60_000
  );
  expect(total).toMatchObject({ projects: 0, failed: 2 });
  expect(f.left).toHaveLength(3);
});
