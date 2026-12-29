/**
 * The vendor hints of a repository (ADR-0028 sections 1, 3), from what the sync already has: the direct dependencies
 * of the lockfile it parsed, the names in the root tree and in the `.github` listing (no file is read for this), and the
 * `uses:` of the workflows it checked. The table and the inference are the CLI's (`VENDOR_HINTS`, `inferVendors` of
 * cli/lib/vendor-hints.mjs), so the CLI and the server name the same vendors.
 */
import { inferVendors, VENDOR_HINTS } from '../../../cli/lib/vendor-hints.mjs';
import type { RootTreeEntry } from './client';
import { ACTION_REPO_RE } from './workflow-shapes.mjs';
import {
  EvidenceItemSchema,
  MAX_EVIDENCE,
  NPM_NAME_RE,
  type Evidence,
} from './sync-status';
import type { GithubListing } from './workflow-scan';

// The shape of an item lives in sync-status.ts (the screens read it too); this file adds what only the worker knows
export { MAX_EVIDENCE, type Evidence };
export type EvidenceKind = Evidence['kind'];

const HINT_FILES = new Set<string>(VENDOR_HINTS.flatMap(h => h.files));

/** One item's identity (a weak and a strong item of the same value are the same item). */
export const evidenceId = (e: Pick<Evidence, 'kind' | 'value'>) =>
  `${e.kind}:${e.value}`;

/** An item's shape (ADR-0028 section 3): anything else is not stored. */
export function isEvidence(value: unknown): value is Evidence {
  const parsed = EvidenceItemSchema.safeParse(value);
  // a file is stored only when the hint table names it
  return (
    parsed.success &&
    (parsed.data.kind !== 'file' || HINT_FILES.has(parsed.data.value))
  );
}

/**
 * The files of the hint table that the listings show. A root name is looked up in the root tree and a `.github/...` one
 * in the `.github` listing; a path one level down elsewhere (`.circleci/config.yml`, `supabase/config.toml`) is only a
 * weak hint that its directory exists (the directory is not listed).
 */
function hintFiles(
  root: ReadonlyArray<RootTreeEntry>,
  github: GithubListing | null
) {
  const rootNames = new Set(root.map(e => e.path));
  const githubNames = new Set((github?.tree ?? []).map(e => e.path));
  const rootDirs = new Set(
    root.filter(e => e.type === 'tree').map(e => e.path)
  );
  const files: string[] = [];
  const weakFiles = new Set<string>();
  for (const file of HINT_FILES) {
    if (!file.includes('/')) {
      if (rootNames.has(file)) files.push(file);
    } else if (file.startsWith('.github/')) {
      if (githubNames.has(file.slice('.github/'.length))) files.push(file);
    } else if (rootDirs.has(file.split('/')[0])) {
      files.push(file);
      weakFiles.add(file);
    }
  }
  return { files, weakFiles };
}

/**
 * The evidence per vendor slug. `dependencies` is null when the lockfile was not parsed on this run (the caller keeps
 * the dependency items it had); `uses` is what the workflow check returned.
 */
export function vendorEvidence(input: {
  root: ReadonlyArray<RootTreeEntry>;
  github: GithubListing | null;
  dependencies: readonly string[] | null;
  uses: readonly string[];
  /** Only the dependency items (a run where nothing but the lockfile could have changed). */
  onlyDependencies?: boolean;
}): Map<string, Evidence[]> {
  const { files, weakFiles } = hintFiles(input.root, input.github);
  const candidates = inferVendors({
    dependencies: (input.dependencies ?? []).filter(d => NPM_NAME_RE.test(d)),
    files,
    uses: input.uses.filter(u => ACTION_REPO_RE.test(u)),
  }) as Array<{
    slug: string;
    evidence: Array<{ kind: EvidenceKind; value: string; weak?: boolean }>;
  }>;
  const out = new Map<string, Evidence[]>();
  for (const c of candidates) {
    const evidence = c.evidence
      .map(e => ({
        kind: e.kind,
        value: e.value,
        ...(e.weak || (e.kind === 'file' && weakFiles.has(e.value))
          ? { weak: true as const }
          : {}),
      }))
      .filter(isEvidence)
      .filter(e => !input.onlyDependencies || e.kind === 'dependency')
      .slice(0, MAX_EVIDENCE);
    if (evidence.length > 0) out.set(c.slug, evidence);
  }
  return out;
}

/** The direct dependencies' names of a parsed lockfile (the `direct` flag of the CLI's parser). */
export function directDependencies(
  components: ReadonlyArray<{ name: string; direct?: boolean }>
): string[] {
  const names = new Set<string>();
  for (const c of components)
    if (c.direct === true && NPM_NAME_RE.test(c.name)) names.add(c.name);
  return [...names].sort();
}
