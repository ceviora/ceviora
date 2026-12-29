'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  EllipsisHorizontalIcon,
  ArrowRightStartOnRectangleIcon,
  XMarkIcon,
} from '@heroicons/react/24/outline';
import { useAuth } from '../../hooks/useAuth';
import { useFocusClearOfBars } from '@/app/lib/a11y/focus-clear-of-bars';
import { ErrorBoundary } from '@/app/components/ui/ErrorBoundary';
import { NotificationBell } from '@/app/components/notifications/NotificationBell';
import { LanguageSwitch } from '@/app/components/navigation/LanguageSwitch';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { BrandLockup } from '@/app/components/brand/BrandLockup';
import { NavigationPalette } from './NavigationPalette';
import { SearchButton } from './SearchButton';
import { isActive, visibleNav } from './navigation';

function Brand({ markOnlyBelowSm = false }: { markOnlyBelowSm?: boolean }) {
  return (
    <Link href="/dashboard" className="flex shrink-0 items-center rounded-md">
      <BrandLockup size="sm" markOnlyBelowSm={markOnlyBelowSm} />
    </Link>
  );
}

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [isMoreOpen, setIsMoreOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);

  // The "More" sheet only exists below lg; close it when the window grows, or its scroll lock would stay behind
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1024px)');
    const close = () => wide.matches && setIsMoreOpen(false);
    wide.addEventListener('change', close);
    return () => wide.removeEventListener('change', close);
  }, []);
  // Below lg, a focused element is kept clear of the top bar and the tab bar (Firefox does not always honour the
  // scroll-padding for a focus move, WCAG 2.4.11)
  useFocusClearOfBars();
  const pathname = usePathname() ?? '';
  const { user, logout } = useAuth();
  const { m } = useI18n();

  // メニューは 4〜5 項目なので、狭い画面でも全部をタブに出す。言語の切り替えとログアウトは、画面の大きさによらず右上に置く。
  const nav = visibleNav(user?.role);
  const tabs = nav.filter(item => item.tab !== false);
  const extra = nav.filter(item => item.tab === false);
  const moreActive = extra.some(item => isActive(pathname, item.href));

  return (
    <div className="min-h-dvh bg-canvas text-fg">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:text-on-primary"
      >
        {m.common.skipToContent}
      </a>

      {/* Sidebar (lg and up) */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-60 flex-col border-r border-line bg-panel lg:flex">
        <div className="flex h-12 items-center px-4">
          <Brand />
        </div>
        <nav
          aria-label={m.nav.mainLabel}
          className="flex-1 overflow-y-auto px-2 py-2"
        >
          <ul className="space-y-0.5">
            {nav.map(item => {
              const active = isActive(pathname, item.href);
              const Icon = item.icon;
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={active ? 'page' : undefined}
                    className={`flex h-8 items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors ${
                      active
                        ? 'bg-raised font-medium text-fg'
                        : 'text-fg-muted hover:bg-raised/60 hover:text-fg'
                    }`}
                  >
                    <Icon
                      className={`size-4 shrink-0 ${active ? 'text-link' : ''}`}
                      aria-hidden="true"
                    />
                    {m.nav[item.key]}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        {user && (
          <div className="flex items-center gap-2 border-t border-line p-3">
            <span
              aria-hidden="true"
              className="grid size-7 shrink-0 place-items-center rounded-full bg-raised text-xs font-medium text-fg"
            >
              {(user.email ?? '?')[0]!.toUpperCase()}
            </span>
            <span
              className="min-w-0 flex-1 truncate text-xs text-fg-muted"
              title={user.email}
            >
              {user.email}
            </span>
          </div>
        )}
      </aside>

      <div className="lg:pl-60">
        {/* Top bar */}
        <header
          data-obscures="top"
          className="sticky top-0 z-30 flex h-12 items-center gap-2 sm:gap-3 border-b border-line bg-canvas px-[max(1rem,env(safe-area-inset-left))]"
        >
          <div className="lg:hidden">
            <Brand markOnlyBelowSm />
          </div>
          <SearchButton onOpen={() => setIsCommandPaletteOpen(true)} />
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <LanguageSwitch />
            <NotificationBell />
            {/* ダッシュボードはログイン済みでしか開けないので、利用者の情報を読み込む前から出す */}
            <button
              type="button"
              onClick={logout}
              aria-label={m.common.signOut}
              title={m.common.signOut}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line px-2 text-sm text-fg-muted transition-colors hover:border-line-strong hover:bg-raised hover:text-fg sm:px-2.5"
            >
              <ArrowRightStartOnRectangleIcon
                className="size-4 shrink-0"
                aria-hidden="true"
              />
              <span className="hidden sm:inline">{m.common.signOut}</span>
            </button>
          </div>
        </header>

        <main
          id="main"
          tabIndex={-1}
          className="min-w-0 pb-[calc(3.5rem+env(safe-area-inset-bottom)+1.5rem)] outline-none lg:pb-0"
        >
          <ErrorBoundary componentName="DashboardLayout" showDetails={false}>
            {children}
          </ErrorBoundary>
        </main>
      </div>

      {/* Bottom tab bar (below lg) */}
      <nav
        aria-label={m.nav.mainLabel}
        data-obscures="bottom"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-panel pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] lg:hidden"
      >
        <ul
          className="grid"
          style={{
            gridTemplateColumns: `repeat(${tabs.length + (extra.length > 0 ? 1 : 0)}, minmax(0, 1fr))`,
          }}
        >
          {tabs.map(item => {
            const active = isActive(pathname, item.href);
            const Icon = item.icon;
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={active ? 'page' : undefined}
                  aria-label={m.nav[item.key]}
                  className={`flex h-14 flex-col items-center justify-center gap-0.5 border-t-2 text-xs ${
                    active
                      ? 'border-primary font-medium text-link'
                      : 'border-transparent text-fg-muted'
                  }`}
                >
                  <Icon className="size-5" aria-hidden="true" />
                  <span className="max-w-full text-balance break-words text-center text-[10px] leading-tight tracking-[-0.04em]">
                    {m.nav[item.key]}
                  </span>
                </Link>
              </li>
            );
          })}
          {/* 「その他」に入る項目が無い利用者（管理者でない）には出さない */}
          {extra.length > 0 && (
            <li>
              <button
                type="button"
                onClick={() => setIsMoreOpen(true)}
                aria-haspopup="dialog"
                className={`flex h-14 w-full flex-col items-center justify-center gap-0.5 border-t-2 text-xs ${
                  moreActive
                    ? 'border-primary font-medium text-link'
                    : 'border-transparent text-fg-muted'
                }`}
              >
                <EllipsisHorizontalIcon className="size-5" aria-hidden="true" />
                {m.common.more}
              </button>
            </li>
          )}
        </ul>
      </nav>

      <Dialog
        open={isMoreOpen}
        onClose={setIsMoreOpen}
        className="relative z-50 lg:hidden"
      >
        <div className="fixed inset-0 bg-scrim" aria-hidden="true" />
        <div className="fixed inset-x-0 bottom-0">
          <DialogPanel className="rounded-t-2xl border-t border-line bg-panel px-2 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] pt-2">
            <div className="flex items-center justify-between px-2.5 py-2">
              <DialogTitle className="text-sm font-medium text-fg">
                {m.common.more}
              </DialogTitle>
              <button
                type="button"
                onClick={() => setIsMoreOpen(false)}
                aria-label={m.common.close}
                className="grid size-8 place-items-center rounded-md text-fg-muted hover:bg-raised"
              >
                <XMarkIcon className="size-5" aria-hidden="true" />
              </button>
            </div>
            <ul>
              {extra.map((item, index) => {
                const Icon = item.icon;
                const active = isActive(pathname, item.href);
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      onClick={() => setIsMoreOpen(false)}
                      // The first focus of the sheet (Headless UI puts it on `data-autofocus`, else on the container)
                      data-autofocus={index === 0 || undefined}
                      aria-current={active ? 'page' : undefined}
                      className={`flex h-11 items-center gap-3 rounded-md px-2.5 text-sm ${
                        active ? 'bg-raised text-fg' : 'text-fg-muted'
                      }`}
                    >
                      <Icon className="size-5" aria-hidden="true" />
                      {m.nav[item.key]}
                    </Link>
                  </li>
                );
              })}
              {user && (
                <li
                  className={
                    extra.length > 0 ? 'mt-1 border-t border-line pt-1' : ''
                  }
                >
                  <p className="truncate px-2.5 py-2 text-xs text-fg-muted">
                    {user.email}
                  </p>
                </li>
              )}
            </ul>
          </DialogPanel>
        </div>
      </Dialog>

      <NavigationPalette
        open={isCommandPaletteOpen}
        onOpenChange={setIsCommandPaletteOpen}
        role={user?.role}
      />
    </div>
  );
}
