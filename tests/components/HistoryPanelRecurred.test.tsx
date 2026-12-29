/**
 * The history marks a closed period of a finding that came back ("recurred"): the words in Japanese and English, the
 * different words for a compromised version that came back without being confirmed, and the reader of the answer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import HistoryPanel from '@/app/dashboard/projects/HistoryPanel';
import type { HistoryApi } from '@/app/dashboard/projects/history-api';
import {
  readHistoryPage,
  type HistoryItem,
} from '@/app/dashboard/projects/history-model';
import { getMessages } from '@/app/lib/i18n/messages';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/app/dashboard/inbox/InboxList', () => ({
  InboxList: () => null,
}));

afterEach(cleanup);

const item = (over: Partial<HistoryItem> = {}): HistoryItem => ({
  id: 'i1',
  ecosystem: 'npm',
  name: 'left-pad',
  version: '1.0.0',
  firstSeenAt: '2026-11-01T12:00:00.000Z',
  openedAt: '2026-11-01T12:00:00.000Z',
  resolvedAt: '2026-11-10T12:00:00.000Z',
  isMalicious: false,
  acknowledgedAt: null,
  acknowledgedBy: null,
  advisoryCount: 1,
  advisories: [],
  ...over,
});

const show = async (items: HistoryItem[], locale: 'ja' | 'en') => {
  const api = {
    listHistory: vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: { items, nextCursor: null },
    }),
  } as HistoryApi;
  render(<HistoryPanel projectId="p" api={api} />, {
    wrapper: i18nWrapper(locale),
  });
  fireEvent.click(
    screen.getByRole('button', {
      name: getMessages(locale).projects.history.title,
    })
  );
  return screen.findByTestId('history-item');
};

describe('recurred periods in the history', () => {
  it('says that a confirmed response came back afterwards, in Japanese', async () => {
    const row = await show(
      [
        item({
          recurred: true,
          isMalicious: true,
          acknowledgedAt: '2026-11-09T12:00:00.000Z',
          acknowledgedBy: { kind: 'named', name: 'Alice', former: false },
        }),
      ],
      'ja'
    );
    expect(row).toHaveTextContent('この後に再発');
    expect(row).toHaveTextContent('Aliceが確認（2026/11/09）');
    expect(row).not.toHaveTextContent('確認されないまま再発');
  });

  it('says that a compromised version came back without being confirmed, and a vulnerable one is still resolved automatically', async () => {
    let row = await show([item({ recurred: true, isMalicious: true })], 'ja');
    expect(row).toHaveTextContent('確認されないまま再発');
    expect(row).not.toHaveTextContent('自動で解消');
    cleanup();
    row = await show([item({ recurred: true })], 'ja');
    expect(row).toHaveTextContent('この後に再発');
    expect(row).toHaveTextContent('自動で解消');
  });

  it('has the same words in English, and none on a current row', async () => {
    let row = await show([item({ recurred: true, isMalicious: true })], 'en');
    expect(row).toHaveTextContent('Came back afterwards');
    expect(row).toHaveTextContent('Came back without being confirmed');
    cleanup();
    row = await show([item({ isMalicious: true })], 'en');
    expect(row).not.toHaveTextContent('Came back');
  });
});

describe('readHistoryPage with recurred', () => {
  const wire = (extra: Record<string, unknown>) => ({
    items: [{ ...item(), ...extra }],
    nextCursor: null,
  });

  it('keeps recurred true, and takes a row without it as the current state', () => {
    expect(readHistoryPage(wire({ recurred: true }))!.items[0]!.recurred).toBe(
      true
    );
    expect(readHistoryPage(wire({}))!.items[0]).not.toHaveProperty('recurred');
    expect(
      readHistoryPage(wire({ recurred: false }))!.items[0]!.recurred
    ).toBeUndefined();
  });

  it('refuses a recurred that is not a boolean', () => {
    expect(readHistoryPage(wire({ recurred: 'yes' }))).toBeUndefined();
    expect(readHistoryPage(wire({ recurred: null }))).toBeUndefined();
  });
});
