/**
 * ADR-0023 section 5 (PR-3 of task 01a26586, round-2 audits): the overview labels only vulnerable versions with their
 * severity and gives the attribution that goes with what it shows; the kind badges stay neutral beside the severity;
 * workflow findings use the look of the same rank; the inbox's note on the scores follows the scores it shows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import {
  BADGE,
  InboxList,
  WorkflowSeverityBadge,
} from '@/app/dashboard/inbox/InboxList';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';
import { OverviewTable } from '@/app/dashboard/OverviewTable';
import { ProjectOverviewTable } from '@/app/dashboard/ProjectOverviewTable';
import { buildProjectRows } from '@/app/dashboard/inbox/project-rows';
import {
  ADVISORY_ATTRIBUTION,
  ADVISORY_DATA_ATTRIBUTION,
} from '@/app/lib/supply-chain/advisory-attribution';
import inbox from '@/app/lib/i18n/messages/inbox';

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

const V31 = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H';
const cvss = [{ version: '3.1' as const, vector: V31, baseScore: 9.8 }];

const overview = (items: FindingItem[], locale: 'ja' | 'en' = 'ja') =>
  render(<OverviewTable items={buildInbox(items, [])} teamId="team-1" />, {
    wrapper: i18nWrapper(locale),
  });

describe('the attribution of the overview', () => {
  it('is not shown for a malicious version only, whatever its other advisories (CRO-8)', () => {
    overview([
      finding(
        'm',
        [
          advisory({ id: 'MAL-1', isMalicious: true }),
          advisory({ id: 'GHSA-v', severity: 3, severitySource: 'ghsa' }),
        ],
        { isMalicious: true }
      ),
    ]);
    expect(screen.queryByTestId('severity-badge')).toBeNull();
    expect(screen.queryByTestId('advisory-attribution')).toBeNull();
  });

  it('gives the data line without the sentence on summaries, which it does not show (PDA-11)', () => {
    overview(
      [finding('g', [advisory({ severity: 3, severitySource: 'ghsa' })])],
      'en'
    );
    const line = screen.getByTestId('advisory-attribution');
    expect(line.textContent).toBe(ADVISORY_DATA_ATTRIBUTION);
    expect(line.textContent).not.toContain('shortened');
    expect(screen.queryByTestId('cvss-attribution')).toBeNull();
  });

  it("adds FIRST's attribution when a label was computed from CVSS, marked English on a Japanese screen (LCC-3)", () => {
    overview([
      finding('c', [advisory({ severity: 4, severitySource: 'cvss', cvss })]),
    ]);
    const first = screen.getByTestId('cvss-attribution');
    expect(first.textContent).toBe(
      'CVSS is owned by FIRST and used by permission.'
    );
    expect(first).toHaveAttribute('lang', 'en');
    expect(screen.getByTestId('advisory-attribution').textContent).toContain(
      inbox.ja.advisoryDataAttribution
    );
  });

  it('the line with summaries is the data line and the sentence on summaries', () => {
    expect(ADVISORY_ATTRIBUTION.startsWith(ADVISORY_DATA_ATTRIBUTION)).toBe(
      true
    );
    expect(inbox.ja.advisoryAttribution).toBe(
      `${inbox.ja.advisoryDataAttribution}要約は短くしていることがあります。`
    );
  });
});

describe('the look of the badges', () => {
  it('keeps the kind of a vulnerable version or workflow finding neutral (PDA-1)', () => {
    expect(BADGE.vulnerable).not.toMatch(/warning|danger/);
    expect(BADGE.workflow).not.toMatch(/warning|danger/);
  });

  it('draws a workflow severity like the advisory severity of the same rank (PDA-8)', () => {
    const { container } = render(
      <>
        <WorkflowSeverityBadge severity="critical" />
        <WorkflowSeverityBadge severity="high" />
        <WorkflowSeverityBadge severity="medium" />
      </>,
      { wrapper: i18nWrapper('ja') }
    );
    const [crit, high, mod] = Array.from(
      container.querySelectorAll('[data-severity]')
    );
    expect(crit!.className).toContain('bg-danger-solid');
    expect(crit!.querySelector('svg')).not.toBeNull();
    expect(crit!.textContent).toBe('重大');
    expect(high!.className).toContain('text-sev-high');
    expect(high!.querySelector('svg')).toBeNull();
    expect(mod!.className).toContain('text-sev-medium');
  });

  it('keeps the kind and severity badges of an overview row in one aligned group (PDA-10)', () => {
    overview([
      finding('g', [advisory({ severity: 2, severitySource: 'ghsa' })]),
    ]);
    const badge = screen.getByTestId('severity-badge');
    expect(badge.parentElement!.className).toContain('items-center');
  });
});

describe('the order of the project table is told (PDA-9)', () => {
  it('in the caption, in both languages', () => {
    for (const [locale, word] of [
      ['ja', '深刻度の高い順'],
      ['en', 'by highest severity'],
    ] as const) {
      const { unmount } = render(
        <ProjectOverviewTable
          rows={buildProjectRows({
            projects: null,
            byProject: [{ projectId: 'p-a', malicious: 0, vulnerable: 1 }],
            workflow: [],
            workflowTruncated: false,
          })}
        />,
        { wrapper: i18nWrapper(locale) }
      );
      expect(
        screen.getByTestId('project-overview-table').querySelector('caption')
          ?.textContent
      ).toContain(word);
      unmount();
    }
  });
});

describe('the note on the scores of the inbox (CRO-9)', () => {
  it('is not shown when only a withdrawn advisory has scores', () => {
    render(
      <InboxList
        items={buildInbox(
          [
            finding('w', [
              advisory({ severity: 2, severitySource: 'ghsa' }),
              advisory({
                id: 'GHSA-w',
                severity: 4,
                severitySource: 'cvss',
                cvss,
                withdrawn: true,
              }),
            ]),
          ],
          []
        )}
        teamId="team-1"
        onAcknowledgeFinding={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(screen.queryByTestId('cvss-note')).toBeNull();
  });

  it('is not shown for a version whose one advisory was withdrawn', () => {
    render(
      <InboxList
        items={buildInbox(
          [
            finding('w', [
              advisory({
                severity: 4,
                severitySource: 'cvss',
                cvss,
                withdrawn: true,
              }),
            ]),
          ],
          []
        )}
        teamId="team-1"
        onAcknowledgeFinding={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );
    expect(screen.queryByTestId('cvss-note')).toBeNull();
  });
});
