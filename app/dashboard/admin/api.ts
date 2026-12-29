import type { EnqueuedNoticeRun } from '@/app/lib/vendors/enqueue';
import { call, isObject, JSON_HEADERS } from '../_shared/http';
import type {
  AdminVendor,
  ApiResult,
  IncidentBody,
  OsvStatus,
  VendorBody,
} from './model';

interface BuiltinPlan {
  missing: string[];
  similar: string[];
}

/** Calls to /api/admin/vendors, /api/admin/vendor-incidents and /api/admin/osv-sync (same-origin session cookie). */
export interface AdminApi {
  listVendors(signal?: AbortSignal): Promise<ApiResult<AdminVendor[]>>;
  /** The built-in vendors that would be added, and those left out as registered under another slug, by name. Optional: without it the screen offers nothing to add. */
  listMissingBuiltin?(signal?: AbortSignal): Promise<ApiResult<BuiltinPlan>>;
  /** Adds the built-in vendors that are missing; answers how many were added. */
  addBuiltinVendors?(): Promise<ApiResult<number>>;
  createVendor(
    input: VendorBody & { slug: string }
  ): Promise<ApiResult<{ id: string }>>;
  /** Only the fields that changed. */
  updateVendor(
    vendorId: string,
    input: Partial<VendorBody>
  ): Promise<ApiResult<{ id: string }>>;
  createIncident(
    input: IncidentBody
  ): Promise<
    ApiResult<{ id: string; willNotify: boolean; notify?: NoticeRun }>
  >;
  osvStatus(signal?: AbortSignal): Promise<ApiResult<OsvStatus>>;
}

/** How the teams will be told about a manual incident (the `notify` of POST /api/admin/vendor-incidents). */
export type NoticeRun = EnqueuedNoticeRun | 'too-old';
// every value of the type, checked by the compiler both ways (a value added on the server side fails here)
const NOTICE_RUN_SET: Record<NoticeRun, true> = {
  queued: true,
  scheduled: true,
  disabled: true,
  'too-old': true,
};
const NOTICE_RUNS = Object.keys(NOTICE_RUN_SET) as NoticeRun[];

const vendorId = (body: unknown): { id: string } | undefined => {
  const vendor = isObject(body) ? body['vendor'] : undefined;
  return isObject(vendor) && typeof vendor['id'] === 'string'
    ? { id: vendor['id'] }
    : undefined;
};

const isNames = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(n => typeof n === 'string');

export const adminApi: AdminApi = {
  listVendors: signal =>
    call('/api/admin/vendors', { signal }, body =>
      isObject(body) && Array.isArray(body['vendors'])
        ? (body['vendors'] as AdminVendor[])
        : undefined
    ),
  listMissingBuiltin: signal =>
    call('/api/admin/vendors', { signal }, body =>
      isObject(body) &&
      isNames(body['builtinMissing']) &&
      isNames(body['builtinSimilar'])
        ? { missing: body['builtinMissing'], similar: body['builtinSimilar'] }
        : undefined
    ),
  addBuiltinVendors: () =>
    call('/api/admin/vendors/builtin', { method: 'POST' }, body =>
      isObject(body) && Number.isInteger(body['added'])
        ? (body['added'] as number)
        : undefined
    ),
  createVendor: input =>
    call(
      '/api/admin/vendors',
      { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) },
      vendorId
    ),
  updateVendor: (id, input) =>
    call(
      '/api/admin/vendors',
      {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ vendorId: id, ...input }),
      },
      vendorId
    ),
  createIncident: input =>
    call(
      '/api/admin/vendor-incidents',
      { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) },
      body => {
        const incident = isObject(body) ? body['incident'] : undefined;
        return isObject(incident) &&
          typeof incident['id'] === 'string' &&
          isObject(body) &&
          typeof body['willNotify'] === 'boolean'
          ? {
              id: incident['id'],
              willNotify: body['willNotify'],
              // an unknown or missing value reads as before (the 30-minute run)
              ...(NOTICE_RUNS.includes(body['notify'] as NoticeRun)
                ? { notify: body['notify'] as NoticeRun }
                : {}),
            }
          : undefined;
      }
    ),
  osvStatus: signal =>
    call('/api/admin/osv-sync', { signal }, body =>
      isObject(body) &&
      Array.isArray(body['ecosystems']) &&
      Array.isArray(body['runs']) &&
      typeof body['staleAfterMs'] === 'number'
        ? (body as unknown as OsvStatus)
        : undefined
    ),
};
