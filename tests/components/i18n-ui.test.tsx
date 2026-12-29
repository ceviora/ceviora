import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, useI18n } from '@/app/lib/i18n/I18nProvider';
import { LanguageSwitch } from '@/app/components/navigation/LanguageSwitch';
import { NavigationPalette } from '@/app/dashboard/NavigationPalette';
import { Rich } from '@/app/dashboard/_shared/Rich';
import { loginErrorMessage } from '@/app/login/components/login-form';
import { getMessages } from '@/app/lib/i18n/messages';
import { formatDateTime, plural } from '@/app/lib/i18n/format';
import { i18nWrapper } from '../helpers/i18n';

const router = { push: vi.fn(), refresh: vi.fn() };
vi.mock('next/navigation', () => ({ useRouter: () => router }));

const auth = { user: null as null | { role: string }, loading: false };
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

beforeEach(() => {
  router.push.mockReset();
  router.refresh.mockReset();
  document.cookie = 'ceviora_locale=; Max-Age=0; Path=/';
  document.documentElement.lang = 'ja';
});
afterEach(() => {
  auth.user = null;
  auth.loading = false;
});

describe('Rich', () => {
  const html = (text: string, slots?: Record<string, React.ReactNode>) =>
    render(<Rich text={text} slots={slots} />).container.innerHTML;

  it('<code> と <strong> を要素にする', () => {
    expect(html('a <code>x</code> b <strong>y</strong>')).toBe(
      'a <code class="font-mono">x</code> b <strong>y</strong>'
    );
  });

  it('<code> の中の <ceviora-repo> は文字として出す', () => {
    expect(html('<code><ceviora-repo></code>')).toBe(
      '<code class="font-mono">&lt;ceviora-repo&gt;</code>'
    );
  });

  it('{name} は slots の要素で埋め、無い名前はそのまま残す', () => {
    expect(html('{a}-{b}', { a: <em>A</em> })).toBe('<em>A</em>-{b}');
  });

  it('slots の文字列はマークアップとして解釈しない', () => {
    expect(html('{a}', { a: '<strong>x</strong>' })).toBe(
      '&lt;strong&gt;x&lt;/strong&gt;'
    );
  });

  it('知らないタグは文字のまま', () => {
    expect(html('<em>x</em>')).toBe('&lt;em&gt;x&lt;/em&gt;');
  });
});

describe('loginErrorMessage', () => {
  const t = getMessages('ja').auth;
  it.each([
    [401, t.invalid],
    [423, t.locked],
    [400, t.badRequest],
    [429, t.tooMany],
    [500, t.failed],
    [403, t.failed],
  ])('%i → 文言', (status, expected) => {
    expect(loginErrorMessage(status, t)).toBe(expected);
  });
});

describe('format', () => {
  it('formatDateTime は言語で書式を変え、日付でなければ null', () => {
    const iso = '2026-11-13T01:02:00Z';
    expect(formatDateTime(iso, 'en')).not.toBe(formatDateTime(iso, 'ja'));
    expect(formatDateTime('not a date', 'ja')).toBeNull();
    expect(formatDateTime(null, 'en')).toBeNull();
  });

  it('plural は英語の 1 件だけ one を選ぶ', () => {
    const forms = { one: 'one', other: 'other' };
    expect(plural(1, 'en', forms)).toBe('one');
    expect(plural(2, 'en', forms)).toBe('other');
    expect(plural(0, 'en', forms)).toBe('other');
    expect(plural(1, 'ja', forms)).toBe('other');
  });
});

function LocaleProbe() {
  const { locale, m } = useI18n();
  return (
    <p data-testid="probe">
      {locale}:{m.nav.overview}
    </p>
  );
}

