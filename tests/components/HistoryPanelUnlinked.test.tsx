/**
 * An item that was confirmed whose person is no longer recorded says so in a neutral sentence (Japanese and English);
 * a deleted user without that mark keeps the sentence about a deleted user. The reader of the answer keeps the mark.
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
  isMalicious: true,
  acknowledgedAt: '2026-11-09T12:00:00.000Z',
  acknowledgedBy: { kind: 'deleted' },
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
  return screen.findByTestId('history-actor');
};

describe('an item whose confirming person is no longer recorded', () => {
  it('says it in Japanese, without the word for a deleted user and without a reason', async () => {
    const actor = await show([item({ acknowledgerUnlinked: true })], 'ja');
    expect(actor).toHaveTextContent(
      '確認済み（2026/11/09、確認した人はこの履歴に残っていません）'
    );
    expect(actor).not.toHaveTextContent('削除された利用者');
    expect(actor).not.toHaveTextContent('期限');
  });

  it('says it in English', async () => {
    const actor = await show([item({ acknowledgerUnlinked: true })], 'en');
    expect(actor).toHaveTextContent(
      'Confirmed on Nov 9, 2026 (this history no longer records who confirmed it)'
    );
    expect(actor).not.toHaveTextContent('deleted user');
  });

  it('a deleted user without the mark keeps the old sentence', async () => {
    expect(await show([item()], 'ja')).toHaveTextContent(
      '削除された利用者が確認（2026/11/09）'
    );
    cleanup();
    expect(await show([item()], 'en')).toHaveTextContent(
      'Confirmed by a deleted user (Nov 9, 2026)'
    );
  });

  it('a mark on an item with a known person does not hide the person', async () => {
    const actor = await show(
      [
        item({
          acknowledgerUnlinked: true,
          acknowledgedBy: { kind: 'named', name: 'Alice', former: false },
        }),
      ],
      'ja'
    );
    expect(actor).toHaveTextContent('Aliceが確認（2026/11/09）');
    expect(actor).not.toHaveTextContent('この履歴に残っていません');
  });

  it('a named person is not affected', async () => {
    const actor = await show(
      [
        item({
          acknowledgedBy: { kind: 'named', name: 'Alice', former: false },
        }),
      ],
      'ja'
    );
    expect(actor).toHaveTextContent('Aliceが確認（2026/11/09）');
  });
});

describe('readHistoryPage with acknowledgerUnlinked', () => {
  const wire = (extra: Record<string, unknown>) => ({
    items: [{ ...item(), ...extra }],
    nextCursor: null,
  });

  it('keeps true, and takes an absent or false mark as no mark', () => {
    expect(
      readHistoryPage(wire({ acknowledgerUnlinked: true }))!.items[0]!
        .acknowledgerUnlinked
    ).toBe(true);
    expect(readHistoryPage(wire({}))!.items[0]).not.toHaveProperty(
      'acknowledgerUnlinked'
    );
    expect(
      readHistoryPage(wire({ acknowledgerUnlinked: false }))!.items[0]!
        .acknowledgerUnlinked
    ).toBeUndefined();
  });

  it('refuses a mark that is not a boolean', () => {
    expect(
      readHistoryPage(wire({ acknowledgerUnlinked: 'yes' }))
    ).toBeUndefined();
    expect(
      readHistoryPage(wire({ acknowledgerUnlinked: null }))
    ).toBeUndefined();
  });
});
