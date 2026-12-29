'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { isCurrentSettingsPath, SETTINGS_BASE as BASE } from './model';

/**
 * The one navigation of every settings page (account, notifications, team, GitHub integration). Below lg it is a
 * row above the page; from lg it is a sticky column on the left of it. The page that is open is marked with
 * `aria-current="page"` (and a heavier weight and a fill, so the mark is not colour alone).
 */
export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { m } = useI18n();
  const t = m.settings;
  const pathname = usePathname() ?? BASE;
  const items = [
    { href: BASE, label: t.navAccount },
    { href: `${BASE}/notifications`, label: t.navNotifications },
    { href: `${BASE}/team`, label: t.team },
    { href: `${BASE}/github`, label: t.integrations },
  ];

  return (
    <div className="lg:flex lg:items-start">
      <nav
        aria-label={t.navLabel}
        className="px-4 pt-4 lg:sticky lg:top-6 lg:w-44 lg:shrink-0 lg:self-start lg:pl-6 lg:pr-0 lg:pt-6"
      >
        <ul className="flex flex-wrap gap-1 lg:flex-col">
          {items.map(({ href, label }) => (
            <li key={href}>
              <Link
                href={href}
                aria-current={
                  isCurrentSettingsPath(pathname, href) ? 'page' : undefined
                }
                className="inline-flex min-h-9 w-full items-center rounded-md px-3 text-sm text-fg-muted hover:bg-raised hover:text-fg aria-[current=page]:bg-raised aria-[current=page]:font-semibold aria-[current=page]:text-fg"
              >
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
