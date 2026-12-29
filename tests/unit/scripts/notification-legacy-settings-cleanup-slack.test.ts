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

it('a dry-run prints the e-mail and Slack counts apart', async () => {
  mocks.cleanup.mockResolvedValue({ rows: 2, slackRows: 3 });
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation(
    (...a) => void out.push(a.join(' '))
  );
  expect(await main([])).toBe(0);
  const text = out.join('\n');
  expect(text).toContain('2 e-mail setting row(s) would change');
  expect(text).toContain('3 Slack setting row(s) would change');
});
