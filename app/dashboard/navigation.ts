import { hasRequiredRole } from '@/app/api/_lib/auth/roles';
import {
  Cog6ToothIcon,
  CubeIcon,
  FolderOpenIcon,
  HomeIcon,
  InboxIcon,
  WrenchScrewdriverIcon,
} from '@heroicons/react/24/outline';
import type { Messages } from '@/app/lib/i18n/messages';

export type NavKey = keyof Pick<
  Messages['nav'],
  'overview' | 'inbox' | 'projects' | 'vendors' | 'settings' | 'admin'
>;

export interface NavItem {
  key: NavKey;
  href: string;
  icon: typeof HomeIcon;
  /** 表示するだけの条件。認可は API が必ず確かめる（画面で隠しても権限にはならない）。 */
  adminOnly?: boolean;
  /** false: not a tab of the narrow-screen bar; it is listed under "More" instead. */
  tab?: boolean;
}

/**
 * メニュー。4 本の柱（侵害版の依存・SaaS ベンダーの侵害・CI の設定・秘密）に合わせて組み直した
 * （User 判断 2026-11-13）。旧機能の CVE 監視の画面はメニューから外した（削除は別の PR）。
 */
export const NAV: NavItem[] = [
  { key: 'overview', href: '/dashboard', icon: HomeIcon },
  { key: 'inbox', href: '/dashboard/inbox', icon: InboxIcon },
  { key: 'projects', href: '/dashboard/projects', icon: FolderOpenIcon },
  { key: 'vendors', href: '/dashboard/vendors', icon: CubeIcon },
  { key: 'settings', href: '/dashboard/settings', icon: Cog6ToothIcon },
  {
    key: 'admin',
    href: '/dashboard/admin',
    icon: WrenchScrewdriverIcon,
    adminOnly: true,
    tab: false,
  },
];

/** Shown to ADMIN and SUPER_ADMIN: the same `hasRequiredRole` the APIs use (a display rule, not authorization). */
export function isAdminRole(role: string | null | undefined): boolean {
  return hasRequiredRole(role, ['ADMIN']);
}

export function visibleNav(role: string | null | undefined): NavItem[] {
  const admin = isAdminRole(role);
  return NAV.filter(item => !item.adminOnly || admin);
}

export function isActive(pathname: string, href: string): boolean {
  return href === '/dashboard'
    ? pathname === href
    : pathname === href || pathname.startsWith(`${href}/`);
}
