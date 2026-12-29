#!/usr/bin/env node
// Rewrites app/lib/github-app/workflow-rules-fingerprint.json: the version (WORKFLOW_RULES_VERSION) and the sha256 of
// every file whose change can change what the workflow check finds (ADR-0028 section 2). Run it after raising
// WORKFLOW_RULES_VERSION: `pnpm workflow:fingerprint`. tests/unit/github-app/workflow-version.test.ts compares the file.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKFLOW_RULES_VERSION } from '../cli/lib/workflow-rules.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, 'app/lib/github-app/workflow-rules-fingerprint.json');
const fingerprint = JSON.parse(readFileSync(target, 'utf8'));
fingerprint.version = WORKFLOW_RULES_VERSION;
for (const file of Object.keys(fingerprint.files))
  fingerprint.files[file] = createHash('sha256')
    .update(readFileSync(join(root, file)))
    .digest('hex');
writeFileSync(target, `${JSON.stringify(fingerprint, null, 2)}\n`);
process.stdout.write(
  `workflow rules ${WORKFLOW_RULES_VERSION}: digests written\n`
);
