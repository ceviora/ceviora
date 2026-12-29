/**
 * The first keys of the app's two-key advisory locks (`pg_advisory_xact_lock(int, int)`) are distinct (TDA-15 of
 * ADR-0032 PR-3): two locks sharing a namespace would wait on each other whenever their second keys meet. The lock of
 * one ref's head uses the one-key bigint form (check-service.ts, lockRef), a key space of its own.
 */
import { describe, expect, it } from 'vitest';
import { INBOX_MILESTONE_LOCK_NAMESPACE } from '@/app/lib/github/inbox-milestone';
import {
  INSTALLATION_LOCK_NAMESPACE,
  REPOSITORY_LOCK_NAMESPACE,
} from '@/app/lib/github-app/deps';
import { PROJECT_LOCK_NAMESPACE } from '@/app/lib/supply-chain/findings';
import { OSV_ADVISORY_LOCK_NAMESPACE } from '@/app/lib/supply-chain/osv-sync';
import { LOCK_NAMESPACE as RETENTION_LOCK_NAMESPACE } from '@/app/lib/supply-chain/retention';
import { TEAM_MEMBERS_LOCK_NAMESPACE } from '@/app/lib/teams/member-change';

const namespaces = {
  INBOX_MILESTONE_LOCK_NAMESPACE,
  INSTALLATION_LOCK_NAMESPACE,
  REPOSITORY_LOCK_NAMESPACE,
  PROJECT_LOCK_NAMESPACE,
  OSV_ADVISORY_LOCK_NAMESPACE,
  RETENTION_LOCK_NAMESPACE,
  TEAM_MEMBERS_LOCK_NAMESPACE,
};

describe('the advisory lock namespaces', () => {
  it('are distinct int4 values', () => {
    const values = Object.values(namespaces);
    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(-(2 ** 31));
      expect(value).toBeLessThan(2 ** 31);
    }
  });

  it('cover every namespace constant the app declares', async () => {
    const { execFileSync } = await import('node:child_process');
    const declared = execFileSync(
      'git',
      ['grep', '-hoE', '[A-Z_]*LOCK_NAMESPACE = 0x', '--', 'app', 'lib'],
      { encoding: 'utf8' }
    )
      .trim()
      .split('\n')
      .filter(Boolean);
    expect(declared.length).toBe(Object.keys(namespaces).length);
  });
});
