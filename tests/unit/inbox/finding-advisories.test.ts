import { describe, expect, it } from 'vitest';
import {
  buildInbox,
  findingAdvisories,
  findingTodoKey,
  type FindingItem,
} from '@/app/dashboard/inbox/model';

const finding = (over: Partial<FindingItem> = {}): FindingItem => ({
  id: 'f1',
  ecosystem: 'npm',
  name: 'tar',
  version: '7.5.22',
  isMalicious: false,
  openedAt: '2026-11-10T00:00:00Z',
  firstSeenAt: '2026-11-10T00:00:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p1', name: 'Web', slug: 'web' },
  advisory: { id: 'GHSA-1', summary: 's', withdrawn: false },
  ...over,
});

describe('findingAdvisories', () => {
  it('falls back to the one advisory of the item for an answer of an older server', () => {
    expect(findingAdvisories(finding({ isMalicious: true }))).toEqual({
      advisories: [
        { id: 'GHSA-1', summary: 's', withdrawn: false, isMalicious: true },
      ],
      count: 1,
    });
  });

  it('uses the list and the count of the server, even when the list is cut', () => {
    const advisories = [
      { id: 'A', summary: null, withdrawn: false, isMalicious: false },
      { id: 'B', summary: null, withdrawn: false, isMalicious: false },
    ];
    expect(
      findingAdvisories(finding({ advisories, advisoryCount: 55 }))
    ).toEqual({ advisories, count: 55 });
  });

  it('counts the listed advisories when the server sent a list without a count', () => {
    const advisories = [
      { id: 'A', summary: null, withdrawn: false, isMalicious: false },
    ];
    expect(findingAdvisories(finding({ advisories })).count).toBe(1);
  });
});

describe('findingTodoKey', () => {
  const item = (over: Partial<FindingItem>) =>
    buildInbox([finding(over)], [], { includeDone: true })[0] as Extract<
      ReturnType<typeof buildInbox>[number],
      { kind: 'finding' }
    >;

  it('names what to do for each kind', () => {
    expect(findingTodoKey(item({}))).toBe('todoVulnerable');
    expect(findingTodoKey(item({ isMalicious: true }))).toBe('todoMalicious');
    expect(
      findingTodoKey(
        item({ isMalicious: true, resolvedAt: '2026-11-11T00:00:00Z' })
      )
    ).toBe('removed');
    expect(
      findingTodoKey(
        item({ advisory: { id: 'X', summary: null, withdrawn: true } })
      )
    ).toBe('todoWithdrawn');
  });
});
