// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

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

const result = {
  rows: 1,
  slackRows: 2,
  smsRows: 3,
  inAppRows: 4,
  smsLogRows: 7,
};

async function run(argv: string[]) {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation(
    (...a) => void out.push(a.join(' '))
  );
  const code = await main(argv);
  return { code, text: out.join('\n') };
}

describe('the SMS delivery log line', () => {
  it('a dry-run says it would delete, and the settings lines still say change', async () => {
    mocks.cleanup.mockResolvedValue(result);
    const { code, text } = await run([]);
    expect(code).toBe(0);
    expect(text).toContain('7 SMS delivery log row(s) would delete');
    expect(text).toContain('3 SMS setting row(s) would change');
    expect(text).not.toContain('undefined');
  });

  it('--apply says deleted', async () => {
    mocks.cleanup.mockResolvedValue(result);
    const { code, text } = await run(['--apply']);
    expect(text).toContain('7 SMS delivery log row(s) deleted');
    expect(text).toContain('3 SMS setting row(s) changed');
    expect(text).not.toContain('undefined');
    expect(code).toBe(0);
  });
});
