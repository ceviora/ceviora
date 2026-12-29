import { installConfigured } from '@/app/lib/github/config';
import ProjectsContent from './ProjectsContent';
import { pageMetadata } from '@/app/lib/i18n/page-metadata';

export const generateMetadata = () => pageMetadata('/dashboard/projects');

// The server knows whether the GitHub App is set up here; the screen only offers "Connect GitHub" when it is
export const dynamic = 'force-dynamic';

export default function ProjectsPage() {
  return <ProjectsContent githubConfigured={installConfigured()} />;
}
