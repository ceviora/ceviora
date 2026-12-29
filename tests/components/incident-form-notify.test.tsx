/**
 * The manual incident form tells how the teams will be told (ADR-0024, 2026-11-18): now (`queued`), at the next
 * 30-minute run (`scheduled` or no answer), not at all because the job is off (`disabled`), or stored only (too old).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import IncidentForm from '@/app/dashboard/admin/IncidentForm';
import { adminApi, type AdminApi } from '@/app/dashboard/admin/api';
import type { AdminVendor } from '@/app/dashboard/admin/model';
import admin from '@/app/lib/i18n/messages/admin';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({ user: { role: 'SUPER_ADMIN' }, loading: false }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const vendor: AdminVendor = {
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme',
  aliases: [],
  domains: ['acme.example'],
  domainsValid: true,
  sources: [],
  revokePlaybook: [],
  updatedAt: '2026-11-01T00:00:00.000Z',
};
const t = admin.ja.incident;
const words = (s: string) => s.replace('{title}', 'Key leak');

async function submitWith(result: Record<string, unknown>) {
  const api = {
    listVendors: vi.fn().mockResolvedValue(ok([vendor])),
    createVendor: vi.fn(),
    updateVendor: vi.fn(),
    createIncident: vi.fn().mockResolvedValue(ok({ id: 'i-1', ...result })),
    osvStatus: vi.fn(),
  } as unknown as AdminApi;
  render(<IncidentForm api={api} />, { wrapper: i18nWrapper() });
  await screen.findByLabelText('ベンダー');
  fireEvent.change(screen.getByLabelText('ベンダー'), {
    target: { value: 'v-1' },
  });
  fireEvent.change(screen.getByLabelText('タイトル'), {
    target: { value: 'Key leak' },
  });
  fireEvent.change(screen.getByLabelText('出典の URL'), {
    target: { value: 'https://acme.example/post' },
  });
  fireEvent.change(screen.getByLabelText('公開日時'), {
    target: { value: '2026-11-01T09:30' },
  });
  fireEvent.click(screen.getByRole('button', { name: '疑いとして登録' }));
}

describe('IncidentForm and the notice run', () => {
  it.each([
    [{ willNotify: true, notify: 'queued' }, t.registeredNotifyNow],
    [{ willNotify: true, notify: 'disabled' }, t.registeredJobDisabled],
    [{ willNotify: true, notify: 'scheduled' }, t.registeredNotify],
    [{ willNotify: true }, t.registeredNotify],
    [{ willNotify: false, notify: 'too-old' }, t.registeredStoredOnly],
  ])('%j', async (result, text) => {
    await submitWith(result);
    expect(await screen.findByText(words(text))).toBeTruthy();
  });
});

describe('adminApi.createIncident reads notify', () => {
  const answer = (body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(body), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        })
      )
    );
  const input = {
    vendorId: 'v-1',
    title: 'x',
    sourceUrl: 'https://acme.example/p',
    publishedAt: '2026-11-01T00:00:00.000Z',
    confidence: 'suspected' as const,
  };
  it('keeps a known value', async () => {
    answer({ incident: { id: 'i-1' }, willNotify: true, notify: 'queued' });
    expect(await adminApi.createIncident(input)).toMatchObject({
      ok: true,
      data: { id: 'i-1', willNotify: true, notify: 'queued' },
    });
  });
  it('drops an unknown value (reads as the regular run)', async () => {
    answer({ incident: { id: 'i-1' }, willNotify: true, notify: 'soon' });
    const result = await adminApi.createIncident(input);
    expect(result.ok && 'notify' in result.data).toBe(false);
  });
});
