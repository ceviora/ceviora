import OsvStatusView from '../OsvStatusView';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard/admin/osv');

export default function AdminOsvPage() {
  return <OsvStatusView />;
}
