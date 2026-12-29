// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  CleanupIncompleteError,
  cleanupNotificationCredentials,
} from '@/app/lib/notifications/credentials-cleanup';

/** A database where a write does not take (an update that matches nothing): the rows stay as they were. */
const stuckDb = () => {
  const url = `https://hooks.example.test/services/${'x'.repeat(24)}`;
  return {
    notificationLog: {
      findMany: vi
        .fn()
        .mockImplementation(async ({ where }: { where: { id?: unknown } }) =>
          where.id ? [] : [{ id: 'a', channel: 'SLACK', recipient: url }]
        ),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    $queryRaw: vi.fn(async () => [{ n: 0 }]),
    $executeRaw: vi.fn(async () => 0),
  };
};

describe('cleanupNotificationCredentials', () => {
  it('--apply that leaves a row behind is a failure, not a report of success', async () => {
    const db = stuckDb();
    await expect(
      cleanupNotificationCredentials(db as never, true)
    ).rejects.toBeInstanceOf(CleanupIncompleteError);
  });

  it('the error message holds no value', () => {
    expect(new CleanupIncompleteError().message).not.toMatch(/https?:/);
  });
});
