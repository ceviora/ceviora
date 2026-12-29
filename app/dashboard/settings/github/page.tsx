import { installConfigured } from '@/app/lib/github/config';
import { idParam } from '../../idParam';
import { parseResultCode } from './model';
import GithubContent from './GithubContent';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () =>
  pageMetadata('/dashboard/settings/github');

// Whether the App is set up here is read per request (the environment, not the build)
export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export default async function GithubPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const raw = params['github_install'];
  return (
    <GithubContent
      preferredTeamId={idParam(params['team'])}
      installationRowId={idParam(params['installation'])}
      result={parseResultCode(typeof raw === 'string' ? raw : null)}
      configured={installConfigured()}
    />
  );
}
