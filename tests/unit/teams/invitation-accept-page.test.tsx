// @vitest-environment node
/**
 * The page the invitation email links to: opening it (a GET, which a mail scanner also does) never accepts or declines;
 * it needs a session (back to the link through the login); the team and the role are shown to the invited account only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { getMessages } from '@/app/lib/i18n/messages';

const state = vi.hoisted(() => ({
  cookies: {} as Record<string, string>,
  resolve: vi.fn(),
  preview: vi.fn(),
  respond: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name in state.cookies ? { name, value: state.cookies[name] } : undefined,
    getAll: () => [],
  }),
}));
vi.mock('@/app/lib/i18n/server', () => ({
  getServerMessages: async () => ({ locale: 'ja', m: getMessages('ja') }),
}));
vi.mock('@/app/api/_lib/auth/session-cookie', () => ({
  readSessionCookie: (
    store: { get: (n: string) => { value: string } | undefined },
    name: string
  ) => store.get(name)?.value,
}));
vi.mock('@/app/api/_lib/auth/user-resolution', () => ({
  resolveUserFromToken: (...args: unknown[]) => state.resolve(...args),
}));
vi.mock('@/app/lib/teams/invitation-response', () => ({
  previewInvitation: (...args: unknown[]) => state.preview(...args),
  respondToInvitation: (...args: unknown[]) => state.respond(...args),
}));
vi.mock('@/app/components/brand/BrandLockup', () => ({
  BrandLockup: () => null,
}));
vi.mock('@/app/components/navigation/LanguageSwitch', () => ({
  LanguageSwitch: () => null,
}));
vi.mock('@/app/teams/accept-invitation/InvitationActions', () => ({
  InvitationActions: ({
    teamName,
    mode = 'ready',
  }: {
    teamName: string;
    mode?: string;
  }) => (mode === 'ready' ? `[actions:${teamName}]` : `[mode:${mode}]`),
}));
vi.mock('@/app/teams/accept-invitation/SessionRenewer', () => ({
  SessionRenewer: () => '[renewer]',
}));

const { default: Page } = await import('@/app/teams/accept-invitation/page');

const render = async (query: Record<string, string | string[] | undefined>) =>
  renderToStaticMarkup(await Page({ searchParams: Promise.resolve(query) }));

beforeEach(() => {
  vi.clearAllMocks();
  state.cookies = { access_token: 'good' };
  state.resolve.mockResolvedValue({ ok: true, user: { id: 'u1' } });
  state.preview.mockResolvedValue({
    kind: 'ready',
    teamName: 'Team Red',
    role: 'VIEWER',
    expiresAt: new Date('2030-01-01T20:00:00Z'),
  });
});

describe('invitation page', () => {
  it('shows the team and the role to the invited account, and changes nothing', async () => {
    const html = await render({ token: 'tok' });
    expect(html).toContain('Team Red');
    expect(html).toContain('閲覧者');
    // 20:00 UTC is already the next day in Asia/Tokyo: the date is shown in UTC, whatever the server's zone is
    expect(html).toContain('2030/01/01');
    expect(html).toContain('20:00');
    expect(html).not.toContain('2030/01/02');
    expect(html).toContain('UTC');
    expect(html).toContain('[actions:Team Red]');
    expect(state.preview).toHaveBeenCalledWith('tok', 'u1');
    expect(state.respond).not.toHaveBeenCalled();
  });

  it('never accepts or declines on its own, whatever the query holds', async () => {
    await render({
      token: 'tok',
      accept: '1',
      action: 'accept',
      decline: 'true',
    });
    await render({ token: ['a', 'b'] });
    await render({});
    expect(state.respond).not.toHaveBeenCalled();
  });

  it.each([
    ['no cookie at all', {}, { ok: false, reason: 'missing' }],
    [
      'an expired access token',
      { access_token: 'old' },
      { ok: false, reason: 'invalid-token' },
    ],
  ])(
    'with %s renders the session renewer (which renews or goes to the login with the way back), never the invitation',
    async (_label, cookies, resolution) => {
      state.cookies = cookies;
      state.resolve.mockResolvedValue(resolution);
      const html = await render({ token: 'tok' });
      expect(html).toContain('[renewer]');
      expect(html).not.toContain('Team Red');
      expect(state.preview).not.toHaveBeenCalled();
      expect(state.respond).not.toHaveBeenCalled();
    }
  );

  it('shows the same neutral text for every unusable invitation and no team name', async () => {
    state.preview.mockResolvedValue({ kind: 'not-found' });
    const html = await render({ token: 'tok' });
    expect(html).toContain(getMessages('ja').invitation.unusable);
    expect(html).not.toContain('Team Red');
    expect(html).not.toContain('[actions');
    expect(html).toContain('[mode:unusable]');
    // a missing or repeated token is the same page, without asking the database
    expect(await render({})).toContain(getMessages('ja').invitation.unusable);
    expect(state.preview).toHaveBeenCalledTimes(1);
  });

  it('tells the invited account that its email is not verified', async () => {
    state.preview.mockResolvedValue({ kind: 'email-unverified' });
    const html = await render({ token: 'tok' });
    expect(html).toContain(getMessages('ja').invitation.unverified);
    expect(html).not.toContain('[actions');
    expect(html).toContain('[mode:unverified]');
  });
});

describe('invitation page: the actions are remounted when the state changes', () => {
  const find = (
    node: unknown,
    type: unknown
  ): Array<{ key: unknown; props: Record<string, unknown> }> => {
    if (!node || typeof node !== 'object') return [];
    const el = node as {
      type?: unknown;
      key?: unknown;
      props?: { children?: unknown };
    };
    const own = el.type === type ? [el as never] : [];
    const kids = el.props?.children;
    return [
      ...own,
      ...(Array.isArray(kids) ? kids : [kids]).flatMap(k => find(k, type)),
    ];
  };

  it('the ready and the unusable states use different keys, so a re-render does not keep "joined" state', async () => {
    const { InvitationActions } =
      await import('@/app/teams/accept-invitation/InvitationActions');
    const keyOf = async (preview: unknown) => {
      state.preview.mockResolvedValue(preview);
      const tree = await Page({
        searchParams: Promise.resolve({ token: 'tok' }),
      });
      const found = find(tree, InvitationActions);
      expect(found).toHaveLength(1);
      return found[0]!.key;
    };
    const ready = await keyOf({
      kind: 'ready',
      teamName: 'T',
      role: 'VIEWER',
      expiresAt: new Date(),
    });
    const unusable = await keyOf({ kind: 'not-found' });
    const unverified = await keyOf({ kind: 'email-unverified' });
    expect(new Set([ready, unusable, unverified]).size).toBe(3);
  });
});
