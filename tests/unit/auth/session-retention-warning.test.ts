// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { warnIfSessionRetentionOff } from '@/app/workers/session-retention-worker';
import { logger } from '@/app/lib/monitoring/logger';

describe('warnIfSessionRetentionOff', () => {
  it('warns at startup in production when it is off, and only then', () => {
    warnIfSessionRetentionOff({ NODE_ENV: 'production' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0]![0]).toContain(
      'SESSION_RETENTION_ENABLED'
    );
    warnIfSessionRetentionOff({
      NODE_ENV: 'production',
      SESSION_RETENTION_ENABLED: 'true',
    });
    warnIfSessionRetentionOff({ NODE_ENV: 'development' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
