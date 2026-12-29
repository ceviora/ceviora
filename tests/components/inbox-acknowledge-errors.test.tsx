/**
 * The inbox's acknowledge buttons say why they failed: findings (401 sign in again, 403 permission, 409 still
 * installed, 429 wait) and vendor incidents (401, 403 / 404, 429). Other failures keep the "try again" text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import { inboxApi, type FindingAckResult } from '@/app/dashboard/inbox/api';
import {
  buildInbox,
  type FindingItem,
  type IncidentItem,
} from '@/app/dashboard/inbox/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const finding = {
  id: 'f1',
  name: 'evil',
  version: '1.0.0',
  isMalicious: true,
  resolvedAt: '2026-11-12T06:00:00Z',
  acknowledgedAt: null,
  detectedAt: '2026-11-10T00:00:00Z',
  project: { id: 'p1', name: 'web' },
  advisory: { id: 'GHSA-x', summary: 's' },
} as unknown as FindingItem;

const incident = {
  id: 'i-1',
  title: 'Key leak',
  sourceUrl: 'https://acme.example/incident',
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor: {
    id: 'v-1',
    slug: 'acme',
    displayName: 'Acme',
    aliases: [],
    domains: [],
    revokePlaybook: [],
  },
  notice: { id: 'n-1', notifiedAt: null, acknowledgedAt: null },
} as unknown as IncidentItem;

const findingCases: [FindingAckResult, string][] = [
  ['unauthorized', 'ログインの状態を確かめられませんでした'],
  ['forbidden', '権限が変わった'],
  ['still-installed', '先にバージョンを外してから'],
  ['rate-limited', '時間を置いて'],
  ['failed', 'もう一度お試しください'],
];

describe('acknowledging a finding in the inbox', () => {
  it.each(findingCases)('%s says the matching text', async (result, text) => {
    rtlRender(
      <InboxList
        items={buildInbox([finding], [], { includeDone: false })}
        teamId="t1"
        onAcknowledgeFinding={vi.fn().mockResolvedValue(result)}
        headingLevel="h2"
      />,
      { wrapper: i18nWrapper('ja') }
    );
    fireEvent.click(screen.getByRole('button', { name: /確認済みにする/ }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(text)
    );
  });
});

describe('acknowledging a vendor incident in the inbox', () => {
  const cases: [unknown, string][] = [
    [{ ok: false, status: 401 }, 'ログインの状態を確かめられませんでした'],
    [{ ok: false, status: 403 }, '権限が変わった'],
    [{ ok: false, status: 404 }, '権限が変わった'],
    [{ ok: false, status: 429 }, '時間を置いて'],
    [{ ok: false, status: 500 }, 'もう一度お試しください'],
    [false, 'もう一度お試しください'],
  ];
  it.each(cases)('%j says the matching text', async (outcome, text) => {
    rtlRender(
      <InboxList
        items={buildInbox([], [incident], { includeDone: false })}
        teamId="t1"
        onAcknowledge={vi.fn().mockResolvedValue(outcome)}
        headingLevel="h2"
      />,
      { wrapper: i18nWrapper('ja') }
    );
    fireEvent.click(screen.getByRole('button', { name: /確認済みにする/ }));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(text)
    );
  });
});

describe('inboxApi.acknowledgeFinding status mapping', () => {
  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'forbidden'],
    [409, 'still-installed'],
    [429, 'rate-limited'],
    [500, 'failed'],
  ])('%i -> %s', async (status, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status }))
    );
    expect(await inboxApi.acknowledgeFinding('t1', 'f1')).toBe(expected);
  });
});