describe('I18nProvider と LanguageSwitch', () => {
  it('切り替えると cookie・lang・文言が変わり、refresh を呼ぶ', () => {
    render(
      <I18nProvider initialLocale="ja">
        <LanguageSwitch />
        <LocaleProbe />
      </I18nProvider>
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('ja:概要');
    expect(screen.getByRole('button', { name: /日本語/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    );

    fireEvent.click(screen.getByRole('button', { name: /English/ }));

    expect(document.cookie).toContain('ceviora_locale=en');
    expect(document.documentElement.lang).toBe('en');
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('probe')).toHaveTextContent('en:Overview');
    expect(screen.getByRole('button', { name: /English/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('ボタンの名前は見えている文字で始まる（狭い画面の JA / EN、WCAG 2.5.3）', () => {
    render(<LanguageSwitch />, { wrapper: i18nWrapper('ja') });
    expect(screen.getByRole('button', { name: /^JA/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^EN/ })).toBeInTheDocument();
  });

  it('今の言語を押しても何もしない', () => {
    render(<LanguageSwitch />, { wrapper: i18nWrapper('ja') });
    fireEvent.click(screen.getByRole('button', { name: /日本語/ }));
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it('サーバーが渡す言語が変わったら追従する', () => {
    const { rerender } = render(
      <I18nProvider initialLocale="ja">
        <LocaleProbe />
      </I18nProvider>
    );
    rerender(
      <I18nProvider initialLocale="en">
        <LocaleProbe />
      </I18nProvider>
    );
    expect(screen.getByTestId('probe')).toHaveTextContent('en:Overview');
  });
});

describe('NavigationPalette', () => {
  function Harness({ role }: { role: string }) {
    const [open, setOpen] = useState(false);
    return <NavigationPalette open={open} onOpenChange={setOpen} role={role} />;
  }

  const openWithKey = () =>
    act(() => {
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    });

  it('Ctrl+K で開き、↓ と Enter で 2 つ目の画面へ移る', () => {
    render(<Harness role="USER" />, { wrapper: i18nWrapper('ja') });
    expect(screen.queryByRole('combobox')).toBeNull();
    openWithKey();
    const input = screen.getByRole('combobox');
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual([
      '概要',
      '受信箱',
      'プロジェクト',
      'ベンダー',
      '設定',
      'English に切り替える',
    ]);
    const ARROW_DOWN = 'ArrowDown';
    fireEvent.keyDown(input, { key: ARROW_DOWN });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(router.push).toHaveBeenCalledWith('/dashboard/inbox');
  });

  it('管理者には管理が出る', () => {
    render(<Harness role="ADMIN" />, { wrapper: i18nWrapper('en') });
    openWithKey();
    expect(screen.getByRole('option', { name: 'Admin' })).toBeInTheDocument();
  });

  it('0 件では一致しない旨を出し、listbox を指さない', () => {
    render(<Harness role="USER" />, { wrapper: i18nWrapper('ja') });
    openWithKey();
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'xyz' } });
    expect(
      screen.getByText('「xyz」に一致する項目はありません')
    ).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(input).not.toHaveAttribute('aria-controls');
  });

  it('開いているときの ⌘K は閉じて、入力と選択を戻す', () => {
    // jsdom では Headless UI の Dialog が閉じた後に開き直すと描画されないので（実ブラウザでは開く。
    // Playwright で確認済み）、開閉は親に任せ、close() が呼ばれて入力が戻ることを確かめる
    const onOpenChange = vi.fn();
    render(<NavigationPalette open onOpenChange={onOpenChange} role="USER" />, {
      wrapper: i18nWrapper('ja'),
    });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'xyz' } });
    openWithKey();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.getByRole('combobox')).toHaveValue('');
  });
});

describe('管理の画面', () => {
  async function renderAdmin() {
    const { default: AdminPage } = await import('@/app/dashboard/admin/page');
    return render(<AdminPage />, { wrapper: i18nWrapper('ja') });
  }

  it('読み込み中は権限の警告を出さない', async () => {
    auth.loading = true;
    await renderAdmin();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('読み込み中');
  });

  it('利用者には権限が無いと出す', async () => {
    auth.user = { role: 'USER' };
    await renderAdmin();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'この画面を見る権限がありません'
    );
    expect(screen.queryByRole('link')).toBeNull();
  });
});
