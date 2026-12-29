/**
 * The lockfile detail on the GitHub connection screen (ADR-0026 section 11): the model reads the field with closed sets,
 * and the row never says more than it knows: no reason is tied to a name, an unknown value is a count or a sentence,
 * and a row that does not know says nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { connection, repo } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import ConnectionCard from '@/app/dashboard/settings/github/ConnectionCard';
import {
  readConnections,
  readLockfileDetailItem,
  type RepositoryItem,
} from '@/app/dashboard/settings/github/model';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const detail = (
  over: Partial<RepositoryItem['lockfile']> = {}
): RepositoryItem['lockfile'] => ({
  checked: null,
  checkedUnknown: false,
  unchecked: [],
  uncheckedKnown: false,
  unknownCount: 0,
  reasons: [],
  ...over,
});

const show = (
  syncStatus: string,
  lockfile: unknown,
  locale: 'ja' | 'en' = 'ja'
) => {
  render(
    <ConnectionCard
      connection={connection({
        repositories: [
          repo({ syncStatus, lockfile } as Partial<RepositoryItem>),
        ],
      })}
      busyRepos={new Set()}
      onToggle={vi.fn()}
      onWorkflowScan={vi.fn()}
    />,
    { wrapper: i18nWrapper(locale) }
  );
  return screen.queryByTestId('lockfile-detail');
};
const ja = github.ja.lockfile;
const en = github.en.lockfile;

describe('readLockfileDetailItem', () => {
  it.each([undefined, null, 'x', 3, [], {}, { uncheckedKnown: 'yes' }])(
    'a missing or malformed field (%j) is not known and never throws',
    raw => {
      expect(readLockfileDetailItem(raw)).toEqual(detail());
    }
  );

  it('drops names outside the table (counted), reasons outside the set become unknown', () => {
    const read = readLockfileDetailItem({
      checked: 'uv.lock',
      checkedUnknown: false,
      unchecked: ['yarn.lock', 'yarn.lock', 'mine.lock', 4],
      uncheckedKnown: true,
      unknownCount: 1,
      reasons: ['ecosystem-off', 'ecosystem-off', 'new-thing', 5],
    });
    expect(read).toEqual({
      checked: 'uv.lock',
      checkedUnknown: false,
      unchecked: ['yarn.lock'],
      uncheckedKnown: true,
      unknownCount: 3,
      reasons: ['ecosystem-off', 'unknown'],
    });
  });

  it('a checked name the App does not read is "unknown", never a name', () => {
    expect(
      readLockfileDetailItem({
        ...detail(),
        uncheckedKnown: true,
        checked: 'bun.lock',
      })
    ).toMatchObject({
      checked: null,
      checkedUnknown: true,
    });
  });

  it('one malformed repository does not fail the list, the others keep their field', () => {
    const base = connection();
    const items = readConnections({
      installations: [
        {
          ...base,
          repositories: [
            { ...base.repositories[0], lockfile: 'garbage' },
            {
              ...base.repositories[0],
              id: 'r-2',
              lockfile: detail({ uncheckedKnown: true, unchecked: ['go.sum'] }),
            },
          ],
        },
      ],
    });
    expect(
      items?.[0]?.repositories.map(r => r.lockfile.uncheckedKnown)
    ).toEqual([false, true]);
  });
});

describe('the lockfile detail of a repository row', () => {
  it('ok: the checked name, the unchecked names in stored order, the base sentence', () => {
    const el = show(
      'ok',
      detail({
        checked: 'pnpm-lock.yaml',
        uncheckedKnown: true,
        unchecked: ['uv.lock', 'Cargo.lock'],
      })
    )!;
    expect(el.textContent).toContain(`${ja.checkedLabel}: pnpm-lock.yaml`);
    expect(el.textContent).toContain(
      `${ja.uncheckedLabel}: uv.lock, Cargo.lock`
    );
    expect(el.textContent).toContain(ja.baseOk);
    expect(
      screen.getByTestId('lockfile-checked').querySelector('span')?.className
    ).toContain('font-mono');
  });

  it('ok with match-limited: a warning line with an icon and a word; the ok badge does not change', () => {
    const el = show(
      'ok',
      detail({ checked: 'uv.lock', reasons: ['match-limited'] })
    )!;
    const line = screen.getByTestId('lockfile-limited');
    expect(line.textContent).toContain(ja.matchLimitedWord);
    expect(line.textContent).toContain(ja.matchLimited);
    expect(line.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(el.textContent).not.toContain(ja.baseOk);
    expect(screen.getByTestId('sync-status').getAttribute('data-status')).toBe(
      'ok'
    );
  });

  it('unsupported-lockfile without a reason: the generic sentence', () => {
    const el = show(
      'unsupported-lockfile',
      detail({ uncheckedKnown: true, unchecked: ['yarn.lock'] })
    )!;
    expect(el.textContent).toContain(ja.baseUnsupported);
    expect(el.textContent).not.toContain(ja.reasonOff);
    expect(el.textContent).not.toContain(ja.reasonMismatch);
  });

  it('unsupported-lockfile with both reasons: both row-level sentences, not tied to a name', () => {
    const el = show(
      'unsupported-lockfile',
      detail({
        uncheckedKnown: true,
        unchecked: ['uv.lock', 'Cargo.lock'],
        reasons: ['ecosystem-off', 'ecosystem-mismatch'],
      })
    )!;
    const base = screen.getByTestId('lockfile-base').textContent!;
    expect(base).toContain(ja.baseUnsupportedWithReason);
    expect(base).toContain(ja.reasonOff);
    expect(base).toContain(ja.reasonMismatch);
    expect(base).not.toContain('uv.lock');
    expect(el.textContent).not.toContain(ja.baseUnsupported);
  });

  it('an unknown reason is always shown, with its sentence and never its value', () => {
    const el = show(
      'unsupported-lockfile',
      detail({
        uncheckedKnown: true,
        unchecked: ['go.sum'],
        reasons: ['unknown'],
      })
    )!;
    expect(screen.getByTestId('lockfile-unknown-reason').textContent).toContain(
      ja.reasonUnknown
    );
    expect(el.textContent).not.toContain('undefined');
  });

  it('unknownCount: one line with the count', () => {
    show(
      'unsupported-lockfile',
      detail({ uncheckedKnown: true, unchecked: ['go.sum'], unknownCount: 2 })
    );
    expect(screen.getByTestId('lockfile-unnamed').textContent).toBe(
      ja.unnamed.replace('{count}', '2')
    );
  });

  it('a checked name this version does not know: the sentence, no name', () => {
    const el = show('ok', { ...detail(), checkedUnknown: true })!;
    expect(el.textContent).toBe(ja.checkedUnknown);
  });

  it.each([
    ['ok', detail()],
    ['ok', detail({ uncheckedKnown: false, unchecked: ['uv.lock'] })],
    [
      'error',
      detail({
        checked: 'uv.lock',
        uncheckedKnown: true,
        unchecked: ['uv.lock'],
      }),
    ],
    ['pending', undefined],
    ['ok', 'garbage'],
    ['no-lockfile', detail({ uncheckedKnown: true })],
    ['ok', detail({ uncheckedKnown: true, checked: null })],
  ])(
    '%s with nothing to say renders nothing (never "none")',
    (status, lockfile) => {
      expect(show(status, lockfile)).toBeNull();
    }
  );

  it('never renders a raw value that the table does not know', () => {
    const el = show('unsupported-lockfile', {
      checked: 'weird-private.lock',
      checkedUnknown: false,
      unchecked: ['internal-secret.lock', 'go.sum'],
      uncheckedKnown: true,
      unknownCount: 0,
      reasons: ['leaked-reason'],
    })!;
    expect(el.textContent).not.toMatch(
      /weird-private|internal-secret|leaked-reason/
    );
    expect(el.textContent).toContain('go.sum');
  });

  it('the English text has the same form', () => {
    const el = show(
      'unsupported-lockfile',
      detail({
        uncheckedKnown: true,
        unchecked: ['uv.lock'],
        reasons: ['ecosystem-off'],
      }),
      'en'
    )!;
    expect(el.textContent).toContain(en.uncheckedLabel);
    expect(el.textContent).toContain(en.baseUnsupportedWithReason);
    expect(el.textContent).toContain(en.reasonOff);
  });

  it('ja and en have the same keys', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ja).sort());
  });
});
