import { installConfigured } from '@/app/lib/github/config';
import { idParam } from './idParam';
import OverviewContent from './OverviewContent';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard');

// The server knows whether the GitHub App is set up here; the screen only offers "Connect GitHub" when it is
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  return (
    <OverviewContent
      githubConfigured={installConfigured()}
      preferredTeamId={idParam(params['team'])}
    />
  );
}
