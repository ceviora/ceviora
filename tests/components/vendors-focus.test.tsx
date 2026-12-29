/**
 * The vendors screen keeps the keyboard focus while a request is out and says a failure with an alert (WCAG 2.4.3,
 * 3.3.1): acknowledge, add / dismiss a candidate, add / remove a vendor.
 */
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import VendorsView, {
  type VendorsViewProps,
} from '@/app/dashboard/vendors/VendorsView';
import IncidentsPanel from '@/app/dashboard/vendors/IncidentsPanel';
import type { IncidentItem, VendorItem } from '@/app/dashboard/vendors/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}

const vendor = (over: Partial<VendorItem> = {}): VendorItem => ({
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme Cloud',
  aliases: [],
  domains: ['acme.example'],
  revokePlaybook: [],
  ...over,
});

const incident = (): IncidentItem => ({
  id: 'i-1',
  title: 'Key leak',
  sourceUrl: 'https://acme.example/incident',
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor: vendor(),
  notice: { id: 'n-1', notifiedAt: null, acknowledgedAt: null },
});

const candidate = {
  vendor: { id: 'v-3', slug: 'gamma', displayName: 'Gamma' },
  evidenceChangedAt: '2026-11-02T00:00:00.000Z',
  weak: false,
  repositoryCount: 1,
  repositories: [
    {
      fullName: 'org/web',
      evidence: [{ kind: 'dependency', value: 'gamma-sdk', weak: false }],
    },
  ],
};

const withCandidates = (candidates: unknown[]) => ({
  kind: 'ready',
  data: { enabled: true, stopped: false, role: 'OWNER', candidates },
});

function view(over: Partial<VendorsViewProps> = {}) {
  const props = {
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
    incidents: [],
    onAdd: vi.fn().mockResolvedValue(true),
    onRemove: vi.fn().mockResolvedValue(true),
    onAcknowledge: vi.fn().mockResolvedValue(true),
    candidates: withCandidates([candidate]),
    onDismissCandidate: vi.fn().mockResolvedValue(true),
    ...over,
  } as VendorsViewProps;
  return { props, ...render(<VendorsView {...props} />) };
}

describe('IncidentsPanel acknowledge focus', () => {
  const ack = () => screen.getByRole('button', { name: /確認済みにする/ });

  it('the button keeps the focus while the request is out; a failure is an alert and the focus is on the button', async () => {
    const d = deferred<boolean>();
    const onAcknowledge = vi.fn().mockReturnValue(d.promise);
    render(
      <IncidentsPanel incidents={[incident()]} onAcknowledge={onAcknowledge} />
    );
    ack().focus();
    fireEvent.click(ack());
    await waitFor(() => expect(ack()).toHaveAttribute('aria-disabled', 'true'));
    expect(ack()).not.toBeDisabled();
    expect(document.activeElement).toBe(ack());
    fireEvent.click(ack());
    expect(onAcknowledge).toHaveBeenCalledTimes(1);
    d.resolve(false);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(ack()));
  });

  it('when the button is replaced by "acknowledged" the incident takes the focus', async () => {
    function Host() {
      const [done, setDone] = useState(false);
      const base = incident();
      const item = done
        ? {
            ...base,
            notice: {
              id: 'n-1',
              notifiedAt: null,
              acknowledgedAt: '2026-11-03T00:00:00.000Z',
            },
          }
        : base;
      return (
        <IncidentsPanel
          incidents={[item]}
          onAcknowledge={async () => {
            setDone(true);
            return true;
          }}
        />
      );
    }
    render(<Host />);
    ack().focus();
    fireEvent.click(ack());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.getElementById('incident-i-1')
      )
    );
  });
});

