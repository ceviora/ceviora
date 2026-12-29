import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SearchButton } from '@/app/dashboard/SearchButton';
import { getMessages } from '@/app/lib/i18n/messages';
import { i18nWrapper } from '../helpers/i18n';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe.each(['ja', 'en'] as const)('SearchButton (%s)', locale => {
  it('名前は見える文字を含み、aria-label を持たない（WCAG 2.5.3）', () => {
    render(<SearchButton onOpen={() => {}} />, {
      wrapper: i18nWrapper(locale),
    });
    const visible = getMessages(locale).nav.search;
    const button = screen.getByRole('button', { name: new RegExp(visible) });
    expect(button).not.toHaveAttribute('aria-label');
    expect(button).toHaveTextContent(visible);
  });

  it('狭い画面でも文字は sr-only で残る', () => {
    render(<SearchButton onOpen={() => {}} />, {
      wrapper: i18nWrapper(locale),
    });
    const label = screen.getByText(getMessages(locale).nav.search);
    expect(label).toHaveClass('sr-only', 'sm:not-sr-only');
    expect(label).not.toHaveClass('hidden');
  });
});
