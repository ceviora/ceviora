/**
 * The lockfile detail keeps every limit the row knows (ADR-0026 section 11): the match limit is said also when the
 * checked name cannot be shown, the unsupported base sentence never claims that every listed lockfile has that cause,
 * and the sentences are joined the way each language writes them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { connection, repo } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import ConnectionCard from '@/app/dashboard/settings/github/ConnectionCard';
import type { RepositoryItem } from '@/app/dashboard/settings/github/model';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const show = (
  syncStatus: string,
  lockfile: Record<string, unknown>,
  locale: 'ja' | 'en' = 'ja'
) => {
  render(
    <ConnectionCard
      connection={connection({
        repositories: [
          repo({
            syncStatus,
            lockfile: {
              checked: null,
              checkedUnknown: false,
              unchecked: [],
              uncheckedKnown: false,
              unknownCount: 0,
              reasons: [],
              ...lockfile,
            },
          } as Partial<RepositoryItem>),
        ],
      })}
      busyRepos={new Set()}
      onToggle={vi.fn()}
      onWorkflowScan={vi.fn()}
    />,
    { wrapper: i18nWrapper(locale) }
  );
};

describe('the match limit', () => {
  it('is said when the checked name cannot be shown', () => {
    show('ok', {
      checkedUnknown: true,
      uncheckedKnown: true,
      reasons: ['match-limited'],
    });
    expect(screen.getByTestId('lockfile-checked-unknown')).toBeTruthy();
    expect(screen.getByTestId('lockfile-limited').textContent).toContain(
      github.ja.lockfile.matchLimited
    );
  });

  it('is not said when nothing was checked', () => {
    show('ok', { uncheckedKnown: true, reasons: ['match-limited'] });
    expect(screen.queryByTestId('lockfile-limited')).toBeNull();
  });
});

describe('the unsupported base sentence', () => {
  it('does not claim one cause for every listed lockfile, in either language', () => {
    expect(github.ja.lockfile.baseUnsupported).toContain('など');
    expect(github.en.lockfile.baseUnsupported).toMatch(/^These include /);
    expect(github.en.lockfile.baseUnsupported).not.toMatch(/^These are /);
  });
});

describe('the gap between sentences', () => {
  const lockfile = {
    uncheckedKnown: true,
    unchecked: ['Cargo.lock'],
    reasons: ['ecosystem-off'],
  };

  it('is a space in English', () => {
    show('unsupported-lockfile', lockfile, 'en');
    const en = github.en.lockfile;
    expect(screen.getByTestId('lockfile-base').textContent).toBe(
      `${en.baseUnsupportedWithReason} ${en.reasonOff}`
    );
  });

  it('is nothing in Japanese', () => {
    show('unsupported-lockfile', lockfile, 'ja');
    const ja = github.ja.lockfile;
    expect(screen.getByTestId('lockfile-base').textContent).toBe(
      `${ja.baseUnsupportedWithReason}${ja.reasonOff}`
    );
  });
});
