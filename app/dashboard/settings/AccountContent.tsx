'use client';

import { useEffect, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { LanguageSwitch } from '@/app/components/navigation/LanguageSwitch';
import { PasswordCard } from './PasswordCard';
import { ProfileCard } from './ProfileCard';
import { SessionsCard } from './SessionsCard';

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="rounded-lg border border-line bg-panel"
    >
      <h2 className="border-b border-line px-4 py-3 text-sm font-semibold text-fg">
        {title}
      </h2>
      <dl className="divide-y divide-line">{children}</dl>
    </section>
  );
}

function Row({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  return (
    <div className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <dt className="text-sm text-fg-muted">
        {label}
        {hint && <span className="mt-0.5 block text-xs">{hint}</span>}
      </dt>
      <dd className="min-w-0 break-all text-sm text-fg">{children}</dd>
    </div>
  );
}

/** The notification section moved to its own page: an old link (`/dashboard/settings#notifications`) is sent there. */
const OLD_NOTIFICATIONS_HASH = '#notifications';

/** The sections of this page that a link can point to (the cards draw their own `id`) */
const SCROLL_HASHES = ['#profile', '#password', '#sessions'];

/** How long after the page opens a change of height still moves the view back to the section of the hash */
const ALIGN_MS = 5000;
/** What the person does with their own hands (a scroll by the page itself fires none of these) */
const OWN_SCROLL = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

/**
 * The browser scrolls to a hash on load, before this page exists; so the page scrolls to the section once it is drawn.
 * The cards above it (the sessions, the name) change height as they load, which moves the section: the view is put
 * back each time the content resizes, for ALIGN_MS, and never after the person scrolled themselves.
 * Returns what stops it.
 */
function keepAligned(id: string, observed: HTMLElement | null): () => void {
  // where the last alignment left the view: a scroll that ends elsewhere was not ours (a drag of the scrollbar fires
  // none of OWN_SCROLL), so it stops the alignment too
  let placed = window.scrollY;
  const align = () => {
    document
      .getElementById(id)
      ?.scrollIntoView({ block: 'start', behavior: 'instant' });
    placed = window.scrollY;
  };
  const onScroll = () => {
    if (Math.abs(window.scrollY - placed) > 2) stop();
  };
  align();
  let observer: ResizeObserver | undefined;
  const stop = () => {
    observer?.disconnect();
    clearTimeout(timer);
    for (const type of OWN_SCROLL) window.removeEventListener(type, stop);
    window.removeEventListener('scroll', onScroll);
  };
  const timer = setTimeout(stop, ALIGN_MS);
  for (const type of OWN_SCROLL)
    window.addEventListener(type, stop, { passive: true });
  window.addEventListener('scroll', onScroll, { passive: true });
  if (observed && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(align);
    observer.observe(observed);
  }
  return stop;
}

/**
 * 設定（アカウント）。名前の変更・パスワードの変更・ログイン中のセッションは、それぞれ既存の API を使う節（カード）。
 * 末尾に言語とライセンスの行。通知・チーム・GitHub 連携は、設定のナビ（`layout.tsx`）の別のページ。
 * 2 要素認証の行は消した（2026-11-18）: ログインが確かめないので、「有効」と出すと偽の安心になる。入れるときは ADR から。
 */
export default function AccountContent() {
  const { m } = useI18n();
  const t = m.settings;
  const router = useRouter();

  const content = useRef<HTMLDivElement>(null);
  // the latest router, read by the hash check below, which must not start over when a new router object arrives
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  });
  useEffect(() => {
    let stop = () => {};
    const check = () => {
      stop();
      stop = () => {};
      const hash = window.location.hash;
      if (hash === OLD_NOTIFICATIONS_HASH)
        routerRef.current.replace('/dashboard/settings/notifications');
      else if (SCROLL_HASHES.includes(hash))
        stop = keepAligned(hash.slice(1), content.current);
    };
    check();
    window.addEventListener('hashchange', check);
    return () => {
      stop();
      window.removeEventListener('hashchange', check);
    };
  }, []);

  return (
    <div className="space-y-6 px-4 py-4 lg:px-6 lg:py-6">
      <header>
        <h1 className="text-xl font-semibold text-fg">{t.title}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.description}</p>
      </header>

      <div
        ref={content}
        data-testid="settings-content"
        className="min-w-0 max-w-3xl space-y-6"
      >
        <ProfileCard />
        <PasswordCard />
        <SessionsCard />

        <Section title={t.other}>
          <Row label={m.common.language} hint={t.languageHint}>
            <LanguageSwitch />
          </Row>
          <Row label={t.licenses} hint={t.licensesHint}>
            <Link href="/dashboard/licenses" className="text-fg underline">
              {t.licenses}
            </Link>
          </Row>
        </Section>
      </div>
    </div>
  );
}
