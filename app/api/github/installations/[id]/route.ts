/**
 * PATCH /api/github/installations/:id  { workflowScan }  turn the workflow check on or off for one installation
 * (team OWNER / ADMIN; ADR-0028 sections 3 and 5)
 *
 * User session only; a cookie is accepted for a same-origin request only. "No such installation" and "not a member"
 * are the same 404; a member without OWNER / ADMIN gets 403. Turning it on while the flag
 * (`GITHUB_APP_WORKFLOW_SCAN_ENABLED`) is off is 409 `WORKFLOW_SCAN_STOPPED`; turning it off always works and
 * deletes the findings and hints of the installation's repositories. Both are audited.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import {
  auditContext,
  installationRemoved,
  authenticate,
  badRequest,
  forbidden,
  json,
  notFound,
  parseBody,
  rateLimited,
  serverError,
  workflowScanStopped,
} from '@/app/lib/supply-chain/management-http';
import {
  SetWorkflowScanSchema,
  setWorkflowScan,
} from '@/app/lib/github/workflow-scan';

export const dynamic = 'force-dynamic';

export const PATCH = rateLimited(
  async (
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
  ) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    const { id } = await context.params;
    const input = await parseBody(request, SetWorkflowScanSchema);
    if (!input) return badRequest();
    try {
      const result = await setWorkflowScan(
        prisma,
        auth.user.id,
        id,
        input.workflowScan,
        auditContext(request, auth.user),
        new Date()
      );
      if (result.ok === true)
        return json({
          installation: { id, workflowScan: result.enabled },
        });
      if (result.reason === 'flag-off') return workflowScanStopped();
      if (result.reason === 'removed') return installationRemoved();
      if (result.reason === 'forbidden') return forbidden();
      return notFound();
    } catch (error) {
      return serverError(
        'Updating the workflow check of a GitHub installation failed',
        error,
        auth.user.id
      );
    }
  },
  { keyPath: '/api/github/installations/:id' }
);
