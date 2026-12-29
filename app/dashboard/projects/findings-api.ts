import { call, enc, type ApiResult } from '../_shared/http';
import {
  inboxApi,
  readFindingsPage,
  type FindingAckResult,
  type FindingsPage,
} from '../inbox/api';

/** The calls of the project screen's findings section: the team's findings narrowed to the project, and acknowledging. */
export interface FindingsApi {
  listProjectFindings(
    teamId: string,
    projectId: string,
    signal?: AbortSignal,
    cursor?: string
  ): Promise<ApiResult<FindingsPage>>;
  acknowledgeFinding(
    teamId: string,
    findingId: string
  ): Promise<FindingAckResult>;
}

export const findingsApi: FindingsApi = {
  listProjectFindings: (teamId, projectId, signal, cursor) =>
    call(
      `/api/teams/${enc(teamId)}/findings?projectId=${enc(projectId)}${cursor ? `&cursor=${enc(cursor)}` : ''}`,
      { signal },
      readFindingsPage
    ),
  acknowledgeFinding: inboxApi.acknowledgeFinding,
};
