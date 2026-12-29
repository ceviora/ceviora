/**
 * The pinned HTTPS request sets rejectUnauthorized: true itself, so NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment
 * cannot switch the certificate check off on this path.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
}));

vi.mock('node:https', () => ({
  request: vi.fn((options: Record<string, unknown>) => {
    seen.options.push(options);
    throw new Error('stop before connecting');
  }),
}));

import {
  PINNED_ADDRESSES,
  pinnedFetch,
  type PinnedRequestInit,
} from '@/lib/security/outbound-url';

const original = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];

afterEach(() => {
  seen.options.length = 0;
  if (original === undefined)
    delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
  else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = original;
});

describe('pinnedFetch request options', () => {
  it('carry rejectUnauthorized: true even when the environment turns verification off', async () => {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    await pinnedFetch('https://hooks.example.com/x', {
      [PINNED_ADDRESSES]: ['93.184.216.34'],
    } as PinnedRequestInit).catch(() => undefined);
    expect(seen.options).toHaveLength(1);
    expect(seen.options[0]!['rejectUnauthorized']).toBe(true);
    expect(seen.options[0]!['servername']).toBe('hooks.example.com');
  });
});
