import { idParam } from '../idParam';
import VendorsPageContent from './VendorsPageContent';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard/vendors');

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function VendorsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  return (
    <VendorsPageContent
      preferredTeamId={idParam(params['team'])}
      focusIncidentId={idParam(params['incident'])}
    />
  );
}
