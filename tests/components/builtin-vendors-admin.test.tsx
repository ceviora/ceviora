/** The catalog screen offers the built-in vendors that are missing, and the vendors screen shows their steps in Japanese. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import VendorsAdmin from '@/app/dashboard/admin/VendorsAdmin';
import IncidentsPanel from '@/app/dashboard/vendors/IncidentsPanel';
import type { AdminApi } from '@/app/dashboard/admin/api';
import admin from '@/app/lib/i18n/messages/admin';
import type { Locale } from '@/app/lib/i18n/locale';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { role: 'SUPER_ADMIN' }, loading: false }),
}));

afterEach(cleanup);

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const plan = (missing: string[], similar: string[] = []) =>
  ok({ missing, similar });
const show = (over: Partial<AdminApi>) => {
  const api = {
    listVendors: vi.fn().mockResolvedValue(ok([])),
    ...over,
  } as unknown as AdminApi;
  render(<VendorsAdmin api={api} />, { wrapper: i18nWrapper('ja') });
  return api;
};

describe('built-in vendors on the catalog screen', () => {
  it('offers the missing ones, adds them, says how many and moves the focus there', async () => {
    const missing = vi
      .fn()
      .mockResolvedValueOnce(plan(['AWS', 'Stripe', 'OpenAI']))
      .mockResolvedValue(plan([]));
    const add = vi.fn().mockResolvedValue(ok(3));
    const api = show({ listMissingBuiltin: missing, addBuiltinVendors: add });
    fireEvent.click(
      await screen.findByRole('button', { name: '3 件をカタログに追加' })
    );
    const said = await screen.findByText(
      '標準のカタログから 3 件を追加しました。'
    );
    expect(add).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(said).toHaveFocus());
    await waitFor(() => expect(api.listVendors).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByTestId('builtin-vendors')).toBeNull()
    );
  });

  it('says which ones are left out as registered under another slug', async () => {
    show({
      listMissingBuiltin: vi
        .fn()
        .mockResolvedValue(plan(['Stripe'], ['AWS', 'OpenAI'])),
    });
    expect(await screen.findByTestId('builtin-vendors')).toHaveTextContent(
      '別のスラッグで登録済みのようなので、追加しません: AWS、OpenAI'
    );
  });

  it('says that adding failed and keeps the offer', async () => {
    show({
      listMissingBuiltin: vi.fn().mockResolvedValue(plan(['AWS', 'Stripe'])),
      addBuiltinVendors: vi.fn().mockResolvedValue({ ok: false, status: 500 }),
    });
    fireEvent.click(
      await screen.findByRole('button', { name: '2 件をカタログに追加' })
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      admin.ja.vendors.builtinFailed
    );
    expect(screen.getByTestId('builtin-vendors')).toBeInTheDocument();
  });

  it.each([
    ['none is missing', plan([])],
    ['the list cannot be read', { ok: false as const, status: 500 }],
  ])('offers nothing when %s', async (_, count) => {
    show({ listMissingBuiltin: vi.fn().mockResolvedValue(count) });
    await screen.findByText(admin.ja.vendors.empty);
    expect(screen.queryByTestId('builtin-vendors')).toBeNull();
  });
});

describe('steps of an incident', () => {
  const steps = (locale: Locale, textJa?: string) =>
    render(
      <IncidentsPanel
        incidents={[
          {
            id: 'i1',
            title: 'Acme breach',
            sourceUrl: null,
            publishedAt: '2026-12-01T00:00:00.000Z',
            confidence: 'suspected',
            vendor: {
              id: 'v1',
              slug: 'acme',
              displayName: 'Acme',
              aliases: [],
              domains: [],
              revokePlaybook: [{ text: 'Revoke the keys.', textJa }],
            },
            notice: null,
          },
        ]}
        onAcknowledge={vi.fn()}
      />,
      { wrapper: i18nWrapper(locale) }
    );

  it('are in Japanese on the Japanese screen when there is a translation', () => {
    steps('ja', 'キーを失効させる。');
    expect(screen.getByText('キーを失効させる。')).toBeInTheDocument();
    expect(screen.queryByText('Revoke the keys.')).toBeNull();
  });

  it.each(['ja', 'en'] as const)(
    'a suspected incident says in %s that it may be about a customer',
    locale => {
      steps(locale);
      expect(screen.getByTestId('incident-suspected-note')).toHaveTextContent(
        locale === 'ja' ? 'Acme の顧客の事案' : 'a customer of Acme'
      );
    }
  );

  it('stay as written on the English screen, and when there is no translation', () => {
    steps('en', 'キーを失効させる。');
    expect(screen.getByText('Revoke the keys.')).toBeInTheDocument();
    cleanup();
    steps('ja');
    expect(screen.getByText('Revoke the keys.')).toBeInTheDocument();
  });
});
