/**
 * What the inbox asks for a vendor incident depends on its confidence: a suspected one is a news headline that may be about
 * a customer of the vendor, so it asks to read the source first; a confirmed one asks to revoke the credentials.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InboxList } from '@/app/dashboard/inbox/InboxList';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const item = (confidence: 'suspected' | 'confirmed', steps: number) => ({
  kind: 'incident',
  key: 'i:n-1',
  at: '2026-12-20T00:00:00.000Z',
  incident: {
    id: 'n-1',
    title: 'Acme reports a breach',
    sourceUrl: 'https://news.example/a',
    confidence,
    publishedAt: '2026-12-20T00:00:00.000Z',
    createdAt: '2026-12-20T00:00:00.000Z',
    notice: { id: 'n-1', acknowledgedAt: null },
    vendor: {
      id: 'v-1',
      slug: 'acme',
      displayName: 'Acme',
      revokePlaybook: Array.from({ length: steps }, (_, i) => ({
        text: `Step ${i + 1}`,
      })),
    },
  },
});

const show = (
  confidence: 'suspected' | 'confirmed',
  steps: number,
  locale: 'ja' | 'en'
) =>
  render(
    <InboxList items={[item(confidence, steps)] as never} teamId="t-1" />,
    { wrapper: i18nWrapper(locale) }
  );

describe('InboxList: what to do about a vendor incident', () => {
  it.each([0, 2])(
    'a suspected one asks to read the source first (%i steps in the playbook)',
    steps => {
      show('suspected', steps, 'ja');
      expect(
        screen.getByText(/まだ確定していない情報です/)
      ).toBeInTheDocument();
      expect(screen.queryByText(/手順に沿って無効化し/)).toBeNull();
      cleanup();
      show('suspected', steps, 'en');
      expect(screen.getByText(/not confirmed yet/)).toBeInTheDocument();
      expect(screen.queryByText(/^Revoke the credentials/)).toBeNull();
    }
  );

  it('a confirmed one asks to revoke the credentials', () => {
    show('confirmed', 2, 'ja');
    expect(screen.getByText(/手順に沿って無効化し/)).toBeInTheDocument();
    expect(screen.queryByText(/まだ確定していない情報です/)).toBeNull();
    cleanup();
    show('confirmed', 0, 'en');
    expect(
      screen.getByText(/Revoke the credentials you gave Acme \(API/)
    ).toBeInTheDocument();
  });
});
