import NewsFeedsAdmin from '../NewsFeedsAdmin';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () =>
  pageMetadata('/dashboard/admin/news-feeds');

export default function AdminNewsFeedsPage() {
  return <NewsFeedsAdmin />;
}
