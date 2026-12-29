/**
 * The not-authorized message tells an organization Owner to approve the new permission and then press the fallback
 * button "Connect an account that already has the App". That button lives inside the folded "if it does not work"
 * part, so the part must open by itself for this result, or the button the message names stays hidden.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { connection } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import GithubView, {
  type GithubViewProps,
} from '@/app/dashboard/settings/github/GithubView';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

function show(result: GithubViewProps['result']) {
  const props: GithubViewProps = {
    state: 'ready',
    teams: [{ id: 't-1', name: 'Platform' }],
    teamId: 't-1',
    onTeamChange: vi.fn(),
    onRetry: vi.fn(),
    role: 'OWNER',
    connections: [connection()],
    result,
    connectedLogin: null,
    onDismissResult: vi.fn(),
    starting: false,
    notConfigured: false,
    startError: null,
    onConnect: vi.fn(),
    busyRepos: new Set(),
    toggleError: null,
    onToggle: vi.fn(),
    refreshing: false,
    onRefresh: vi.fn(),
    onWorkflowScan: vi.fn(),
    busyScans: new Set(),
    scanErrors: new Map(),
  };
  render(<GithubView {...props} />, { wrapper: i18nWrapper() });
}

describe('not-authorized opens the part with the button its message names', () => {
  it('opens "if it does not work" and shows that button inside it', () => {
    show('not-authorized');
    const trouble = screen.getByTestId('guide-trouble');
    expect(trouble).toHaveAttribute('open');
    expect(
      within(trouble).getByRole('button', { name: github.ja.connectInstalled })
    ).toBeVisible();
  });
});
