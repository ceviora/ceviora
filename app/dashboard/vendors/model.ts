/**
 * Types and pure rules of the Vendors screen. The wire shapes are those of app/lib/vendors/service.ts (dates are ISO
 * strings here). No Prisma import: this file is read from client components.
 */
import type { Locale } from '@/app/lib/i18n/locale';
import { safeHttpsUrl } from '@/app/lib/vendors/https-url';

export interface PlaybookStep {
  text: string;
  url?: string | undefined;
  /** The Japanese of a built-in step; absent for a step an operator wrote */
  textJa?: string | undefined;
}

export interface VendorItem {
  id: string;
  slug: string;
  displayName: string;
  aliases: string[];
  domains: string[];
  revokePlaybook: PlaybookStep[];
}

export interface TeamVendorItem {
  vendor: VendorItem;
  addedAt: string;
}

export interface IncidentItem {
  id: string;
  title: string;
  sourceUrl: string | null;
  publishedAt: string;
  confidence: 'confirmed' | 'suspected';
  vendor: VendorItem;
  notice: {
    id: string;
    notifiedAt: string | null;
    acknowledgedAt: string | null;
  } | null;
}

/**
 * The href of an external link, or null when it is not https (or has userinfo). Checked here again, at the point of
 * rendering, whatever the server stored: a value that is not https never becomes a link.
 */
export const linkHref = (value: unknown): string | null =>
  safeHttpsUrl(value)?.href ?? null;

/** A calendar date in the viewer's language (the day is the UTC day of the stored instant) */
export function formatDate(value: string, locale: Locale): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleDateString(locale, { dateStyle: 'medium', timeZone: 'UTC' });
}
