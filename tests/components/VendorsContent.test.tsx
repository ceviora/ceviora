/**
 * VendorsContent: loading by team, retry after a partial failure, switching teams, reloading after an action, and the
 * `?team=` / `?incident=` link target (unknown values are ignored).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import VendorsContent from '@/app/dashboard/vendors/VendorsContent';
import type { VendorsApi } from '@/app/dashboard/vendors/api';
import type { IncidentItem, VendorItem } from '@/app/dashboard/vendors/model';

const vendor = (id: string, name: string): VendorItem => ({
  id,
  slug: name.toLowerCase(),
  displayName: name,
  aliases: [],
  domains: [`${name.toLowerCase()}.example`],
  revokePlaybook: [],
});

const incident = (id: string): IncidentItem => ({
  id,
  title: `Incident ${id}`,
  sourceUrl: null,
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor: vendor('v-1', 'Acme'),
  notice: { id: `n-${id}`, notifiedAt: null, acknowledgedAt: null },
});

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = { ok: false as const, status: 500 };

function makeApi(over: Partial<VendorsApi> = {}): VendorsApi {
  return {
    listTeams: vi.fn().mockResolvedValue(
      ok([
        { id: 't-1', name: 'Platform' },
        { id: 't-2', name: 'Data' },
      ])
    ),
    listCatalog: vi
      .fn()
      .mockResolvedValue(ok([vendor('v-1', 'Acme'), vendor('v-2', 'Zeta')])),
    listInventory: vi.fn().mockResolvedValue(
      ok({
        role: 'OWNER',
        vendors: [{ vendor: vendor('v-1', 'Acme'), addedAt: '2026-11-01' }],
      })
    ),
    listIncidents: vi
      .fn()
      .mockResolvedValue(
        ok({ incidents: [incident('i-1'), incident('i-2')], truncated: false })
      ),
    addVendor: vi.fn().mockResolvedValue(ok(null)),
    removeVendor: vi.fn().mockResolvedValue(ok(null)),
    acknowledge: vi.fn().mockResolvedValue(ok(null)),
    listCandidates: vi
      .fn()
      .mockResolvedValue(
        ok({ enabled: false, stopped: false, role: 'OWNER', candidates: [] })
      ),
    dismissCandidate: vi.fn().mockResolvedValue(ok(null)),
    ...over,
  };
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper() });

afterEach(cleanup);

describe('VendorsContent', () => {
  it('a user without an active team sees "no team" and nothing is loaded for a team', async () => {
    const api = makeApi({ listTeams: vi.fn().mockResolvedValue(ok([])) });
    render(<VendorsContent api={api} />);
    expect(await screen.findByTestId('no-teams')).toHaveTextContent(
      /所属しているチームがありません/
    );
    expect(api.listInventory).not.toHaveBeenCalled();
    expect(screen.queryByTestId('vendor-add-form')).toBeNull();
  });

  it('retries after a partial failure', async () => {
    const api = makeApi({
      listIncidents: vi
        .fn()
        .mockResolvedValueOnce(fail)
        .mockResolvedValue(
          ok({ incidents: [incident('i-1')], truncated: false })
        ),
    });
    render(<VendorsContent api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: '再試行' }));
    expect(await screen.findByTestId('incidents-list')).toHaveTextContent(
      'Incident i-1'
    );
    expect(api.listTeams).toHaveBeenCalledTimes(1);
    expect(api.listIncidents).toHaveBeenCalledTimes(2);
  });

  it('switching teams loads that team and drops the previous error', async () => {
    const api = makeApi({
      addVendor: vi.fn().mockResolvedValue(fail),
    });
    render(<VendorsContent api={api} />);
    await screen.findByTestId('inventory-list');
    fireEvent.change(screen.getByLabelText('ベンダーを追加'), {
      target: { value: 'v-2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '追加' }));
    expect(await screen.findByText(/追加できませんでした/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('チーム'), {
      target: { value: 't-2' },
    });
    await waitFor(() =>
      expect(api.listInventory).toHaveBeenLastCalledWith(
        't-2',
        expect.anything()
      )
    );
    await screen.findByTestId('inventory-list');
    expect(screen.queryByText(/追加できませんでした/)).toBeNull();
  });

  it('reloads after an add, a remove and an acknowledge', async () => {
    const api = makeApi();
    render(<VendorsContent api={api} />);
    await screen.findByTestId('inventory-list');
    expect(api.listInventory).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('ベンダーを追加'), {
      target: { value: 'v-2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '追加' }));
    await waitFor(() =>
      expect(api.addVendor).toHaveBeenCalledWith('t-1', 'v-2')
    );
    await waitFor(() => expect(api.listInventory).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole('button', { name: /外す/ }));
    await waitFor(() =>
      expect(api.removeVendor).toHaveBeenCalledWith('t-1', 'v-1')
    );
    await waitFor(() => expect(api.listInventory).toHaveBeenCalledTimes(3));

    fireEvent.click(
      screen.getAllByRole('button', { name: /確認済みにする/ })[0]!
    );
    await waitFor(() =>
      expect(api.acknowledge).toHaveBeenCalledWith('t-1', 'n-i-1')
    );
    await waitFor(() => expect(api.listIncidents).toHaveBeenCalledTimes(4));
  });

  describe('link target (?team= and ?incident=)', () => {
    it('selects the named team and focuses the incident', async () => {
      const api = makeApi();
      render(
        <VendorsContent api={api} preferredTeamId="t-2" focusIncidentId="i-2" />
      );
      await screen.findByTestId('incidents-list');
      expect(api.listInventory).toHaveBeenCalledWith('t-2', expect.anything());
      await waitFor(() =>
        expect(document.activeElement?.id).toBe('incident-i-2')
      );
    });

    it('ignores a team the user is not in and an incident that is not listed', async () => {
      const api = makeApi();
      render(
        <VendorsContent
          api={api}
          preferredTeamId="other-team"
          focusIncidentId="no-such"
        />
      );
      await screen.findByTestId('incidents-list');
      expect(api.listInventory).toHaveBeenCalledWith('t-1', expect.anything());
      expect(document.activeElement).toBe(document.body);
    });

    it('a team that is not the named one does not take the incident focus', async () => {
      const api = makeApi();
      render(
        <VendorsContent
          api={api}
          preferredTeamId="other"
          focusIncidentId="i-1"
        />
      );
      await screen.findByTestId('incidents-list');
      expect(document.activeElement).toBe(document.body);
    });
  });
});
