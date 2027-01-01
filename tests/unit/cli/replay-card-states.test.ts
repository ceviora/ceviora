// @vitest-environment node
/** What the card keeps apart: updated on GitHub and revoked, known and assumed, secrets and access through OIDC. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactNames, renderText } from '../../../cli/lib/replay-card.mjs';
import { main } from '../../../cli/lib/replay-cli.mjs';
import {
  card,
  collection,
  incident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

const AFTER = '2025-04-01T00:00:00Z';
const step = `${usesStep('tj-actions/changed-files@v45')}        with:\n          t: \${{ secrets.K }}\n`;
const files = (permissions = '') => wfFile(workflow(step, permissions));
const k = (updated_at?: string) => ({
  repository: [{ name: 'K', updated_at }],
});

describe('updated on GitHub is not revoked', () => {
  it('says both, for a secret that was updated and in the summary without names', () => {
    const c = card([run(1)], files(), incident(), { inventory: k(AFTER) });
    for (const text of [renderText(c), renderText(redactNames(c))]) {
      expect(text).toMatch(/updated on GitHub/);
      expect(text).toContain('old values: NOT CHECKED');
      expect(text).not.toMatch(/rotated/i);
    }
    expect(c.status).toBe('complete');
  });
  it('says nothing about old values when no secret is in scope', () => {
    const none = wfFile(workflow(usesStep('tj-actions/changed-files@v45')));
    expect(renderText(card([run(1)], none))).not.toContain('old values');
  });
});

describe('an update that is not known', () => {
  it('needs a check by hand when an inventory was given', () => {
    const c = card([run(1)], files(), incident(), { inventory: k() });
    expect(c.status).toBe('needs-review');
    expect(c.metrics.scope.updateUnknown).toBe(1);
    expect(c.metrics.runs.needsReview).toBe(0);
    expect(renderText(c)).toMatch(
      /STATUS: NEEDS REVIEW\. Whether 1 secret\(s\) were updated is not known/
    );
  });
  it('without an inventory nothing was asked, and the status is that of the runs', () => {
    const c = card([run(1)], files());
    expect(c.status).toBe('complete');
    expect(c.metrics.scope.updateUnknown).toBe(0);
  });
  it.each([
    [AFTER, 0],
    ['', 3],
  ])('the command ends with the exit code (%j: %i)', async (at, code) => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-states-'));
    try {
      const file = (name: string, data: unknown) => {
        writeFileSync(join(dir, name), JSON.stringify(data));
        return join(dir, name);
      };
      // incident() returns the checked form, which has empty lists; a file has none
      const definition = JSON.parse(
        JSON.stringify(incident(), (_key, value) =>
          Array.isArray(value) && value.length === 0 ? undefined : value
        )
      );
      const result = await main(
        [
          'card',
          '--collection',
          file('c.json', collection([run(1)], files())),
          '--incident',
          file('d.json', definition),
          '--inventory',
          file('i.json', k(at)),
          '--stdout',
        ],
        {},
        { stdout: () => {}, stderr: () => {} }
      );
      expect(result).toBe(code);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('tells what the definition knows from what it assumes', () => {
  const c = card(
    [run(1)],
    files(),
    incident({
      variants: {
        readsRunnerMemory: true,
        wiper: true,
        selfPropagating: false,
      },
      unverified: [
        'variants.readsRunnerMemory is true as a precaution: the family does.',
      ],
    })
  );
  expect(c.incident.precautions).toEqual(['readsRunnerMemory']);
  const text = renderText(c);
  expect(text).toMatch(
    /reads the memory of the runner: assumed as a precaution/
  );
  expect(text).toMatch(
    /deletes files: taken from the sources of this definition/
  );
  expect(text).not.toContain('publishes itself');
});

describe('id-token: write', () => {
  const text = (permissions: string) =>
    renderText(card([run(1)], files(permissions)));
  it('is a question for the cloud account, not a permission of GITHUB_TOKEN', () => {
    const only = text('permissions:\n  id-token: write\n');
    expect(only).toMatch(/had id-token: write: it could ask for short-lived/);
    expect(only).not.toContain('GITHUB_TOKEN had');
    const both = text('permissions:\n  id-token: write\n  contents: write\n');
    expect(both).toContain('GITHUB_TOKEN had contents: write in');
    expect(both).toContain('had id-token: write: it could');
  });
  it('is part of write-all, and not there without it', () => {
    expect(text('permissions: write-all\n')).toContain('with OIDC');
    expect(text('permissions:\n  contents: write\n')).not.toContain('OIDC');
  });
});
