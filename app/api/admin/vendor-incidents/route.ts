/**
 * POST /api/admin/vendor-incidents  register an incident by hand (global SUPER_ADMIN only)
 *
 * `notify` in the answer: `queued` (the notice run was put on the queue: the teams see it within about a minute),
 * `scheduled` (it could not be put: the next 30-minute run), `disabled` (the job is off: nobody is notified), `too-old`
 * (published too long ago to be notified). `willNotify` keeps its meaning (the age only).
 *
 * Only `suspected` is accepted for now. A manual `confirmed` notifies every team by Email, and whether it needs a
 * second approver or a delay is waiting for the User (ADR-0024): `confirmed` is refused with 422 until then.
 */
import type { NextRequest } from 'next/server';
import { prisma } from '@/app/lib/prisma';
import { ManualIncidentSchema } from '@/app/lib/vendors/api-schemas';
import { enqueueNoticeRun } from '@/app/lib/vendors/enqueue';
import { isNoticeable } from '@/app/lib/vendors/notify';
import { createManualIncident, isSuperAdmin } from '@/app/lib/vendors/service';
import {
  auditContext,
  authenticate,
  badRequest,
  forbidden,
  json,
  notFound,
  parseBody,
  rateLimited,
  serverError,
} from '@/app/lib/supply-chain/management-http';

export const dynamic = 'force-dynamic';

export const POST = rateLimited(
  async (request: NextRequest) => {
    const auth = await authenticate(request);
    if ('response' in auth) return auth.response;
    if (!isSuperAdmin(auth.user.role)) return forbidden();
    const input = await parseBody(request, ManualIncidentSchema);
    if (!input) return badRequest();
    try {
      const result = await prisma.$transaction(tx =>
        createManualIncident(tx, input, auditContext(request, auth.user))
      );
      if (result === 'not-found') return notFound();
      if (result === 'confirmed-not-allowed')
        return json(
          {
            error: 'A manual incident can only be registered as suspected',
            code: 'CONFIRMED_NOT_ALLOWED',
          },
          422
        );
      const willNotify = isNoticeable(new Date(input.publishedAt));
      // after the commit: the notice run reads the incident from the database
      const notify = willNotify ? await enqueueNoticeRun() : 'too-old';
      return json({ incident: result, willNotify, notify }, 201);
    } catch (error) {
      return serverError('Creating an incident failed', error, auth.user.id);
    }
  },
  { keyPath: '/api/admin/vendor-incidents' }
);
