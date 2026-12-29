import { describe, expect, it } from 'vitest';
import {
  buildProjectRows,
  countByProject,
  otherCategories,
  urgencyOf,
} from '@/app/dashboard/inbox/project-rows';

const wf = (project: string, id = project) =>
  ({
    id,
    project: { id: project, name: `name-${project}`, slug: project },
  }) as never;

describe('urgencyOf / otherCategories', () => {
  it('picks malicious, then vulnerable, then workflow, else clear', () => {
    expect(urgencyOf({ malicious: 1, vulnerable: 9, workflow: 9 })).toBe(
      'malicious'
    );
    expect(urgencyOf({ malicious: 0, vulnerable: 1, workflow: 9 })).toBe(
      'vulnerable'
    );
    expect(urgencyOf({ malicious: 0, vulnerable: 0, workflow: 1 })).toBe(
      'workflow'
    );
    expect(urgencyOf({ malicious: 0, vulnerable: 0, workflow: 0 })).toBe(
      'clear'
    );
  });

  it('lists the other kinds that still have items', () => {
    expect(
      otherCategories({
        malicious: 1,
        vulnerable: 2,
        workflow: 0,
        urgency: 'malicious',
      })
    ).toEqual(['vulnerable']);
  });
});

describe('buildProjectRows', () => {
  const projects = [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Beta' },
    { id: 'c', name: 'Gamma' },
    { id: 'd', name: 'Delta' },
    { id: 'e', name: 'Epsilon' },
  ];

  it('sorts by urgency, then by count, then by name, and keeps projects with nothing to do', () => {
    const rows = buildProjectRows({
      projects,
      byProject: [
        { projectId: 'b', malicious: 1, vulnerable: 0 },
        { projectId: 'c', malicious: 3, vulnerable: 0 },
        { projectId: 'd', malicious: 0, vulnerable: 2 },
      ],
      workflow: [wf('e')],
      workflowTruncated: false,
    });
    expect(rows.map(r => [r.name, r.urgency])).toEqual([
      ['Gamma', 'malicious'],
      ['Beta', 'malicious'],
      ['Delta', 'vulnerable'],
      ['Epsilon', 'workflow'],
      ['Alpha', 'clear'],
    ]);
  });

  it('counts workflow findings per project and marks them as a lower bound when truncated', () => {
    const rows = buildProjectRows({
      projects,
      byProject: [],
      workflow: [wf('a', '1'), wf('a', '2')],
      workflowTruncated: true,
    });
    expect(rows[0]).toMatchObject({ id: 'a', workflow: 2, workflowMore: true });
  });

  it('names a project missing from the list from its findings, else by its id', () => {
    const rows = buildProjectRows({
      projects: null,
      byProject: [
        { projectId: 'x', malicious: 0, vulnerable: 1 },
        { projectId: 'y', malicious: 0, vulnerable: 1 },
      ],
      workflow: [wf('x')],
      workflowTruncated: false,
    });
    expect(rows.find(r => r.id === 'x')?.name).toBe('name-x');
    expect(rows.find(r => r.id === 'y')?.name).toBe('y');
  });

  it('is deterministic for the same input', () => {
    const input = {
      projects,
      byProject: [{ projectId: 'a', malicious: 1, vulnerable: 0 }],
      workflow: [],
      workflowTruncated: false,
    };
    expect(buildProjectRows(input)).toEqual(buildProjectRows(input));
  });
});

describe('workflowFailed and countByProject', () => {
  it('marks every row when the workflow findings could not be read', () => {
    const rows = buildProjectRows({
      projects: [{ id: 'a', name: 'Alpha' }],
      byProject: [],
      workflow: [],
      workflowTruncated: false,
      workflowFailed: true,
    });
    expect(rows[0]).toMatchObject({ workflowFailed: true, urgency: 'clear' });
  });

  it('counts findings per project by the server rule (no withdrawn, no acknowledged malicious, no resolved vulnerable)', () => {
    const f = (over: Record<string, unknown>) =>
      ({
        isMalicious: false,
        resolvedAt: null,
        acknowledgedAt: null,
        project: { id: 'a', name: 'A', slug: 'a' },
        advisory: { withdrawn: false },
        ...over,
      }) as never;
    expect(
      countByProject([
        f({ isMalicious: true }),
        f({ isMalicious: true, acknowledgedAt: 'x' }),
        f({}),
        f({ resolvedAt: 'x' }),
        f({ advisory: { withdrawn: true } }),
      ])
    ).toEqual([{ projectId: 'a', malicious: 1, vulnerable: 1 }]);
  });
});
