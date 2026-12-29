/**
 * Review follow-ups of the per-version inbox (ADR-0023 section 5): `useInbox` shows a version once when it comes on both
 * sides of a page seam (its head row changed between the two reads), and an item with several advisories shows the
 * head's summary once (in the list, not also under the title).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import { useInbox } from '@/app/dashboard/inbox/useInbox';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const finding = (over: Partial<FindingItem> = {}): FindingItem => ({
  id: 'f1',
  ecosystem: 'npm',
  name: 'tar',
  version: '7.5.22',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00Z',
  firstSeenAt: '2026-11-16T05:48:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
  advisory: { id: 'GHSA-aaaa-0000', summary: 'head summary', withdrawn: false },
  ...over,
});

const ok = (findings: FindingItem[], nextCursor: string | null) => ({
  ok: true,
  status: 200,
  data: {
    findings,
    truncated: nextCursor !== null,
    nextCursor,
    limit: 1,
    counts: { malicious: 0, vulnerable: 2 },
  },
});

describe('useInbox across a page seam', () => {
  it('lists a version once when its head row is another row on the next page', async () => {
    const listFindings = vi
      .fn()
      .mockImplementation(
        async (_team: string, _signal: unknown, cursor?: string) =>
          cursor
            ? ok(
                [
                  finding({ id: 'head-2' }), // the same version, another head
                  finding({ id: 'b-1', name: 'b' }),
                ],
                null
              )
            : ok([finding({ id: 'head-1' })], 'c1')
      );
    const api = {
      listTeams: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: [{ id: 't-1', name: 'Platform' }],
      }),
      listFindings,
      listOpenIncidents: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: { incidents: [], truncated: false },
      }),
      listIncidents: vi.fn(),
      acknowledge: vi.fn(),
      acknowledgeFinding: vi.fn(),
      countProjects: vi.fn(),
      countVendors: vi.fn(),
      listWorkflowFindings: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: { enabled: true, stopped: false, findings: [], truncated: false },
      }),
    };
    const { result } = renderHook(() => useInbox({ api: api as never }));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    result.current.loadMore();
    await waitFor(() => expect(result.current.findings).toHaveLength(2));
    expect(result.current.findings.map(f => `${f.name}@${f.version}`)).toEqual([
      'tar@7.5.22',
      'b@7.5.22',
    ]);
    expect(result.current.findings[0]!.id).toBe('head-1');
  });
});

describe('the head summary of an item with several advisories', () => {
  it('is shown once', () => {
    const advisories = [0, 1, 2].map(i => ({
      id: `GHSA-aaaa-000${i}`,
      summary: i === 0 ? 'head summary' : `summary ${i}`,
      withdrawn: false,
      isMalicious: false,
    }));
    render(
      <InboxList
        items={buildInbox([finding({ advisoryCount: 3, advisories })], [])}
        teamId="team-1"
        onAcknowledgeFinding={vi.fn()}
      />,
      { wrapper: i18nWrapper() }
    );
    expect(screen.getAllByText(/head summary/)).toHaveLength(1);
  });

  it('is shown under the title for one advisory', () => {
    render(
      <InboxList
        items={buildInbox([finding()], [])}
        teamId="team-1"
        onAcknowledgeFinding={vi.fn()}
      />,
      { wrapper: i18nWrapper() }
    );
    expect(screen.getAllByText('head summary')).toHaveLength(1);
  });
});
