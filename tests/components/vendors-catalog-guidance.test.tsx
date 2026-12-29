import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import VendorsView, {
  type VendorsViewProps,
} from '@/app/dashboard/vendors/VendorsView';
import { i18nWrapper } from '../helpers/i18n';
import type { Locale } from '@/app/lib/i18n/locale';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const vendor = (id: string) =>
  ({ id, slug: id, displayName: id.toUpperCase() }) as never;

function view(props: Partial<VendorsViewProps> = {}, locale: Locale = 'ja') {
  const all: VendorsViewProps = {
    state: 'ready',
    teams: [{ id: 't1', name: 'Team' }],
    teamId: 't1',
    onTeamChange: vi.fn(),
    role: 'OWNER',
    inventory: [],
    catalog: [vendor('a')],
    incidents: [],
    onAdd: vi.fn().mockResolvedValue(true),
    onRemove: vi.fn().mockResolvedValue(true),
    onAcknowledge: vi.fn().mockResolvedValue(true),
    candidates: { kind: 'failed' },
    onDismissCandidate: vi.fn().mockResolvedValue(true),
    ...props,
  };
  return render(<VendorsView {...all} />, { wrapper: i18nWrapper(locale) });
}

const CASES = [
  [
    'ja',
    'ベンダーカタログを開く',
    '運用者',
    'カタログがまだ空',
    '追加できるベンダーはありません',
  ],
  [
    'en',
    'Open the vendor catalog',
    'operations staff',
    'catalog is empty',
    'There are no vendors to add',
  ],
] as const;

describe('vendors catalog guidance', () => {
  it.each(CASES)('SUPER_ADMIN sees the link (%s)', (locale, link, operator) => {
    view({ isSuperAdmin: true }, locale);
    expect(screen.getByRole('link', { name: link })).toHaveAttribute(
      'href',
      '/dashboard/admin/vendors'
    );
    expect(screen.queryByText(new RegExp(operator))).toBeNull();
  });

  it.each(CASES)(
    'ADMIN and below see only the fact, no link (%s)',
    (locale, link, operator) => {
      view({ isSuperAdmin: false, role: 'ADMIN' }, locale);
      expect(screen.queryByRole('link', { name: link })).toBeNull();
      expect(screen.getByText(new RegExp(operator))).toBeInTheDocument();
    }
  );

  it.each(CASES)(
    'an empty catalog with an unknown role shows no link and no operator sentence (%s)',
    (locale, link, operator) => {
      view({ catalog: [], isSuperAdmin: null }, locale);
      expect(screen.getByTestId('catalog-empty')).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: link })).toBeNull();
      expect(screen.queryByText(new RegExp(operator))).toBeNull();
    }
  );

  it('shows no role-specific guidance while the role is unknown', () => {
    view({ isSuperAdmin: null });
    expect(screen.queryByTestId('catalog-guidance')).toBeNull();
  });

  it.each(CASES)(
    'an empty catalog is told apart from nothing left to add (%s)',
    (locale, _link, _operator, empty, nothing) => {
      const { unmount } = view({ catalog: [], isSuperAdmin: false }, locale);
      expect(screen.getByTestId('catalog-empty')).toHaveTextContent(empty);
      unmount();
      // The catalog has a vendor, but the team already uses it
      view(
        {
          catalog: [vendor('a')],
          inventory: [{ vendor: vendor('a') }] as never,
        },
        locale
      );
      expect(screen.queryByTestId('catalog-empty')).toBeNull();
      expect(screen.getByRole('option', { name: nothing })).toBeInTheDocument();
    }
  );
});
