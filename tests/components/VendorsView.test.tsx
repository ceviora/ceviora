/**
 * Vendors screen: add / remove only for team OWNER / ADMIN; incidents tell confirmed from suspected and show the revoke
 * steps; text from outside is rendered as text; only https URLs become links; acknowledging updates through the callback.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import VendorsView, {
  type VendorsViewProps,
} from '@/app/dashboard/vendors/VendorsView';
import { linkHref } from '@/app/dashboard/vendors/model';
import type { IncidentItem, VendorItem } from '@/app/dashboard/vendors/model';

const vendor = (over: Partial<VendorItem> = {}): VendorItem => ({
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme Cloud',
  aliases: [],
  domains: ['acme.example'],
  revokePlaybook: [
    { text: 'Rotate the API keys', url: 'https://acme.example/keys' },
    { text: 'Revoke the OAuth grants' },
  ],
  ...over,
});

const incident = (over: Partial<IncidentItem> = {}): IncidentItem => ({
  id: 'i-1',
  title: 'Key leak',
  sourceUrl: 'https://acme.example/incident',
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor: vendor(),
  notice: { id: 'n-1', notifiedAt: null, acknowledgedAt: null },
  ...over,
});

function view(over: Partial<VendorsViewProps> = {}) {
  const props: VendorsViewProps = {
    state: 'ready',
    teams: [{ id: 't-1', name: 'Platform' }],
    teamId: 't-1',
    onTeamChange: vi.fn(),
    role: 'OWNER',
    inventory: [{ vendor: vendor(), addedAt: '2026-11-01T00:00:00.000Z' }],
    catalog: [
      vendor(),
      vendor({ id: 'v-2', slug: 'zeta', displayName: 'Zeta' }),
    ],
    incidents: [incident()],
    onAdd: vi.fn().mockResolvedValue(true),
    onRemove: vi.fn().mockResolvedValue(true),
    onAcknowledge: vi.fn().mockResolvedValue(true),
    candidates: {
      kind: 'ready',
      data: { enabled: false, stopped: false, role: 'OWNER', candidates: [] },
    },
    onDismissCandidate: vi.fn().mockResolvedValue(true),
    ...over,
  };
  return { props, ...render(<VendorsView {...props} />) };
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper() });

afterEach(cleanup);

describe('VendorsView', () => {
  it('has exactly one h1', () => {
    view();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  describe.each(['OWNER', 'ADMIN'] as const)('as %s', role => {
    it('can add and remove', async () => {
      const { props } = view({ role });
      fireEvent.change(screen.getByLabelText('ベンダーを追加'), {
        target: { value: 'v-2' },
      });
      fireEvent.click(screen.getByRole('button', { name: '追加' }));
      await waitFor(() => expect(props.onAdd).toHaveBeenCalledWith('v-2'));
      // a vendor the team already has is not offered again
      expect(
        within(screen.getByLabelText('ベンダーを追加')).queryByRole('option', {
          name: 'Acme Cloud',
        })
      ).toBeNull();
      // The buttons stay disabled while the add is in flight; clicking before they come back is ignored.
      const remove = screen.getByRole('button', { name: /外す/ });
      await waitFor(() => expect(remove).toBeEnabled());
      fireEvent.click(remove);
      await waitFor(() => expect(props.onRemove).toHaveBeenCalledWith('v-1'));
    });
  });

  describe.each(['MEMBER', 'VIEWER', null] as const)('as %s', role => {
    it('does not see add or remove', () => {
      view({ role });
      expect(screen.queryByTestId('vendor-add-form')).toBeNull();
      expect(screen.queryByRole('button', { name: /追加/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /外す/ })).toBeNull();
      // but still reads the inventory and the incidents
      expect(screen.getByTestId('inventory-list')).toHaveTextContent(
        'Acme Cloud'
      );
      expect(screen.getByTestId('incidents-list')).toBeInTheDocument();
    });
  });

  it('tells a member without the right how to get a vendor added', () => {
    view({ role: 'MEMBER', inventory: [] });
    expect(screen.getByTestId('inventory-empty')).toHaveTextContent(
      /オーナーまたは管理者/
    );
  });

  it('a failed add says so and keeps the form', async () => {
    view({ onAdd: vi.fn().mockResolvedValue(false) });
    fireEvent.change(screen.getByLabelText('ベンダーを追加'), {
      target: { value: 'v-2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '追加' }));
    expect(await screen.findByText(/追加できませんでした/)).toBeInTheDocument();
  });

  it('a chosen vendor that can no longer be added is dropped from the form', () => {
    const { props, rerender } = view();
    fireEvent.change(screen.getByLabelText('ベンダーを追加'), {
      target: { value: 'v-2' },
    });
    expect(screen.getByRole('button', { name: '追加' })).toBeEnabled();
    // the lists reload and v-2 is now in the inventory
    rerender(
      <VendorsView
        {...props}
        inventory={[
          ...props.inventory,
          {
            vendor: vendor({ id: 'v-2', slug: 'zeta' }),
            addedAt: '2026-11-02',
          },
        ]}
      />
    );
    expect(screen.getByLabelText('ベンダーを追加')).toHaveValue('');
    expect(screen.getByRole('button', { name: '追加' })).toBeDisabled();
  });

  it('shows the team picker only with more than one team', () => {
    view();
    expect(screen.queryByLabelText('チーム')).toBeNull();
    cleanup();
    const { props } = view({
      teams: [
        { id: 't-1', name: 'Platform' },
        { id: 't-2', name: 'Data' },
      ],
    });
    fireEvent.change(screen.getByLabelText('チーム'), {
      target: { value: 't-2' },
    });
    expect(props.onTeamChange).toHaveBeenCalledWith('t-2');
  });

  it('loading and error states', () => {
    view({ state: 'loading' });
    expect(screen.getByTestId('vendors-loading')).toBeInTheDocument();
    cleanup();
    const onRetry = vi.fn();
    view({ state: 'error', onRetry });
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe('incidents', () => {
  it('distinguishes confirmed from suspected by text, and shows the revoke steps', () => {
    view({
      incidents: [
        incident(),
        incident({ id: 'i-2', confidence: 'suspected', title: 'Rumour' }),
      ],
    });
    const badges = screen.getAllByTestId('incident-confidence');
    expect(badges.map(b => b.textContent)).toEqual(['確認済み', '疑い']);
    const steps = screen.getAllByText('Rotate the API keys');
    expect(steps).toHaveLength(2);
    expect(
      screen.getAllByRole('heading', { name: '認証情報の無効化の手順' })
    ).toHaveLength(2);
  });

  it('renders a title and a step as text, never as HTML', () => {
    const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const { container } = view({
      incidents: [
        incident({
          title: payload,
          vendor: vendor({
            revokePlaybook: [{ text: `**bold** ${payload}` }],
          }),
        }),
      ],
    });
    expect(screen.getByRole('heading', { name: payload })).toBeInTheDocument();
    expect(screen.getByText(`**bold** ${payload}`)).toBeInTheDocument();
    expect(container.querySelector('img, script')).toBeNull();
  });

  it('links an https source with rel noopener noreferrer', () => {
    view();
    const link = screen.getByRole('link', { name: /出典を開く/ });
    expect(link).toHaveAttribute('href', 'https://acme.example/incident');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'http://acme.example/incident',
    'https://user:pw@acme.example/incident',
    'vbscript:x',
    null,
  ])('does not turn %s into a link', source => {
    view({
      incidents: [
        incident({
          sourceUrl: source,
          vendor: vendor({
            revokePlaybook: [{ text: 'Rotate', url: source ?? undefined }],
          }),
        }),
      ],
    });
    expect(screen.queryByRole('link')).toBeNull();
    // the step text is still shown
    expect(screen.getByText('Rotate')).toBeInTheDocument();
  });

  it('linkHref is the check used at render time', () => {
    expect(linkHref('https://a.example/x')).toBe('https://a.example/x');
    expect(linkHref('javascript:alert(1)')).toBeNull();
    expect(linkHref(undefined)).toBeNull();
  });

  it('acknowledging calls back with the notice id; an acknowledged one has no button', async () => {
    const { props } = view();
    fireEvent.click(screen.getByRole('button', { name: /確認済みにする/ }));
    await waitFor(() =>
      expect(props.onAcknowledge).toHaveBeenCalledWith('n-1')
    );
    cleanup();
    view({
      incidents: [
        incident({
          notice: {
            id: 'n-1',
            notifiedAt: null,
            acknowledgedAt: '2026-11-02T00:00:00.000Z',
          },
        }),
      ],
    });
    expect(screen.queryByRole('button', { name: /確認済みにする/ })).toBeNull();
    expect(screen.getByTestId('incident-acknowledged')).toBeInTheDocument();
  });

  it('an incident without a notice has no acknowledge button', () => {
    view({ incidents: [incident({ notice: null })] });
    expect(screen.queryByRole('button', { name: /確認済みにする/ })).toBeNull();
  });

  it('a failed acknowledge says so', async () => {
    view({ onAcknowledge: vi.fn().mockResolvedValue(false) });
    fireEvent.click(screen.getByRole('button', { name: /確認済みにする/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /更新できません/
    );
  });

  it('empty state', () => {
    view({ incidents: [] });
    expect(screen.getByTestId('incidents-empty')).toBeInTheDocument();
  });
});
