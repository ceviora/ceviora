/**
 * The shape of the request bodies of the vendor catalog / inventory API. What a `domains`, `aliases`, `sources` or
 * `revokePlaybook` value may be is decided only by `schemas.ts` (the module the fetcher and the readers use): a vendor
 * created here is one `loadVendors` accepts, and a row that reader would refuse is a 400 here.
 */
import { z } from 'zod';
import {
  parseAliases,
  parseDomains,
  parseRevokePlaybook,
  parseVendorSources,
  type PlaybookStep,
  type VendorSource,
} from './schemas';
import {
  INCIDENT_TITLE_MAX,
  cleanText,
  cleanTitle,
  httpsUrlOrNull,
} from './sanitize';
import { safeHttpsUrl } from './https-url';
import { ADD_VENDORS_MAX, DISPLAY_NAME_MAX, SLUG_MAX } from './limits';

export { safeHttpsUrl };

export interface VendorFields {
  aliases: string[];
  domains: string[];
  sources: VendorSource[];
  revokePlaybook: PlaybookStep[];
}

export type VendorFieldsResult =
  { ok: true; value: VendorFields } | { ok: false };

/** All four columns together, through the writer/reader functions of `schemas.ts` (the host rule needs the domains). */
export function validateVendorFields(raw: {
  aliases: unknown;
  domains: unknown;
  sources: unknown;
  revokePlaybook: unknown;
}): VendorFieldsResult {
  const domains = parseDomains(raw.domains);
  const aliases = parseAliases(raw.aliases);
  if (!domains || !aliases) return { ok: false };
  const sources = parseVendorSources(raw.sources, domains);
  const revokePlaybook = parseRevokePlaybook(raw.revokePlaybook, domains);
  if (!sources.ok || !revokePlaybook.ok) return { ok: false };
  return {
    ok: true,
    value: {
      aliases,
      domains,
      sources: sources.value,
      revokePlaybook: revokePlaybook.value,
    },
  };
}

/**
 * The columns after a partial update: a field that is sent is validated as new, a field that is not sent is the stored
 * value, which must itself pass against the final domains (a stored `sources` that does not parse is not carried over:
 * the caller must send a corrected one).
 */
export function mergeVendorFields(
  stored: {
    aliases: unknown;
    domains: unknown;
    sources: unknown;
    revokePlaybook: unknown;
  },
  changes: Partial<Record<keyof VendorFields, unknown>>
): VendorFieldsResult {
  return validateVendorFields({
    aliases: changes.aliases ?? stored.aliases,
    domains: changes.domains ?? stored.domains,
    sources: changes.sources ?? stored.sources,
    revokePlaybook: changes.revokePlaybook ?? stored.revokePlaybook,
  });
}

const displayName = z
  .string()
  .transform(cleanText)
  .pipe(z.string().min(1).max(DISPLAY_NAME_MAX));

const slug = z
  .string()
  .min(1)
  .max(SLUG_MAX)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/** The raw lists: only their type is checked here; the content is `validateVendorFields`. */
const lists = {
  aliases: z.array(z.unknown()),
  domains: z.array(z.unknown()),
  sources: z.array(z.unknown()),
  revokePlaybook: z.array(z.unknown()),
};

export const CreateVendorSchema = z
  .strictObject({ slug, displayName, ...lists })
  .transform((v, ctx) => {
    const fields = validateVendorFields(v);
    if (!fields.ok) {
      ctx.addIssue({
        code: 'custom',
        message: 'aliases, domains, sources or revokePlaybook is not valid',
      });
      return z.NEVER;
    }
    return { slug: v.slug, displayName: v.displayName, ...fields.value };
  });

export const UpdateVendorSchema = z.strictObject({
  vendorId: z.uuid(),
  displayName: displayName.optional(),
  aliases: lists.aliases.optional(),
  domains: lists.domains.optional(),
  sources: lists.sources.optional(),
  revokePlaybook: lists.revokePlaybook.optional(),
});

/**
 * A manual incident. `confidence` accepts both values so that the route can answer a request for `confirmed` with an
 * explicit refusal (422) instead of a generic validation error. The title is cleaned and cut like a feed title.
 */
export const ManualIncidentSchema = z.strictObject({
  vendorId: z.uuid(),
  title: z
    .string()
    .transform(cleanTitle)
    .pipe(z.string().min(1).max(INCIDENT_TITLE_MAX)),
  sourceUrl: z
    .string()
    .transform(v => (safeHttpsUrl(v) ? httpsUrlOrNull(v) : null))
    .pipe(z.string()),
  publishedAt: z.iso.datetime(),
  confidence: z.enum(['suspected', 'confirmed']),
});

const TeamVendorBodySchema = z.strictObject({ vendorId: z.uuid() });

/** `{ vendorId }`, or `{ vendorIds }` to add several at once: all of them or none. */
export const AddTeamVendorsBodySchema = z.union([
  TeamVendorBodySchema,
  z
    .object({ vendorIds: z.array(z.uuid()).min(1).max(ADD_VENDORS_MAX) })
    .strict(),
]);
