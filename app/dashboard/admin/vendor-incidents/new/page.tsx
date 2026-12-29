import IncidentForm from '../../IncidentForm';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () =>
  pageMetadata('/dashboard/admin/vendor-incidents/new');

export default function NewVendorIncidentPage() {
  return <IncidentForm />;
}
