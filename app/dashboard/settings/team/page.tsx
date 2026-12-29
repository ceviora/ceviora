import { idParam } from '../../idParam';
import TeamContent from './TeamContent';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard/settings/team');

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function TeamSettingsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  return <TeamContent preferredTeamId={idParam(params['team'])} />;
}
