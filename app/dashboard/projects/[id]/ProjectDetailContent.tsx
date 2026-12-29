'use client';

import { useRouter } from 'next/navigation';
import { useLoad } from '../../useLoad';
import { projectsApi } from '../api';
import ProjectDetailView, {
  type ProjectDetailViewProps,
} from '../ProjectDetailView';

/** Loads one project. 404 is "not found" whatever the reason: the API does not say whether it exists. */
export default function ProjectDetailContent({ id }: { id: string }) {
  const router = useRouter();
  const load = useLoad(signal => projectsApi.getProject(id, signal), [id]);
  const state: ProjectDetailViewProps['state'] =
    load.state === 'error' && load.status === 404 ? 'notfound' : load.state;

  return (
    <ProjectDetailView
      state={state}
      project={load.data?.project ?? null}
      role={load.data?.role ?? null}
      onRetry={load.retry}
      onDeleted={() => router.replace('/dashboard/projects')}
    />
  );
}
