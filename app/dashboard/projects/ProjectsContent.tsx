'use client';

import { useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { projectsApi } from './api';
import { useLoad } from '../useLoad';
import { failure } from '../useTeamSelection';
import ProjectsView from './ProjectsView';
import { isManager } from '../_shared/team';

/**
 * Loads the projects and the user's teams. The teams only decide whether "作成" is offered, so when that request
 * fails the list still shows, and the teams of the projects the user already manages stand in.
 */
export default function ProjectsContent({
  githubConfigured = false,
}: {
  githubConfigured?: boolean;
}) {
  const router = useRouter();
  const load = useLoad(async signal => {
    const [list, teamList] = await Promise.all([
      projectsApi.listProjects(signal),
      projectsApi.listTeams(signal),
    ]);
    if (!list.ok) return failure(list);
    return {
      ok: true as const,
      status: list.status,
      data: {
        projects: list.data,
        teams: teamList.ok
          ? teamList.data
              .filter(t => isManager(t.role))
              .map(({ id, name }) => ({ id, name }))
          : [],
      },
    };
  });
  const projects = useMemo(() => load.data?.projects ?? [], [load.data]);
  const teams = useMemo(() => load.data?.teams ?? [], [load.data]);

  const manageableTeams = useMemo(() => {
    const byId = new Map(teams.map(t => [t.id, t]));
    for (const p of projects)
      if (isManager(p.role)) byId.set(p.team.id, p.team);
    return [...byId.values()];
  }, [teams, projects]);

  return (
    <ProjectsView
      state={load.state}
      projects={projects}
      manageableTeams={manageableTeams}
      githubConfigured={githubConfigured}
      onRetry={load.retry}
      onCreated={project => router.push(`/dashboard/projects/${project.id}`)}
    />
  );
}
