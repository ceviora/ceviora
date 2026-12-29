// The severity of a vulnerable advisory (ADR-0023 section 5): a rank from the GHSA label or the CVSS base score, and the
// CVSS vectors of the record with the base score Ceviora computes. The values come from third-party records, so this
// module is the only writer and its output passes a strict schema; anything that does not fit is unknown.

import { z } from 'zod';
import { scoreV2 } from './v2';
import { scoreV3 } from './v3';
import { scoreV4 } from './v4';

export const CVSS_VERSIONS = ['4.0', '3.1', '3.0', '2.0'] as const;
export type CvssVersion = (typeof CVSS_VERSIONS)[number];

export const MAX_VECTOR_LENGTH = 256;

/** 4 Critical, 3 High, 2 Moderate, 1 Low. */
export type SeverityRank = 1 | 2 | 3 | 4;

export const CvssEntrySchema = z
  .object({
    version: z.enum(CVSS_VERSIONS),
    vector: z.string().min(1).max(MAX_VECTOR_LENGTH),
    baseScore: z.number().min(0).max(10),
  })
  .strict()
  .refine(e => scoreOf(e.version, e.vector) === e.baseScore, {
    message: 'vector and score disagree',
  });

export const CvssListSchema = z
  .array(CvssEntrySchema)
  .max(CVSS_VERSIONS.length)
  .refine(list => new Set(list.map(e => e.version)).size === list.length, {
    message: 'one entry per version',
  });

export type CvssEntry = z.infer<typeof CvssEntrySchema>;

export const AdvisorySeveritySchema = z
  .object({
    severity: z
      .union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
      .nullable(),
    severitySource: z.enum(['ghsa', 'cvss']).nullable(),
    cvss: CvssListSchema,
  })
  .strict()
  .refine(v => (v.severity === null) === (v.severitySource === null), {
    message: 'rank and source go together',
  })
  // Newest version first, as `cvssEntriesOf` writes them
  .refine(
    v =>
      v.cvss.every(
        (e, i) =>
          i === 0 ||
          CVSS_VERSIONS.indexOf(v.cvss[i - 1].version) <
            CVSS_VERSIONS.indexOf(e.version)
      ),
    { message: 'versions out of order' }
  )
  // A rank from CVSS is the rank of the newest score; no label and no rank means the newest score has no rank either.
  // A GHSA label cannot be checked from the columns.
  .refine(
    v =>
      v.severitySource === 'ghsa' ||
      (v.cvss.length === 0
        ? v.severity === null
        : rankOfScore(v.cvss[0].version, v.cvss[0].baseScore) === v.severity),
    { message: 'rank and score disagree' }
  );

export type AdvisorySeverity = z.infer<typeof AdvisorySeveritySchema>;

/** The base score of a vector of the given version, or null when the vector does not follow that version's grammar. */
export function scoreOf(version: CvssVersion, vector: string): number | null {
  if (vector.length > MAX_VECTOR_LENGTH) return null;
  switch (version) {
    case '4.0':
      return scoreV4(vector);
    case '3.1':
    case '3.0':
      return scoreV3(vector, version);
    case '2.0':
      return scoreV2(vector);
  }
}

/**
 * The rank of a base score. v3 and v4 use the qualitative scale of their specifications (Low 0.1-3.9, Medium 4.0-6.9,
 * High 7.0-8.9, Critical 9.0-10.0). v2 has no Critical: NVD's scale (Low 0.0-3.9, Medium 4.0-6.9, High 7.0-10.0).
 * A score of 0.0 is None in v3 and v4, so it gives no rank.
 */
export function rankOfScore(
  version: CvssVersion,
  score: number
): SeverityRank | null {
  if (version === '2.0') return score >= 7 ? 3 : score >= 4 ? 2 : 1;
  if (score === 0) return null;
  return score >= 9 ? 4 : score >= 7 ? 3 : score >= 4 ? 2 : 1;
}

const GHSA_LABELS: Readonly<Record<string, SeverityRank>> = {
  CRITICAL: 4,
  HIGH: 3,
  MODERATE: 2,
  LOW: 1,
};

