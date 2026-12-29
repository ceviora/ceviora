import { layoutMetadata } from '@/app/lib/i18n/page-metadata';

// This folder's page is a client component, which cannot export metadata: the title comes from here.
export const generateMetadata = () =>
  layoutMetadata('/dashboard/settings/notifications');

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
