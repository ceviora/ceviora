/**
 * The confidence badge of a vendor incident explains itself in `title`, which keyboard and touch users never see
 * (WCAG 1.3.1, 1.4.13). The same explanation sits next to the badge for screen readers, outside it so the badge's own
 * text (and so its accessible name) does not change.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import IncidentsPanel from '@/app/dashboard/vendors/IncidentsPanel';
import type { IncidentItem } from '@/app/dashboard/vendors/model';
import { getMessages } from '@/app/lib/i18n/messages';
import type { Locale } from '@/app/lib/i18n/locale';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
afterEach(cleanup);

const incident = (over: Partial<IncidentItem> = {}): IncidentItem => ({
  id: 'i-1',
  title: 'Key leak',
  sourceUrl: 'https://acme.example/incident',
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor: {
    id: 'v-1',
    slug: 'acme',
    displayName: 'Acme Cloud',
    aliases: [],
    domains: ['acme.example'],
    revokePlaybook: [],
  },
  notice: { id: 'n-1', notifiedAt: null, acknowledgedAt: null },
  ...over,
});

describe.each(['ja', 'en'] as Locale[])('IncidentsPanel (%s)', locale => {
  it('puts the long description in sr-only text beside the badge, not in it', () => {
    const t = getMessages(locale).vendors;
    render(
      <IncidentsPanel
        incidents={[
          incident(),
          incident({ id: 'i-2', confidence: 'suspected' }),
        ]}
        onAcknowledge={vi.fn()}
      />,
      { wrapper: i18nWrapper(locale) }
    );
    const badges = screen.getAllByTestId('incident-confidence');
    const notes = screen.getAllByTestId('incident-confidence-description');
    expect(badges.map(b => b.textContent)).toEqual([
      t.confidenceShort.confirmed,
      t.confidenceShort.suspected,
    ]);
    expect(notes.map(n => n.textContent)).toEqual([
      t.confidence.confirmed,
      t.confidence.suspected,
    ]);
    for (const [i, note] of notes.entries()) {
      expect(note).toHaveClass('sr-only');
      expect(badges[i]).not.toContainElement(note);
      expect(badges[i]).toHaveAttribute('title', note.textContent);
    }
  });
});
