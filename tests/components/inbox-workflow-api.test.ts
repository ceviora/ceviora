/**
 * The real call of the inbox's workflow findings: the URL, and an answer of another shape is an error (not an empty
 * list).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inboxApi } from '@/app/dashboard/inbox/api';

afterEach(() => vi.unstubAllGlobals());

describe('inboxApi.listWorkflowFindings', () => {
  it('reads GET /api/teams/:id/workflow-findings', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(String(url));
        return new Response(
          JSON.stringify({
            enabled: true,
            stopped: false,
            findings: [],
            truncated: false,
          }),
          { status: 200 }
        );
      })
    );
    const result = await inboxApi.listWorkflowFindings('t/1');
    expect(result.ok).toBe(true);
    expect(urls[0]).toBe('/api/teams/t%2F1/workflow-findings');
  });

  it('treats an answer of another shape as an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ enabled: true, findings: 'x' }), {
            status: 200,
          })
      )
    );
    expect((await inboxApi.listWorkflowFindings('t-1')).ok).toBe(false);
  });
});
