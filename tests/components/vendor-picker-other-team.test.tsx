/** While the request of one team is out, the list of another team works: only its "Add" waits, and only that says so. */
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import VendorPicker from '@/app/dashboard/vendors/VendorPicker';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const OKTA = {
  id: 'okta',
  slug: 'okta',
  displayName: 'Okta',
  aliases: [],
  domains: [],
  revokePlaybook: [],
};
const button = (name: string | RegExp) => screen.getByRole('button', { name });

it.each([
  [false, null],
  [true, 'true'],
])('busy here: %s', (busy, disabled) => {
  const onClose = vi.fn();
  const picker = (now: boolean) => (
    <VendorPicker
      filterId="f"
      addable={[OKTA]}
      inUse={[]}
      watchOff={false}
      buttonProps={{ 'aria-disabled': true }}
      busy={now}
      error={null}
      onSubmit={vi.fn()}
      onClose={onClose}
    />
  );
  const { rerender } = render(picker(false), { wrapper: i18nWrapper('ja') });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Okta' }));
  rerender(picker(busy));
  expect(button('閉じる').getAttribute('aria-disabled')).toBe(disabled);
  expect(button('選択を解除').getAttribute('aria-disabled')).toBe(disabled);
  expect(button(/選んだ/).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(button('閉じる'));
  expect(onClose).toHaveBeenCalledTimes(busy ? 0 : 1);
});