// OSV's `severity[].type` to the version, decided by the vector's own prefix for v3
function versionOf(type: unknown, score: string): CvssVersion | null {
  if (type === 'CVSS_V4') return '4.0';
  if (type === 'CVSS_V3')
    return score.startsWith('CVSS:3.1/')
      ? '3.1'
      : score.startsWith('CVSS:3.0/')
        ? '3.0'
        : null;
  if (type === 'CVSS_V2') return '2.0';
  return null;
}

const UNKNOWN: AdvisorySeverity = {
  severity: null,
  severitySource: null,
  cvss: [],
};

/**
 * The CVSS vectors of a record with their base scores, newest version first. Only the record's top-level `severity[]`
 * counts (not `affected[].severity`); of several vectors of one version the first valid one in the record's order is
 * kept, and a vector that does not follow its version's grammar is skipped.
 */
export function cvssEntriesOf(severity: unknown): CvssEntry[] {
  const byVersion = new Map<CvssVersion, CvssEntry>();
  if (Array.isArray(severity)) {
    for (const s of severity as unknown[]) {
      if (typeof s !== 'object' || s === null) continue;
      const { type, score } = s as Record<string, unknown>;
      if (typeof score !== 'string') continue;
      const version = versionOf(type, score);
      if (!version || byVersion.has(version)) continue;
      const baseScore = scoreOf(version, score);
      if (baseScore === null) continue;
      byVersion.set(version, { version, vector: score, baseScore });
    }
  }
  return CVSS_VERSIONS.flatMap(v => byVersion.get(v) ?? []);
}

/**
 * The rank and its source: GHSA's label when the id is a GHSA one and the label is exactly CRITICAL, HIGH, MODERATE or
 * LOW; otherwise the rank of the newest CVSS score (`cvss` newest first); otherwise unknown.
 */
export function rankOf(
  id: string,
  label: unknown,
  cvss: readonly CvssEntry[]
): Pick<AdvisorySeverity, 'severity' | 'severitySource'> {
  if (
    id.startsWith('GHSA-') &&
    typeof label === 'string' &&
    Object.hasOwn(GHSA_LABELS, label)
  )
    return { severity: GHSA_LABELS[label], severitySource: 'ghsa' };
  const severity =
    cvss.length > 0 ? rankOfScore(cvss[0].version, cvss[0].baseScore) : null;
  return { severity, severitySource: severity === null ? null : 'cvss' };
}

/**
 * The severity of an OSV record, stored on the advisory (ADR-0023 section 5). Deterministic: the same record gives the
 * same result. A malicious record (`MAL-`) has no severity: a malicious version is never ranked by severity.
 */
export function advisorySeverity(record: unknown): AdvisorySeverity {
  if (typeof record !== 'object' || record === null) return UNKNOWN;
  const r = record as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id : '';
  if (id.startsWith('MAL-')) return UNKNOWN;
  const cvss = cvssEntriesOf(r.severity);
  const ds = r.database_specific;
  const label =
    typeof ds === 'object' && ds !== null
      ? (ds as Record<string, unknown>).severity
      : undefined;
  const parsed = AdvisorySeveritySchema.safeParse({
    ...rankOf(id, label, cvss),
    cvss,
  });
  return parsed.success ? parsed.data : UNKNOWN;
}

/** Reads stored severity columns back; a value that does not fit the schema is unknown (fail-closed). */
export function readAdvisorySeverity(row: {
  severity: number | null;
  severitySource: string | null;
  cvss: unknown;
}): AdvisorySeverity {
  const parsed = AdvisorySeveritySchema.safeParse({
    severity: row.severity,
    severitySource: row.severitySource,
    cvss: row.cvss ?? [],
  });
  return parsed.success ? parsed.data : UNKNOWN;
}

/**
 * The rank of a stored `osv_advisories.severity` as the CI check reads it (ADR-0023 section 6): the integer 1 to 4, and
 * anything else unknown. It reads the rank column only, never `cvss`, so a check does not parse a JSON value per
 * candidate advisory; the backfill keeps the column in step with the computation (section 5).
 */
export function storedRank(value: unknown): 1 | 2 | 3 | 4 | null {
  return value === 1 || value === 2 || value === 3 || value === 4
    ? value
    : null;
}
