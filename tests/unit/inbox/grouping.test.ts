// @vitest-environment node
/** One card for the same vulnerable version in several projects, and the filter by kind (app/dashboard/inbox/grouping.ts). */
import { describe, expect, it } from 'vitest';
import {
  groupItems,
  matchesFilter,
  readFilter,
} from '@/app/dashboard/inbox/grouping';
import {
  buildInbox,
  type FindingItem,
  type WorkflowItem,
} from '@/app/dashboard/inbox/model';
import type { IncidentItem } from '@/app/dashboard/vendors/model';

const finding = (
  id: string,
  project: string,
  over: Partial<FindingItem> = {},
  advisoryIds = ['GHSA-1'],
  severity = 3
): FindingItem => ({
  id,
  ecosystem: 'npm',
  name: 'vite',
  version: '8.1.6',
  isMalicious: false,
  openedAt: '2026-12-20T00:00:00.000Z',
  firstSeenAt: '2026-12-20T00:00:00.000Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: project, name: project, slug: project },
  advisory: { id: advisoryIds[0]!, summary: null, withdrawn: false },
  advisoryCount: advisoryIds.length,
  advisories: advisoryIds.map(a => ({
    id: a,
    summary: null,
    withdrawn: false,
    isMalicious: false,
    severity,
  })),
  ...over,
});
const cards = (findings: FindingItem[]) =>
  groupItems(buildInbox(findings, [], { includeDone: true })).map(c =>
    c.kind === 'finding'
      ? [c.finding.project.id, ...(c.also ?? []).map(f => f.project.id)]
      : []
  );

describe('groupItems', () => {
  it('makes one card of the same version with the same advisories, at the place of the first', () => {
    expect(
      cards([
        finding('1', 'a'),
        finding('2', 'b', { name: 'other' }),
        finding('3', 'c'),
        finding('4', 'd'),
      ])
    ).toEqual([['a', 'c', 'd'], ['b']]);
  });

  it('takes the advisories as a set, in any order', () => {
    expect(
      cards([
        finding('1', 'a', {}, ['GHSA-1', 'GHSA-2']),
        finding('2', 'b', {}, ['GHSA-2', 'GHSA-1']),
      ])
    ).toEqual([['a', 'b']]);
  });

  it.each([
    ['another version', { version: '8.1.7' }],
    ['another ecosystem', { ecosystem: 'pypi' }],
    ['a list that was cut at another length', { advisoryCount: 60 }],
  ])('keeps %s apart', (_, over) => {
    expect(cards([finding('1', 'a'), finding('2', 'b', over)])).toHaveLength(2);
  });

  it('keeps another set of advisories apart', () => {
    expect(
      cards([finding('1', 'a'), finding('2', 'b', {}, ['GHSA-1', 'GHSA-9'])])
    ).toHaveLength(2);
  });

  it('never folds what is acknowledged per project: a compromised version', () => {
    const m = { isMalicious: true };
    expect(cards([finding('1', 'a', m), finding('2', 'b', m)])).toHaveLength(2);
  });

  it('does not change the items it was given', () => {
    const items = buildInbox([finding('1', 'a'), finding('2', 'b')], []);
    const before = JSON.stringify(items);
    groupItems(items);
    expect(JSON.stringify(items)).toBe(before);
  });
});

describe('the filter', () => {
  const incident = (confidence: 'confirmed' | 'suspected') =>
    ({
      id: confidence,
      publishedAt: '2026-12-20T00:00:00.000Z',
      confidence,
      notice: { id: 'n', notifiedAt: null, acknowledgedAt: null },
    }) as unknown as IncidentItem;
  const items = buildInbox(
    [
      finding('mal', 'a', { isMalicious: true }),
      finding('high', 'a', { name: 'high' }),
      finding('low', 'a', { name: 'low' }, ['GHSA-3'], 1),
    ],
    [incident('confirmed'), incident('suspected')],
    {
      workflow: [
        { id: 'w', openedAt: '2026-12-20T00:00:00.000Z', severity: 'high' },
      ] as unknown as WorkflowItem[],
    }
  );
  const shown = (f: Parameters<typeof matchesFilter>[1]) =>
    items.filter(i => matchesFilter(i, f)).map(i => i.key.split(':')[1]);

  it('selects by kind, and by urgency', () => {
    expect(shown('all')).toHaveLength(6);
    expect(shown('malicious')).toEqual(['mal']);
    expect(shown('vulnerable')).toEqual(['high', 'low']);
    expect(shown('workflow')).toEqual(['w']);
    expect(shown('vendor')).toEqual(['confirmed', 'suspected']);
    expect(shown('urgent')).toEqual(['mal', 'confirmed', 'high', 'w']);
  });

  it('reads a value of the address bar, and everything for one it does not know', () => {
    expect(readFilter('vendor')).toBe('vendor');
    for (const v of ['toString', '', null, undefined, 'VENDOR'])
      expect(readFilter(v)).toBe('all');
  });
});
