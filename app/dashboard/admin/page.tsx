'use client';

import Link from 'next/link';
import {
  ArrowPathIcon,
  ChevronRightIcon,
  CubeIcon,
  ExclamationTriangleIcon,
  RssIcon,
} from '@heroicons/react/24/outline';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { canAccess } from './Gate';

/**
 * 管理の入口。メニューは ADMIN / SUPER_ADMIN にだけ出す。ここで隠すのは表示だけで、
 * 各機能の API が権限を必ず確かめる。
 */
export default function AdminPage() {
  const { user, loading } = useAuth();
  const { m } = useI18n();

  if (loading) {
    return (
      <div className="max-w-3xl p-6">
        <p role="status" className="text-sm text-fg-muted">
          {m.common.loading}
        </p>
      </div>
    );
  }

  if (!canAccess(user?.role, 'admin')) {
    return (
      <div className="max-w-3xl p-6">
        <p role="alert" className="text-sm text-fg-muted">
          {m.common.forbidden}
        </p>
      </div>
    );
  }

  // The catalog and manual incidents are global writes: SUPER_ADMIN only. Hiding the row is display only; the API decides.
  const isSuper = canAccess(user?.role, 'super');
  const sections = [
    isSuper && {
      href: '/dashboard/admin/vendors',
      title: m.admin.vendorsTitle,
      description: m.admin.vendorsDescription,
      icon: CubeIcon,
    },
    isSuper && {
      href: '/dashboard/admin/vendor-incidents/new',
      title: m.admin.incidentTitle,
      description: m.admin.incidentDescription,
      icon: ExclamationTriangleIcon,
    },
    {
      // ADMIN reads it; the buttons that change a feed are shown to SUPER_ADMIN only (the API decides)
      href: '/dashboard/admin/news-feeds',
      title: m.admin.newsFeedsTitle,
      description: m.admin.newsFeedsDescription,
      icon: RssIcon,
    },
    {
      href: '/dashboard/admin/osv',
      title: m.admin.osvTitle,
      description: m.admin.osvDescription,
      icon: ArrowPathIcon,
    },
  ].filter((section): section is Exclude<typeof section, false> => !!section);

  return (
    <div className="max-w-3xl space-y-6 p-6">
      <header>
        <h1 className="text-xl font-semibold text-fg">{m.admin.title}</h1>
        <p className="mt-1 text-sm text-fg-muted">{m.admin.description}</p>
      </header>
      <ul className="divide-y divide-line rounded-lg border border-line bg-panel">
        {sections.map(section => {
          const Icon = section.icon;
          return (
            <li key={section.href}>
              <Link
                href={section.href}
                className="flex items-center gap-3 p-4 transition-colors hover:bg-raised/60"
              >
                <Icon
                  className="size-5 shrink-0 text-fg-muted"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-fg">
                    {section.title}
                  </span>
                  <span className="mt-0.5 block text-sm text-fg-muted">
                    {section.description}
                  </span>
                </span>
                <ChevronRightIcon
                  className="size-4 shrink-0 text-fg-muted"
                  aria-hidden="true"
                />
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