describe('CandidatesPanel focus', () => {
  const addCandidate = () =>
    screen.getByRole('button', { name: /^追加.*Gamma/ });
  const dismissCandidate = () =>
    screen.getByRole('button', { name: /^見送る.*Gamma/ });

  it('add keeps the focus while the request is out; a failure is an alert and the focus is on the button', async () => {
    const d = deferred<boolean>();
    const { props } = view({ onAdd: vi.fn().mockReturnValue(d.promise) });
    addCandidate().focus();
    fireEvent.click(addCandidate());
    await waitFor(() =>
      expect(addCandidate()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(addCandidate()).not.toBeDisabled();
    expect(dismissCandidate()).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(addCandidate());
    fireEvent.click(addCandidate());
    fireEvent.click(dismissCandidate());
    expect(props.onAdd).toHaveBeenCalledTimes(1);
    expect(props.onDismissCandidate).not.toHaveBeenCalled();
    d.resolve(false);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '追加できませんでした'
    );
    await waitFor(() => expect(document.activeElement).toBe(addCandidate()));
  });

  it('a failed dismiss is an alert and the focus stays on the button', async () => {
    view({ onDismissCandidate: vi.fn().mockResolvedValue(false) });
    dismissCandidate().focus();
    fireEvent.click(dismissCandidate());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '見送れませんでした'
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(dismissCandidate())
    );
  });

  it('when the candidate leaves the list the heading takes the focus', async () => {
    let rerenderView: (ui: React.ReactElement) => void = () => {};
    const onAdd = vi.fn(async () => {
      rerenderView(
        <VendorsView {...props} candidates={withCandidates([]) as never} />
      );
      return true;
    });
    const { props, rerender } = view({ onAdd });
    rerenderView = rerender;
    addCandidate().focus();
    fireEvent.click(addCandidate());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: /repo から見つかった候補/ })
      )
    );
  });
});

describe('VendorsView add and remove focus', () => {
  it('remove keeps the focus; a failure is an alert and the focus is back on the button', async () => {
    const d = deferred<boolean>();
    const { props } = view({
      candidates: withCandidates([]) as never,
      onRemove: vi.fn().mockReturnValue(d.promise),
    });
    const remove = () => screen.getByRole('button', { name: /^外す/ });
    remove().focus();
    fireEvent.click(remove());
    await waitFor(() =>
      expect(remove()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(remove()).not.toBeDisabled();
    expect(document.activeElement).toBe(remove());
    fireEvent.click(remove());
    expect(props.onRemove).toHaveBeenCalledTimes(1);
    d.resolve(false);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '外せませんでした'
    );
    await waitFor(() => expect(document.activeElement).toBe(remove()));
  });

  it('a failed add: the button keeps the focus, the submit is ignored while busy, and an alert says it', async () => {
    const d = deferred<boolean>();
    const { props } = view({
      candidates: withCandidates([]) as never,
      onAdd: vi.fn().mockReturnValue(d.promise),
    });
    fireEvent.change(screen.getByLabelText('ベンダーを追加'), {
      target: { value: 'v-2' },
    });
    const add = () => screen.getByRole('button', { name: '追加' });
    add().focus();
    fireEvent.click(add());
    await waitFor(() => expect(add()).toHaveAttribute('aria-disabled', 'true'));
    expect(add()).not.toBeDisabled();
    expect(document.activeElement).toBe(add());
    // a submit button that is aria-disabled still submits: the guard is in the handler
    fireEvent.click(add());
    expect(props.onAdd).toHaveBeenCalledTimes(1);
    d.resolve(false);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '追加できませんでした'
    );
    await waitFor(() => expect(document.activeElement).toBe(add()));
  });

  it('after a successful add the chosen vendor is gone and the select takes the focus', async () => {
    view({
      candidates: withCandidates([]) as never,
      onAdd: vi.fn().mockResolvedValue(true),
    });
    fireEvent.change(screen.getByLabelText('ベンダーを追加'), {
      target: { value: 'v-2' },
    });
    const add = screen.getByRole('button', { name: '追加' });
    add.focus();
    fireEvent.click(add);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByLabelText('ベンダーを追加')
      )
    );
  });
});
