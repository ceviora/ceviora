// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ cleanup: vi.fn() }));
vi.mock('@/lib/load-env', () => ({}));
vi.mock('@/lib/prisma-client', () => ({
  createPrismaClient: () => ({ $disconnect: async () => undefined }),
}));
vi.mock('@/app/lib/notifications/legacy-settings-cleanup', () => ({
  cleanupLegacyNotificationSettings: mocks.cleanup,
}));

import { main } from '@/scripts/notification-legacy-settings-cleanup';

afterEach(() => vi.restoreAllMocks());

it('a dry-run prints the SMS and in-app counts apart', async () => {
  mocks.cleanup.mockResolvedValue({
    rows: 1,
    slackRows: 2,
    smsRows: 5,
    smsLogRows: 8,
    inAppRows: 6,
  });
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation(
    (...a) => void out.push(a.join(' '))
  );
  expect(await main([])).toBe(0);
  const text = out.join('\n');
  expect(text).toContain('5 SMS setting row(s) would change');
  expect(text).toContain('6 in-app setting row(s) would change');
  expect(text).not.toContain('undefined');
});
