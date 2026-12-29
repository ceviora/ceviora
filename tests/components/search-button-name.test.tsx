/**
 * #392 CRO-1: the shortcut is told once, by aria-keyshortcuts; the visible ⌘K hint is hidden from the name, so the
 * button's name is exactly the visible label.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchButton } from '@/app/dashboard/SearchButton';
import { getMessages } from '@/app/lib/i18n/messages';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
afterEach(cleanup);

describe('the search button name', () => {
  it.each(['ja', 'en'] as const)(
    'is exactly the visible label (%s)',
    locale => {
      render(<SearchButton onOpen={() => {}} />, {
        wrapper: i18nWrapper(locale),
      });
      const label = getMessages(locale).nav.search;
      const button = screen.getByRole('button', { name: label });
      expect(button.querySelector('kbd')?.getAttribute('aria-hidden')).toBe(
        'true'
      );
      expect(button.getAttribute('aria-keyshortcuts')).toBe('Meta+K Control+K');
    }
  );
});
