/**
 * ADR-0023 section 5 (PR-3 of task 01a26586): the inbox and the overview order vulnerable versions by severity, label
 * them, and show where the severity comes from and the CVSS scores with their version and vector (4.0 as CVSS-B). The
 * OSV attribution is shown with a known severity or a score; the note on the scores (with FIRST's attribution) once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import {
  buildInbox,
  findingSeverityRank,
  headSeverity,
  shownSeverity,
  type FindingItem,
} from '@/app/dashboard/inbox/model';
import { buildProjectRows } from '@/app/dashboard/inbox/project-rows';
import { ProjectOverviewTable } from '@/app/dashboard/ProjectOverviewTable';
import { OverviewTable } from '@/app/dashboard/OverviewTable';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

type Advisory = NonNullable<FindingItem['advisories']>[number];

const advisory = (over: Partial<Advisory> = {}): Advisory => ({
  id: 'GHSA-aaaa-0000',
  summary: null,
  withdrawn: false,
  isMalicious: false,
  ...over,
});

const finding = (
  id: string,
  advisories: Advisory[],
  over: Partial<FindingItem> = {}
): FindingItem => ({
  id,
  ecosystem: 'npm',
  name: `pkg-${id}`,
  version: '1.0.0',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00Z',
  firstSeenAt: '2026-11-16T05:48:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
  advisory: {
    id: advisories[0]!.id,
    summary: advisories[0]!.summary,
    withdrawn: advisories[0]!.withdrawn,
  },
  advisoryCount: advisories.length,
  advisories,
  ...over,
});

const show = (items: FindingItem[], locale: 'ja' | 'en' = 'ja') =>
  render(
    <InboxList
      items={buildInbox(items, [])}
      teamId="team-1"
      onAcknowledgeFinding={vi.fn()}
    />,
    { wrapper: i18nWrapper(locale) }
  );

describe('severity ranks the screens accept', () => {
  it.each([
    [4, 4],
    [1, 1],
    [0, null],
    [5, null],
    [2.5, null],
    [null, null],
    [undefined, null],
    ['3', null],
  ])('%s -> %s', (raw, want) => {
    expect(shownSeverity(raw)).toBe(want);
  });

  it('a finding takes the highest current rank of its advisories, not only the head (CRO-3)', () => {
    const f = finding('a', [
      advisory({ severity: 1 }),
      advisory({ id: 'GHSA-b', severity: 3 }),
    ]);
    expect(headSeverity(f)).toBe(3);
    expect(headSeverity(finding('b', [advisory()]))).toBeNull();
  });

  it('leaves withdrawn and malicious advisories out of it', () => {
    const f = finding('a', [
      advisory({ severity: 2 }),
      advisory({ id: 'GHSA-w', severity: 4, withdrawn: true }),
      advisory({ id: 'MAL-m', severity: 4, isMalicious: true }),
    ]);
    expect(headSeverity(f)).toBe(2);
  });
});

describe('the order of the inbox', () => {
  it('lists vulnerable versions by severity, unknown after Low, malicious first', () => {
    const items = [
      finding('low', [advisory({ severity: 1 })], {
        openedAt: '2026-11-20T00:00:00Z',
      }),
      finding('unknown', [advisory()], { openedAt: '2026-11-21T00:00:00Z' }),
      finding('critical', [advisory({ severity: 4 })], {
        openedAt: '2026-11-01T00:00:00Z',
      }),
      finding('bad', [advisory({ severity: 9 })], {
        openedAt: '2026-11-22T00:00:00Z',
      }),
      finding('mal', [advisory({ isMalicious: true })], {
        isMalicious: true,
        openedAt: '2026-10-01T00:00:00Z',
      }),
    ];
    const order = buildInbox(items, []).map(i =>
      i.kind === 'finding' ? i.finding.id : i.key
    );
    // A value outside 1 to 4 is unknown: newest first among the unknown ones
    expect(order).toEqual(['mal', 'critical', 'low', 'bad', 'unknown']);
  });

  it('gives no severity key to anything but a vulnerable finding', () => {
    const [mal] = buildInbox(
      [
        finding('m', [advisory({ isMalicious: true, severity: 4 })], {
          isMalicious: true,
        }),
      ],
      []
    );
    expect(findingSeverityRank(mal!)).toBe(0);
  });
});

describe('the labels of the inbox', () => {
  it('labels a vulnerable version with its severity, and unknown as unknown', () => {
    show([
      finding('c', [advisory({ severity: 4, severitySource: 'ghsa' })]),
      finding('u', [advisory({ id: 'GHSA-u' })]),
    ]);
    const badges = screen.getAllByTestId('severity-badge');
    expect(badges.map(b => b.dataset.severity)).toEqual(['4', 'unknown']);
    // The same words as the workflow findings (PDA-3)
    expect(badges[0]!.textContent).toBe('深刻度: 重大');
    // Critical is not told by its colour only: filled, with an icon (PDA-1)
    expect(badges[0]!.querySelector('svg')).not.toBeNull();
    expect(badges[1]!.querySelector('svg')).toBeNull();
    expect(badges[1]!.textContent).toBe('深刻度: 不明');
  });

  it('gives a malicious version no severity label', () => {
    show([
      finding('m', [advisory({ isMalicious: true, severity: 4 })], {
        isMalicious: true,
      }),
    ]);
    expect(screen.queryByTestId('severity-badge')).toBeNull();
    expect(screen.queryByTestId('severity-detail')).toBeNull();
  });

  it('says where the severity comes from, and gives each score its version and vector (4.0 as CVSS-B)', () => {
    show(
      [
        finding('c', [
          advisory({
            severity: 4,
            severitySource: 'cvss',
            cvss: [
              {
                version: '4.0',
                vector:
                  'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
                baseScore: 9.3,
              },
              {
                version: '3.1',
                vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
                baseScore: 9.8,
              },
            ],
          }),
        ]),
      ],
      'en'
    );
    const detail = screen.getByTestId('severity-detail');
    expect(detail.textContent).toContain(
      'Critical (computed by Ceviora from the CVSS vector)'
    );
    expect(detail.textContent).toContain('CVSS-B (CVSS 4.0) base score 9.3');
    expect(detail.textContent).toContain('CVSS 3.1 base score 9.8');
    expect(within(detail).getAllByText(/^CVSS:/)).toHaveLength(2);
    // The note on the scores and FIRST's attribution, once for the list
    const notes = screen.getAllByTestId('cvss-note');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.textContent).toContain(
      'CVSS is owned by FIRST and used by permission.'
    );
    expect(notes[0]!.textContent).toContain('0.1');
  });

  it('puts the note on the scores once however many scores are shown', () => {
    const cvss = [
      {
        version: '3.1',
        vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
        baseScore: 9.8,
      },
    ];
    show([
      finding('a', [advisory({ severity: 4, severitySource: 'cvss', cvss })]),
      finding('b', [
        advisory({ id: 'GHSA-b', severity: 4, severitySource: 'cvss', cvss }),
      ]),
    ]);
    expect(screen.getAllByTestId('cvss-note')).toHaveLength(1);
  });

  it('shows the attribution with a known severity, and neither line with only unknown ones', () => {
    show([finding('k', [advisory({ severity: 2, severitySource: 'ghsa' })])]);
    expect(screen.getByTestId('advisory-attribution').textContent).toContain(
      'OSV.dev'
    );
    expect(screen.queryByTestId('cvss-note')).toBeNull();
    cleanup();
    show([finding('u', [advisory()])]);
    expect(screen.queryByTestId('advisory-attribution')).toBeNull();
    expect(screen.queryByTestId('cvss-note')).toBeNull();
  });

  it('labels each advisory of a version with several', () => {
    show([
      finding('two', [
        advisory({ severity: 3, severitySource: 'ghsa' }),
        advisory({ id: 'GHSA-b' }),
      ]),
    ]);
    const details = screen.getAllByTestId('severity-detail');
    expect(details.map(d => d.textContent)).toEqual([
      '深刻度: 高（GitHub の評価）',
      '深刻度: 不明',
    ]);
  });
});

describe('the overview table', () => {
  const rows = () =>
    buildProjectRows({
      projects: [
        { id: 'p-a', name: 'A' },
        { id: 'p-b', name: 'B' },
        { id: 'p-c', name: 'C' },
      ] as never,
      byProject: [
        { projectId: 'p-a', malicious: 0, vulnerable: 9 },
        {
          projectId: 'p-b',
          malicious: 0,
          vulnerable: 1,
          vulnerableSeverity: 4,
        },
        {
          projectId: 'p-c',
          malicious: 0,
          vulnerable: 3,
          vulnerableSeverity: 2,
        },
      ],
      workflow: [],
      workflowTruncated: false,
    });

  it('orders vulnerable projects by their highest severity before their count', () => {
    expect(rows().map(r => r.id)).toEqual(['p-b', 'p-c', 'p-a']);
    expect(rows().map(r => r.vulnerableSeverity)).toEqual([4, 2, undefined]);
  });

  it('ignores a severity outside 1 to 4', () => {
    const [row] = buildProjectRows({
      projects: null,
      byProject: [
        {
          projectId: 'p-x',
          malicious: 0,
          vulnerable: 1,
          vulnerableSeverity: 7,
        },
      ],
      workflow: [],
      workflowTruncated: false,
    });
    expect(row!.vulnerableSeverity).toBeUndefined();
  });

  it('does not show the copied severity (an order key only, CRO-1)', () => {
    render(<ProjectOverviewTable rows={rows()} />, {
      wrapper: i18nWrapper('ja'),
    });
    expect(screen.queryByTestId('severity-badge')).toBeNull();
    expect(screen.queryByTestId('advisory-attribution')).toBeNull();
  });
});

describe('the most urgent items of the overview (PDA-5)', () => {
  it('label a vulnerable version with its current severity, with the attribution', () => {
    render(
      <OverviewTable
        items={buildInbox(
          [
            finding('c', [advisory({ severity: 4, severitySource: 'ghsa' })]),
            finding('u', [advisory({ id: 'GHSA-u' })]),
          ],
          []
        )}
        teamId="team-1"
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(
      screen.getAllByTestId('severity-badge').map(b => b.dataset.severity)
    ).toEqual(['4', 'unknown']);
    expect(screen.getByTestId('advisory-attribution').textContent).toContain(
      'OSV.dev'
    );
  });

  it('shows no attribution with only unknown severities', () => {
    render(
      <OverviewTable
        items={buildInbox([finding('u', [advisory()])], [])}
        teamId="team-1"
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(screen.queryByTestId('advisory-attribution')).toBeNull();
  });
});

describe('the note on the scores (PDA-2)', () => {
  const cvss = [
    {
      version: '3.1',
      vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
      baseScore: 9.8,
    },
  ];
  it('marks the English sentence of FIRST as English on a Japanese screen', () => {
    show([
      finding('a', [advisory({ severity: 4, severitySource: 'cvss', cvss })]),
    ]);
    const sentence = within(screen.getByTestId('cvss-note')).getByText(
      'CVSS is owned by FIRST and used by permission.'
    );
    expect(sentence).toHaveAttribute('lang', 'en');
  });
  it('does not mark it on an English screen', () => {
    show(
      [finding('a', [advisory({ severity: 4, severitySource: 'cvss', cvss })])],
      'en'
    );
    const sentence = within(screen.getByTestId('cvss-note')).getByText(
      'CVSS is owned by FIRST and used by permission.'
    );
    expect(sentence).not.toHaveAttribute('lang');
  });
});

describe('withdrawn advisories (PDA-7, CRO-7)', () => {
  it('show no severity line', () => {
    show([
      finding('two', [
        advisory({ severity: 2, severitySource: 'ghsa' }),
        advisory({
          id: 'GHSA-w',
          severity: 4,
          severitySource: 'ghsa',
          withdrawn: true,
        }),
      ]),
    ]);
    expect(
      screen.getAllByTestId('severity-detail').map(d => d.textContent)
    ).toEqual(['深刻度: 中（GitHub の評価）']);
  });

  it('a version whose advisory was withdrawn shows no severity at all', () => {
    show([
      finding('w', [
        advisory({ severity: 4, severitySource: 'ghsa', withdrawn: true }),
      ]),
    ]);
    expect(screen.queryByTestId('severity-detail')).toBeNull();
    expect(screen.queryByTestId('severity-badge')).toBeNull();
  });
});
