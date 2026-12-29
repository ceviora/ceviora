import { idParam } from '../idParam';
import { readFilter } from './grouping';
import InboxContent from './InboxContent';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard/inbox');

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function InboxPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const kind = params['kind'];
  return (
    <InboxContent
      preferredTeamId={idParam(params['team'])}
      initialFilter={readFilter(typeof kind === 'string' ? kind : null)}
    />
  );
}
