/** Where to look when the sources could not be read is said with the vendor line only, not when only notices are off. */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { StoppedNotice } from '@/app/dashboard/StoppedNotice';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

afterEach(cleanup);

it.each([
  ['ja', 'ニュースのフィード'],
  ['en', 'News feeds'],
] as const)('names the screen for the vendor line only (%s)', (lang, text) => {
  const { rerender } = render(
    <StoppedNotice data={{ vendorWatchOff: true }} />,
    {
      wrapper: i18nWrapper(lang),
    }
  );
  expect(screen.getByTestId('stopped-notice')).toHaveTextContent(text);
  rerender(<StoppedNotice data={{ noticesOff: true }} />);
  expect(screen.getByTestId('stopped-notice')).not.toHaveTextContent(text);
});
