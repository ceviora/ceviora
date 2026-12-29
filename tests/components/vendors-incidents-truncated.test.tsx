/**
 * The vendors screen says when the incident list was cut at the server's limit (the newest are shown); the client
 * read of the list keeps the flag (a response without it is "not cut"); the one-list service has no `*Page` twin.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render as rtlRender, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import VendorsContent from '@/app/dashboard/vendors/VendorsContent';
import { vendorsApi, type VendorsApi } from '@/app/dashboard/vendors/api';
import type { IncidentItem, VendorItem } from '@/app/dashboard/vendors/model';
import * as vendorsService from '@/app/lib/vendors/service';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const vendor: VendorItem = {
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme',
  aliases: [],
  domains: ['acme.example'],
  revokePlaybook: [],
};
const incident = (id: string): IncidentItem => ({
  id,
  title: `Incident ${id}`,
  sourceUrl: null,
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor,
  notice: { id: `n-${id}`, notifiedAt: null, acknowledgedAt: null },
});
const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });

function apiWith(truncated: boolean): VendorsApi {
  return {
    listTeams: vi.fn().mockResolvedValue(ok([{ id: 't-1', name: 'Platform' }])),
    listCatalog: vi.fn().mockResolvedValue(ok([vendor])),
    listInventory: vi
      .fn()
      .mockResolvedValue(ok({ role: 'OWNER', vendors: [] })),
    listIncidents: vi
      .fn()
      .mockResolvedValue(
        ok({ incidents: [incident('i-1'), incident('i-2')], truncated })
      ),
    addVendor: vi.fn(),
    removeVendor: vi.fn(),
    acknowledge: vi.fn(),
    listCandidates: vi
      .fn()
      .mockResolvedValue(
        ok({ enabled: false, stopped: false, role: 'OWNER', candidates: [] })
      ),
    dismissCandidate: vi.fn(),
  };
}

const render = (ui: React.ReactElement, locale: 'ja' | 'en' = 'en') =>
  rtlRender(ui, { wrapper: i18nWrapper(locale) });

describe('VendorsContent: the cut-list note', () => {
  it('says the newest N are shown when the server cut the list', async () => {
    render(<VendorsContent api={apiWith(true)} />);
    expect(
      await screen.findByTestId('vendor-incidents-truncated')
    ).toHaveTextContent('There are many incidents, so the newest 2 are shown.');
  });

  it('says it in Japanese too', async () => {
    render(<VendorsContent api={apiWith(true)} />, 'ja');
    expect(
      await screen.findByTestId('vendor-incidents-truncated')
    ).toHaveTextContent('新しい 2 件を表示しています');
  });

  it('shows no note when the list was not cut', async () => {
    render(<VendorsContent api={apiWith(false)} />);
    await screen.findByTestId('incidents-list');
    expect(screen.queryByTestId('vendor-incidents-truncated')).toBeNull();
  });
});

describe('vendorsApi.listIncidents', () => {
  const respond = (body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }))
    );

  it('carries truncated: true', async () => {
    respond({ incidents: [{ id: 'i1' }], truncated: true });
    expect(await vendorsApi.listIncidents('t1')).toMatchObject({
      ok: true,
      data: { incidents: [{ id: 'i1' }], truncated: true },
    });
  });

  it('reads a response without the flag as not cut', async () => {
    respond({ incidents: [] });
    expect(await vendorsApi.listIncidents('t1')).toMatchObject({
      ok: true,
      data: { incidents: [], truncated: false },
    });
  });

  it('reads a flag that is not a boolean true as not cut', async () => {
    respond({ incidents: [], truncated: 'yes' });
    expect(await vendorsApi.listIncidents('t1')).toMatchObject({
      data: { truncated: false },
    });
  });

  it('fails when incidents is not an array', async () => {
    respond({ incidents: {}, truncated: true });
    expect((await vendorsApi.listIncidents('t1')).ok).toBe(false);
  });
});

describe('vendors service', () => {
  it('has no listTeamIncidentsPage: listTeamIncidents returns the page', () => {
    expect(vendorsService).not.toHaveProperty('listTeamIncidentsPage');
    expect(vendorsService).toHaveProperty('listTeamIncidents');
  });
});
