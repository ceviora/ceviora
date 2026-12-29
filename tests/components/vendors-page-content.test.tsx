/**
 * VendorsPageContent: the global role from useAuth (AuthContext) decides the catalog guidance. Only a display rule;
 * the APIs authorize.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { AuthContext } from '@/contexts/AuthContext';
import { I18nProvider } from '@/app/lib/i18n/I18nProvider';
import VendorsPageContent from '@/app/dashboard/vendors/VendorsPageContent';
import type { VendorsApi } from '@/app/dashboard/vendors/api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });

const api = {
  listTeams: vi.fn().mockResolvedValue(ok([{ id: 't-1', name: 'Platform' }])),
  listCatalog: vi.fn().mockResolvedValue(
    ok([
      {
        id: 'v-1',
        slug: 'acme',
        displayName: 'Acme',
        aliases: [],
        domains: [],
        revokePlaybook: [],
      },
    ])
  ),
  listInventory: vi.fn().mockResolvedValue(ok({ role: 'OWNER', vendors: [] })),
  listIncidents: vi
    .fn()
    .mockResolvedValue(ok({ incidents: [], truncated: false })),
  listCandidates: vi.fn().mockResolvedValue(ok({})),
  addVendor: vi.fn(),
  removeVendor: vi.fn(),
  acknowledge: vi.fn(),
  dismissCandidate: vi.fn(),
} as unknown as VendorsApi;

type Auth = {
  user: { role: string } | null;
  loading: boolean;
};

function renderWith({ user, loading }: Auth) {
  const value = {
    user: user && { id: 'u', email: 'u@example.test', name: 'U', ...user },
    token: null,
    loading,
    login: vi.fn(),
    logout: vi.fn(),
    refreshAuth: vi.fn(),
    refreshWsToken: vi.fn(),
  };
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <I18nProvider initialLocale="ja">
      <AuthContext.Provider value={value as never}>
        {children}
      </AuthContext.Provider>
    </I18nProvider>
  );
  return render(<VendorsPageContent api={api} />, { wrapper: Wrapper });
}

const LINK = { name: 'ベンダーカタログを開く' };

describe('VendorsPageContent role display rule', () => {
  it('SUPER_ADMIN sees the link', async () => {
    renderWith({ user: { role: 'SUPER_ADMIN' }, loading: false });
    expect(await screen.findByRole('link', LINK)).toHaveAttribute(
      'href',
      '/dashboard/admin/vendors'
    );
  });

  it.each(['ADMIN', 'USER'])(
    '%s sees no link, only the operator sentence',
    async role => {
      renderWith({ user: { role }, loading: false });
      expect(await screen.findByText(/運用者/)).toBeInTheDocument();
      expect(screen.queryByRole('link', LINK)).toBeNull();
    }
  );

  it.each([
    ['loading', { user: { role: 'SUPER_ADMIN' }, loading: true }],
    ['no user', { user: null, loading: false }],
  ] as const)('shows no catalog guidance while %s', async (_name, auth) => {
    renderWith(auth);
    // Wait until the screen is loaded, then the guidance must still be absent
    await screen.findByTestId('inventory-empty');
    expect(screen.queryByTestId('catalog-guidance')).toBeNull();
  });
});
