import type { Metadata } from 'next';
import type { Messages } from './messages';
import { getServerMessages } from './server';

/**
 * The title of every page, in the words of its h1 (WCAG 2.4.2: the title says where the person is; a screen reader
 * announces it on each route change). The root layout adds ` — Ceviora` (its `title.template`).
 *
 * It reads only the language cookie: no database, no session, so a page's title never waits for data or leaks it.
 * The key is the route as the folder is named under app/ (`[id]` stays). A test checks that every app/**\/page.tsx
 * has an entry, that the entry is used, and that no two routes share a title in either language.
 */
export const PAGE_TITLES = {
  '/login': m => m.auth.heading,
  '/teams/accept-invitation': m => m.invitation.heading,
  '/dashboard': m => m.overview.title,
  '/dashboard/inbox': m => m.inbox.title,
  '/dashboard/projects': m => m.projects.title,
  // A fixed sentence, not the project's name: the name is data, read in the browser after the sign-in
  '/dashboard/projects/[id]': m => m.projects.detailTitle,
  '/dashboard/vendors': m => m.vendors.title,
  '/dashboard/licenses': m => m.settings.licenses,
  '/dashboard/settings': m => m.settings.title,
  '/dashboard/settings/notifications': m => m.settings.navNotifications,
  '/dashboard/settings/team': m => m.teamSettings.title,
  '/dashboard/settings/github': m => m.github.title,
  '/dashboard/admin': m => m.admin.title,
  '/dashboard/admin/vendors': m => m.admin.vendors.title,
  '/dashboard/admin/vendor-incidents/new': m => m.admin.incident.title,
  '/dashboard/admin/osv': m => m.admin.osv.title,
  '/dashboard/admin/news-feeds': m => m.admin.newsFeeds.title,
} as const satisfies Record<string, (m: Messages) => string>;

export type PageRoute = keyof typeof PAGE_TITLES;

/** `export const generateMetadata = () => pageMetadata('/dashboard/inbox');` */
export async function pageMetadata(route: PageRoute): Promise<Metadata> {
  const { m } = await getServerMessages();
  return { title: PAGE_TITLES[route](m) };
}

/**
 * For a layout whose folder has a client-component page (a page cannot export metadata). A plain string title in a layout
 * would switch off the root's template for every page below it (Next.js drops the template once a segment sets a string),
 * so the layout sets its own title object and hands the same template on.
 */
export async function layoutMetadata(route: PageRoute): Promise<Metadata> {
  const { m } = await getServerMessages();
  return {
    title: {
      default: PAGE_TITLES[route](m),
      template: `%s — ${m.common.appName}`,
    },
  };
}
