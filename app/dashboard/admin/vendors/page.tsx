import VendorsAdmin from '../VendorsAdmin';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard/admin/vendors');

export default function AdminVendorsPage() {
  return <VendorsAdmin />;
}
