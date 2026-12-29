// @vitest-environment node
/**
 * The lexical layer of the workflow rules (cli/lib/workflow-shell.mjs): it is a lower layer
 * that imports no other file, and the rules read the commands of a script through it (`commandsOf` is re-exported).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as rules from '../../../cli/lib/workflow-rules.mjs';
import * as shell from '../../../cli/lib/workflow-shell.mjs';

const ROOT = resolve(__dirname, '../../..');
const importsOf = (file: string) =>
  [
    ...readFileSync(join(ROOT, file), 'utf8').matchAll(
      /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g
    ),
  ].map(m => m[1]);

describe('cli/lib/workflow-shell.mjs', () => {
  it('imports no other file (it is the lower layer)', () => {
    expect(importsOf('cli/lib/workflow-shell.mjs')).toEqual([]);
  });
  it('is the commandsOf that the rules export', () => {
    expect(rules.commandsOf).toBe(shell.commandsOf);
  });
  it('names the three package managers whose installs the rule reads', () => {
    expect(shell.INSTALL_MANAGERS).toEqual(['npm', 'yarn', 'pnpm']);
  });
});
