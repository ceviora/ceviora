/**
 * The vendors screen tells why an action failed: 401 sign in again, 403 / 404 the permission (or the target) is gone,
 * 429 wait; any other failure keeps the "try again" text. Same split as the projects screens.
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
import VendorsView, {
  type VendorsViewProps,
} from '@/app/dashboard/vendors/VendorsView';
import type { IncidentItem, VendorItem } from '@/app/dashboard/vendors/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const vendor = (over: Partial<VendorItem> = {}): VendorItem => ({
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme Cloud',
  aliases: [],
  domains: ['acme.example'],
  revokePlaybook: [],
  ...over,
});

const incident: IncidentItem = {
  id: 'i-1',
  title: 'Key leak',
  sourceUrl: 'https://acme.example/incident',
  publishedAt: '2026-11-01T00:00:00.000Z',
  confidence: 'confirmed',
  vendor: vendor(),
  notice: { id: 'n-1', notifiedAt: null, acknowledgedAt: null },
};

const fail = (status: number) => ({ ok: false, status });

function view(
  over: Partial<VendorsViewProps> = {},
  locale: 'ja' | 'en' = 'ja'
) {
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
    incidents: [incident],
    onAdd: vi.fn().mockResolvedValue(true),
    onRemove: vi.fn().mockResolvedValue(true),
    onAcknowledge: vi.fn().mockResolvedValue(true),
    candidates: {
      kind: 'ready',
      data: {
        enabled: true,
        stopped: false,
        role: 'OWNER',
        candidates: [
          {
            vendor: vendor({ id: 'v-3', slug: 'cand', displayName: 'Cand' }),
            evidenceChangedAt: '2026-11-01T00:00:00.000Z',
            weak: false,
            repositoryCount: 0,
            repositories: [],
          },
        ],
      },
    } as never,
    onDismissCandidate: vi.fn().mockResolvedValue(true),
    ...over,
  };
  rtlRender(<VendorsView {...props} />, { wrapper: i18nWrapper(locale) });
  return props;
}

const remove = () =>
  fireEvent.click(screen.getByRole('button', { name: /^外す/ }));

const CASES: [number, string][] = [
  [401, 'ログインの状態を確かめられませんでした'],
  [403, '権限が変わった'],
  [404, '権限が変わった'],
  [429, '時間を置いて'],
  [500, 'もう一度お試しください'],
];

describe('vendor action failures', () => {
  it.each(CASES)(
    'remove failing with %i says the matching text',
    async (status, text) => {
      view({ onRemove: vi.fn().mockResolvedValue(fail(status)) });
      remove();
      await waitFor(() =>
        expect(screen.getAllByRole('status')[0]!.textContent).toContain(text)
      );
    }
  );

  it.each(CASES)(
    'add failing with %i says the matching text',
    async (status, text) => {
      view({ onAdd: vi.fn().mockResolvedValue(fail(status)) });
      fireEvent.change(screen.getByRole('combobox'), {
        target: { value: 'v-2' },
      });
      fireEvent.click(screen.getByRole('button', { name: /^追加$/ }));
      await waitFor(() =>
        expect(screen.getAllByRole('status')[0]!.textContent).toContain(text)
      );
    }
  );

  it.each(CASES)(
    'acknowledge failing with %i says the matching text',
    async (status, text) => {
      view({ onAcknowledge: vi.fn().mockResolvedValue(fail(status)) });
      fireEvent.click(screen.getByRole('button', { name: /確認済みにする/ }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain(text);
    }
  );

  it.each(CASES)(
    'adding a candidate failing with %i says the matching text',
    async (status, text) => {
      view({ onAdd: vi.fn().mockResolvedValue(fail(status)) });
      const list = screen.getByTestId('candidates-list');
      fireEvent.click(list.querySelector('button')!);
      await waitFor(() =>
        expect(list.parentElement!.textContent).toContain(text)
      );
    }
  );

  it('dismissing a candidate failing with 429 says to wait', async () => {
    view({ onDismissCandidate: vi.fn().mockResolvedValue(fail(429)) });
    const list = screen.getByTestId('candidates-list');
    fireEvent.click(list.querySelectorAll('button')[1]!);
    await waitFor(() =>
      expect(list.parentElement!.textContent).toContain('時間を置いて')
    );
  });

  it('says it in English', async () => {
    view({ onRemove: vi.fn().mockResolvedValue(fail(401)) }, 'en');
    fireEvent.click(screen.getByRole('button', { name: /^Remove/ }));
    await waitFor(() =>
      expect(screen.getAllByRole('status')[0]!.textContent).toContain(
        'Could not confirm that you are signed in'
      )
    );
  });

  it('a boolean false keeps the generic text', async () => {
    view({ onRemove: vi.fn().mockResolvedValue(false) });
    remove();
    await waitFor(() =>
      expect(screen.getAllByRole('status')[0]!.textContent).toContain(
        'もう一度お試しください'
      )
    );
  });
});
