/**
 * The request and response of `POST /api/ci/check` (ADR-0023). The CLI (`cli/ceviora-check.mjs`) has no dependencies and
 * builds the same JSON by hand; this schema is the source of truth and validates it at the server boundary.
 */
import { z } from 'zod';
import {
  LOCKFILE_ECOSYSTEM,
  LOCKFILE_KINDS,
  MAX_STORED_NAME,
  CRATE_NAME_PATTERN,
  CRATE_VERSION_PATTERN,
} from './ecosystems';
import { PEP508_NAME } from './ecosystems/pep503';

export const MAX_COMPONENTS = 20_000;
/**
 * The most findings one match returns (ADR-0023 section 7, "Limits of a match"): the same number as the CLI's
 * `MAX_FINDINGS` (cli/lib/findings.mjs), so a response the CLI cannot read as a whole is never sent.
 */
export const MAX_FINDINGS = 5_000;
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

// npm package names: at most 214 characters, lowercase for new packages, optional @scope/ (older packages may contain
// capitals). Anything that could not be a package name is rejected instead of being stored.
const npmName = z
  .string()
  .min(1)
  .max(214)
  .regex(
    /^(@[a-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/,
    'not an npm package name'
  );

// Same bounds as the columns (set_components.version VARCHAR(256)) and as semver's MAX_LENGTH
const version = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[0-9A-Za-z.+_-]+$/, 'not a package version');

// PyPI project names (PEP 508): ASCII letters and digits, with `.`, `_` and `-` inside; as long as the stored column.
// The server stores the PEP 503 form (check-service), so the spelling here may be any the lockfile uses
const pypiName = z
  .string()
  .min(1)
  .max(MAX_STORED_NAME)
  .regex(PEP508_NAME, 'not a PyPI project name');

// A PEP 440 version may carry an epoch (`1!2.0`). Whether it parses is not checked here: a version that does not is
// "unknown" and fails the check (ADR-0032 section 3), which a 400 would hide
const pypiVersion = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[0-9A-Za-z.+_!-]+$/, 'not a package version');

// crates.io crate names and versions: the rules are the registry's (ecosystems/index.ts CRATE_NAME_PATTERN and
// CRATE_VERSION_PATTERN). The server stores the lower-case form with `_` as `-`, so the spelling here may be any the
// lockfile uses. Both patterns are the CLI's (cli/lib/lockfile.mjs CRATE_NAME / CRATE_VERSION): a test keeps them equal
// from the moment the CLI handles Cargo.lock (its source names `cargo-lock` or defines CRATE_NAME).
export { CRATE_NAME_PATTERN, CRATE_VERSION_PATTERN };
const crateName = z
  .string()
  .min(1)
  .max(64)
  .regex(CRATE_NAME_PATTERN, 'not a crate name');

// A Cargo version is strict semver (the CLI sends nothing else); one that semver cannot order is "unknown" in the match
const crateVersion = z
  .string()
  .min(1)
  .max(256)
  .regex(CRATE_VERSION_PATTERN, 'not a package version');

const flags = {
  direct: z.boolean().default(false),
  dev: z.boolean().default(false),
};

export const ComponentSchema = z.discriminatedUnion('ecosystem', [
  z.object({ ecosystem: z.literal('npm'), name: npmName, version, ...flags }),
  z.object({
    ecosystem: z.literal('pypi'),
    name: pypiName,
    version: pypiVersion,
    ...flags,
  }),
  z.object({
    ecosystem: z.literal('crates.io'),
    name: crateName,
    version: crateVersion,
    ...flags,
  }),
]);

/**
 * The thresholds of `--fail-on` and the rank each one starts at (ADR-0023 section 6). Labels only: a number threshold
 * would make the 0.1 the CVSS 4.0 rounding may differ by from other calculators decide a build.
 */
export const FAIL_ON_SEVERITIES = {
  critical: 4,
  high: 3,
  moderate: 2,
  low: 1,
} as const;
export type FailOnSeverity = keyof typeof FAIL_ON_SEVERITIES;
const FailOnSchema = z.enum(
  Object.keys(FAIL_ON_SEVERITIES) as [FailOnSeverity, ...FailOnSeverity[]]
);

