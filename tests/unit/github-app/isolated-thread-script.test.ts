/**
 * threadScript finds the `.mjs` source next to isolated-thread.ts (tsx, tests) and throws when an entry has no script.
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { threadScript } from '@/app/lib/github-app/isolated-thread';

describe('threadScript', () => {
  it('finds the source of a thread that exists', () => {
    expect(
      threadScript('lockfile-parse-thread', 'lockfile-thread.mjs')
    ).toMatch(/github-app[\\/]lockfile-thread\.mjs$/);
  });

  it('throws for an entry that has no script', () => {
    expect(() => threadScript('no-such-entry', 'no-such-entry.mjs')).toThrow(
      /thread script not found/
    );
  });
});
