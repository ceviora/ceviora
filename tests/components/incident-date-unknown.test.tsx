/** An incident without a readable date is stored as 1970-01-01: the screen says that the date is not known, not that year. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import IncidentsPanel from '@/app/dashboard/vendors/IncidentsPanel';
import type { IncidentItem } from '@/app/dashboard/vendors/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
afterEach(cleanup);

const incident = (publishedAt: string) =>
  ({
    id: 'i1',
    title: 'Acme confirms a data breach',
    sourceUrl: null,
    publishedAt,
    confidence: 'suspected',
    vendor: {
      id: 'v1',
      slug: 'acme',
      displayName: 'Acme',
      aliases: [],
      domains: [],
      revokePlaybook: [],
    },
    notice: null,
  }) as unknown as IncidentItem;
const show = (publishedAt: string, lang: 'ja' | 'en') =>
  render(
    <IncidentsPanel
      incidents={[incident(publishedAt)]}
      onAcknowledge={async () => true}
      focusIncidentId={null}
    />,
    { wrapper: i18nWrapper(lang) }
  );

it.each([
  ['ja', '日付不明'],
  ['en', 'Date unknown'],
] as const)('says so (%s)', (lang, text) => {
  show('1970-01-01T00:00:00.000Z', lang);
  expect(screen.getByTestId('incidents-list')).toHaveTextContent(text);
  expect(screen.getByTestId('incidents-list')).not.toHaveTextContent('1970');
});

it('shows a known date', () => {
  show('2026-12-20T09:00:00.000Z', 'ja');
  expect(screen.getByTestId('incidents-list')).toHaveTextContent('2026');
  expect(screen.getByTestId('incidents-list')).not.toHaveTextContent(
    '日付不明'
  );
});