export const CheckRequestSchema = z
  .object({
    ref: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[\w./@+-]+$/, 'not a git ref'),
    commitSha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .optional(),
    /** Decides the ecosystem of the request: every component must be of it (ADR-0032 section 4). */
    lockfileKind: z.enum(LOCKFILE_KINDS),
    components: z.array(ComponentSchema).max(MAX_COMPONENTS),
    /** Counts of what the CLI did not send (git, tarball, local, private registry, excluded scope). */
    skipped: z.record(z.string().max(32), z.number().int().min(0)).optional(),
    /**
     * Where the packages that are not direct come from (ADR-0033 section 2), by position in `components`:
     * `{via: [[package, origin, ..], ..], more: [package, ..]}`. For display only, so it is not checked here: one that
     * does not hold together is dropped (origins.ts), and never fails a check.
     */
    paths: z.unknown().optional(),
    failOnVulnerable: z.boolean().default(false),
    /**
     * Fail on a vulnerable version whose severity is at this threshold or above, or is unknown (fail-closed). The
     * response repeats it, so a CLI can tell a server that applied it from one that dropped the key.
     */
    failOn: FailOnSchema.optional(),
  })
  .superRefine((request, ctx) => {
    // One project, one lockfile, one ecosystem: a component of another ecosystem (a mixed request too) is refused
    const ecosystem = LOCKFILE_ECOSYSTEM[request.lockfileKind];
    const other = request.components.findIndex(c => c.ecosystem !== ecosystem);
    if (other !== -1)
      ctx.addIssue({
        code: 'custom',
        path: ['components', other, 'ecosystem'],
        message: `the components of a ${request.lockfileKind} must be ${ecosystem}`,
      });
  });

export type CheckRequest = z.infer<typeof CheckRequestSchema>;

/** Bumped when the response changes in a way an older CLI could misread. */
export const CONTRACT_VERSION = 1;

/**
 * The response. `malicious` and `vulnerable` count matching rows (one per version and advisory), so they add up to
 * `findings.length`; they are not numbers of versions (the CLI counts versions for its headings; ADR-0023 section 5).
 * A CLI accepts only the statuses it knows and treats anything else as "could not be checked", so a
 * status added later can never be read as a pass by an older, pinned CLI.
 *
 * `limit` and `notEvaluated` are sent together, and only when the match reached its limits (ADR-0023 section 7): the
 * findings are then not the whole list, so a CLI must not close an Issue from them. `vulnerable`: the vulnerable group
 * was not evaluated, and every malicious finding is in the list. `all`: the malicious group did not fit either; the
 * vulnerable group was not evaluated, and the malicious one only in part (the cheapest components, or the first findings
 * that fit; each finding that is sent was evaluated). A normal response has neither key, byte for byte as before (the version stays 1).
 */
export const CheckResponseSchema = z
  .object({
    contractVersion: z.literal(CONTRACT_VERSION),
    status: z.enum(['compromised', 'stale', 'unknown', 'vulnerable', 'clean']),
    fail: z.boolean(),
    malicious: z.number().int().min(0),
    vulnerable: z.number().int().min(0),
    unknown: z.number().int().min(0),
    syncId: z.string().nullable(),
    dataSyncedAt: z.string().nullable(),
    remediation: z.array(z.string()),
    findings: z
      .array(
        z.object({
          advisoryId: z.string(),
          isMalicious: z.boolean(),
          summary: z.string().nullable(),
          aliases: z.array(z.string()),
          ecosystem: z.string(),
          name: z.string(),
          version: z.string(),
          direct: z.boolean(),
          dev: z.boolean(),
          reason: z.enum(['listed-version', 'semver-range', 'ecosystem-range']),
        })
      )
      .max(MAX_FINDINGS),
    limit: z.enum(['evaluations', 'findings']).optional(),
    notEvaluated: z.enum(['vulnerable', 'all']).optional(),
    /** Sent together, and only when the request had `failOn`: the threshold applied, and the vulnerable findings it failed. */
    failOn: FailOnSchema.optional(),
    severityFailures: z.number().int().min(0).optional(),
  })
  .refine(r => (r.limit === undefined) === (r.notEvaluated === undefined), {
    message: 'limit and notEvaluated are sent together',
    path: ['notEvaluated'],
  })
  .refine(
    r => (r.failOn === undefined) === (r.severityFailures === undefined),
    {
      message: 'failOn and severityFailures are sent together',
      path: ['severityFailures'],
    }
  );

export type CheckResponse = z.infer<typeof CheckResponseSchema>;
