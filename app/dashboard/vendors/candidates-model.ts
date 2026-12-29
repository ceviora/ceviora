/**
 * Wire shape and reader of GET /api/teams/[teamId]/vendor-candidates (ADR-0028 section 5). The shapes come from
 * app/lib/github/vendor-candidates.ts (types only: dates are ISO strings). No Prisma import: read from client code.
 * The shape of one piece of evidence is `EvidenceItemSchema` of sync-status.ts (the worker writes the same one).
 */
import type { VendorCandidates } from '@/app/lib/github/vendor-candidates';
import { EvidenceItemSchema } from '@/app/lib/github-app/sync-status';
import { isObject, type Wire } from '../_shared/http';

export type VendorCandidatesData = Wire<VendorCandidates>;
export type VendorCandidateItem = VendorCandidatesData['candidates'][number];

/** What the Vendors screen knows about candidates: not asked (an api without them), failed, or the answer. */
export type CandidatesState =
  { kind: 'failed' } | { kind: 'ready'; data: VendorCandidatesData };

const obj = (v: unknown): Record<string, unknown> | null =>
  isObject(v) ? v : null;
const isStr = (v: unknown): v is string => typeof v === 'string';

/** An answer of an unexpected shape is an error: a list that dropped a candidate would hide what was found. */
export function readCandidates(
  body: unknown
): VendorCandidatesData | undefined {
  const b = obj(body);
  if (
    !b ||
    typeof b['enabled'] !== 'boolean' ||
    !isStr(b['role']) ||
    !Array.isArray(b['candidates'])
  )
    return undefined;
  const candidates: VendorCandidateItem[] = [];
  for (const raw of b['candidates']) {
    const c = obj(raw);
    const vendor = obj(c?.['vendor']);
    if (
      !c ||
      !vendor ||
      !isStr(vendor['id']) ||
      !isStr(vendor['slug']) ||
      !isStr(vendor['displayName']) ||
      !isStr(c['evidenceChangedAt']) ||
      Number.isNaN(Date.parse(c['evidenceChangedAt'])) ||
      !Array.isArray(c['repositories'])
    )
      return undefined;
    const repositories: VendorCandidateItem['repositories'] = [];
    for (const rawRepo of c['repositories']) {
      const r = obj(rawRepo);
      if (!r || !isStr(r['fullName']) || !Array.isArray(r['evidence']))
        return undefined;
      const evidence: VendorCandidateItem['repositories'][number]['evidence'] =
        [];
      for (const rawEv of r['evidence']) {
        const e = EvidenceItemSchema.safeParse(rawEv);
        if (!e.success) return undefined;
        evidence.push(e.data);
      }
      repositories.push({ fullName: r['fullName'], evidence });
    }
    candidates.push({
      vendor: {
        id: vendor['id'],
        slug: vendor['slug'],
        displayName: vendor['displayName'],
      },
      weak: c['weak'] === true,
      evidenceChangedAt: c['evidenceChangedAt'],
      repositoryCount:
        typeof c['repositoryCount'] === 'number' &&
        Number.isInteger(c['repositoryCount'])
          ? c['repositoryCount']
          : repositories.length,
      repositories,
    });
  }
  return {
    enabled: b['enabled'],
    stopped: b['stopped'] === true,
    role: b['role'],
    candidates,
  };
}
