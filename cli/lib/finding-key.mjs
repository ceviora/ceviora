// The key of a finding (`ceviora-issues`, the workflow and secret checks, and the App's stored workflow findings): its
// own module, so the workflow rules' fingerprint (app/lib/github-app/workflow-rules-fingerprint.json) covers the key and
// not the rest of findings.mjs (PR-4a TDA-4). findings.mjs re-exports it. No dependencies but node:crypto.
import { createHash } from 'node:crypto';

export const MAX_KEY_LENGTH = 200;
// No whitespace, no `<` or `>`: a key is written inside an HTML comment marker and must not be able to close it
export const KEY_PATTERN = /^[A-Za-z0-9._:@/+=~-]+$/;

const KEY_SEPARATOR = ':';
const HASH_LENGTH = 16;

/**
 * Builds a stable, publishable key from its parts (`['MAL-2025-1', 'npm', 'foo@1.2.3']` -> `MAL-2025-1:npm:foo@1.2.3`).
 *
 * Characters a key cannot hold become `_`. When that changed something, or the key would be longer than 200
 * characters, the key is cut and ends in `~<first 16 hex of the sha256 of the original parts>`, so two different inputs
 * that normalize to the same text still get different keys.
 *
 * The key is public text. For `secrets`, only hash a line with every secret value already masked: never the value
 * itself, and never a hash that could be brute-forced back to it. For `workflows`, identify a step by its `id` or its
 * position, not by its name (a name is free text and may change or quote something sensitive).
 *
 * @param {string[]} parts
 * @returns {string}
 */
export function findingKey(parts) {
  const original = parts.map(part => String(part ?? ''));
  const cleaned = original.map(part =>
    part.replace(/[^A-Za-z0-9._:@/+=~-]/g, '_')
  );
  const joined = cleaned.join(KEY_SEPARATOR);
  const changed = cleaned.some((part, i) => part !== original[i]);
  if (!changed && joined.length <= MAX_KEY_LENGTH) return joined;
  const hash = createHash('sha256')
    .update(JSON.stringify(original))
    .digest('hex')
    .slice(0, HASH_LENGTH);
  return `${joined.slice(0, MAX_KEY_LENGTH - HASH_LENGTH - 1)}~${hash}`;
}
