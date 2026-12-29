import type { AdminVendorView } from '@/app/lib/vendors/service';

export type { ApiResult } from '../_shared/http';
export type {
  OsvRunView as OsvRun,
  OsvStatusResponse as OsvStatus,
} from '@/app/lib/supply-chain/osv-status';

/** A catalog row for the editor: the server's view. A Json column that did not pass its schema is null (fail-closed). */
export type AdminVendor = AdminVendorView;
export type SourceItem = NonNullable<AdminVendor['sources']>[number];
export type PlaybookStepItem = NonNullable<
  AdminVendor['revokePlaybook']
>[number];

export interface VendorBody {
  displayName: string;
  aliases: string[];
  domains: string[];
  sources: SourceItem[];
  revokePlaybook: PlaybookStepItem[];
}

export interface IncidentBody {
  vendorId: string;
  title: string;
  sourceUrl: string;
  publishedAt: string;
  confidence: 'suspected';
}

/** Lines of a textarea: trimmed, blanks dropped. */
export const splitLines = (text: string): string[] =>
  text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0);

export interface ErrorMessages {
  rejected: string;
  forbidden: string;
  notFound: string;
  tooMany: string;
  failed: string;
}

/**
 * The one place that turns a failed call into a sentence. `overrides` are keyed by the server's `code` (first) or by
 * the status as a string, for the cases a screen words itself (409 SLUG_TAKEN, 422 CONFIRMED_NOT_ALLOWED).
 */
export function errorMessage(
  result: { status: number; code?: string | undefined },
  messages: ErrorMessages,
  overrides: Record<string, string> = {}
): string {
  const byCode = result.code ? overrides[result.code] : undefined;
  if (byCode) return byCode;
  const byStatus = overrides[String(result.status)];
  if (byStatus) return byStatus;
  switch (result.status) {
    case 400:
      return messages.rejected;
    case 403:
      return messages.forbidden;
    case 404:
      return messages.notFound;
    case 429:
      return messages.tooMany;
    default:
      return messages.failed;
  }
}
