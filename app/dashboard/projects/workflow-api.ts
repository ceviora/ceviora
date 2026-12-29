import { call, enc, type ApiResult } from '../_shared/http';
import { readProjectWorkflow, type ProjectWorkflow } from './workflow-model';

/** The call of the project screen's workflow panel (the same-origin session cookie; nothing is attached by hand). */
export interface WorkflowApi {
  getWorkflow(
    projectId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<ProjectWorkflow>>;
}

export const workflowApi: WorkflowApi = {
  getWorkflow: (projectId, signal) =>
    call(
      `/api/supply-chain/projects/${enc(projectId)}/workflow`,
      { signal },
      readProjectWorkflow
    ),
};
