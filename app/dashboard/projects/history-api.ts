import { call, enc, type ApiResult } from '../_shared/http';
import { readHistoryPage, type HistoryPage } from './history-model';

/** The call of the project screen's history section (the same-origin session cookie; nothing is attached by hand). */
export interface HistoryApi {
  listHistory(
    projectId: string,
    signal?: AbortSignal,
    cursor?: string
  ): Promise<ApiResult<HistoryPage>>;
}

export const historyApi: HistoryApi = {
  listHistory: (projectId, signal, cursor) =>
    call(
      `/api/supply-chain/projects/${enc(projectId)}/history${cursor ? `?cursor=${enc(cursor)}` : ''}`,
      { signal },
      readHistoryPage
    ),
};
