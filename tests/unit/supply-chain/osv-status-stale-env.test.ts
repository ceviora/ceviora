import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { staleAfterMs } from '@/app/lib/supply-chain/osv-status';
import { DEFAULT_STALE_AFTER_MS } from '@/app/lib/supply-chain/check-service';

const NAME = 'SUPPLY_CHAIN_STALE_AFTER_MS';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('staleAfterMs reads a whole number only', () => {
  it.each(['1e3', '0x10', '2.5', '+5', '10s', '1_000'])(
    'does not take %j: the default',
    value => {
      vi.stubEnv(NAME, value);
      expect(staleAfterMs()).toBe(DEFAULT_STALE_AFTER_MS);
    }
  );

  it('takes a whole number with spaces around it', () => {
    vi.stubEnv(NAME, ' 7200000 ');
    expect(staleAfterMs()).toBe(7200000);
  });
});
