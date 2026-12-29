'use client';

import OverviewView from './OverviewView';
import { useInbox } from './inbox/useInbox';

/** The overview reads the same data as the inbox (open findings and vendor incidents of the selected team). */
export default function OverviewContent({
  githubConfigured = false,
  preferredTeamId = null,
}: {
  githubConfigured?: boolean;
  /** The team of a link to this screen (`?team=`); one the user is not in is ignored */
  preferredTeamId?: string | null;
}) {
  const data = useInbox({
    withSetup: true,
    withProjects: true,
    preferredTeamId,
  });
  return <OverviewView data={data} githubConfigured={githubConfigured} />;
}
