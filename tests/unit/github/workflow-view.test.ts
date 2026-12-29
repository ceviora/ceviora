// @vitest-environment node
/**
 * The pure rules of how a workflow finding is shown (ADR-0028 sections 3 to 5): the rule text from its id, the link to
 * the line on GitHub, the states of the check, and the flag.
 */
import { describe, expect, it } from 'vitest';
import { RULES, SEVERITIES } from '../../../cli/lib/workflow-rules.mjs';
import {
  CLI_ONLY_RULES,
  INBOX_SEVERITIES,
  WorkflowSeveritySchema,
  cliOnlyRules,
  isCompleteScan,
  lineMayShift,
  readWorkflowScanStatus,
  ruleText,
  workflowBlobUrl,
} from '@/app/lib/github/workflow-view';
import { workflowScanEnabled } from '@/app/lib/github/config';
import {
  WORKFLOW_SCAN_STATUS,
  WorkflowScanStatusSchema,
} from '@/app/lib/github-app/sync-status';

const SHA = 'c'.repeat(40);

describe('workflowBlobUrl', () => {
  it('builds https://github.com/<fullName>/blob/<sha>/<path>#L<line>', () => {
    expect(
      workflowBlobUrl('octo-org/app', SHA, '.github/workflows/ci.yml', 12)
    ).toBe(
      `https://github.com/octo-org/app/blob/${SHA}/.github/workflows/ci.yml#L12`
    );
  });

  it('encodes each path segment, so a name cannot change where the link goes', () => {
    const url = workflowBlobUrl(
      'octo-org/app',
      SHA,
      '.github/workflows/a b#c?d%e.yml',
      3
    );
    expect(url).toBe(
      `https://github.com/octo-org/app/blob/${SHA}/.github/workflows/a%20b%23c%3Fd%25e.yml#L3`
    );
    expect(new URL(url!).hash).toBe('#L3');
    expect(new URL(url!).search).toBe('');
  });

  it('leaves out the anchor when there is no usable line', () => {
    for (const line of [null, 0, -1, 1.5, Number.NaN])
      expect(workflowBlobUrl('o/r', SHA, '.github/a.yml', line)).toBe(
        `https://github.com/o/r/blob/${SHA}/.github/a.yml`
      );
  });

  it.each([
    ['no sha', 'o/r', null, '.github/a.yml'],
    ['a short sha', 'o/r', 'abc123', '.github/a.yml'],
    ['an uppercase sha', 'o/r', 'A'.repeat(40), '.github/a.yml'],
    ['a name with a slash too many', 'o/r/x', SHA, '.github/a.yml'],
    ['a name with a space', 'o/r r', SHA, '.github/a.yml'],
    ['a dot-dot segment', 'o/r', SHA, '.github/../../x'],
    ['an empty segment', 'o/r', SHA, '.github//a.yml'],
    ['a leading slash', 'o/r', SHA, '/.github/a.yml'],
  ])('is null for %s', (_name, fullName, sha, path) => {
    expect(workflowBlobUrl(fullName, sha, path, 1)).toBeNull();
  });
});

describe('ruleText', () => {
  it('takes title and fix from the CLI RULES by the rule id', () => {
    for (const [id, rule] of Object.entries(RULES)) {
      const text = ruleText(id);
      expect(text.title).toBe(rule.title);
      expect(text.fix).toBe(rule.fix);
    }
  });

  it('shows an unknown rule by its id with no fix (and does not read the prototype)', () => {
    expect(ruleText('brand-new-rule')).toEqual({
      title: 'brand-new-rule',
      fix: null,
    });
    expect(ruleText('constructor')).toEqual({
      title: 'constructor',
      fix: null,
    });
    expect(ruleText('__proto__')).toEqual({ title: '__proto__', fix: null });
  });

  it('names the rules only the CLI checks, and both exist in RULES', () => {
    expect(CLI_ONLY_RULES).toEqual(['secrets-exposure', 'npmrc-token']);
    for (const id of CLI_ONLY_RULES) expect(Object.keys(RULES)).toContain(id);
    expect(cliOnlyRules().map(r => r.id)).toEqual([...CLI_ONLY_RULES]);
  });
});

describe('severity', () => {
  it('is exactly SEVERITIES of the CLI rules (the Zod copy cannot drift)', () => {
    expect(WorkflowSeveritySchema.options).toEqual(SEVERITIES);
  });
  it('the inbox shows high and critical only', () => {
    expect([...INBOX_SEVERITIES]).toEqual(['high', 'critical']);
    for (const s of INBOX_SEVERITIES)
      expect(WorkflowSeveritySchema.safeParse(s).success).toBe(true);
  });
  it('rejects a value of the Prisma Severity enum or of the CLI findings that is not ours', () => {
    for (const bad of ['HIGH', 'info', 'moderate', ''])
      expect(WorkflowSeveritySchema.safeParse(bad).success).toBe(false);
  });
});

describe('the states of the check', () => {
  it('WORKFLOW_SCAN_STATUS and its schema are the six values of ADR-0028 section 4', () => {
    expect(WorkflowScanStatusSchema.options).toEqual([
      'pending',
      'ok',
      'no-workflows',
      'partial',
      'unsupported',
      'error',
    ]);
    expect(Object.values(WORKFLOW_SCAN_STATUS)).toEqual(
      WorkflowScanStatusSchema.options
    );
  });

  it('reads a stored value that is not ours as error, never as a complete check', () => {
    for (const bad of ['OK', 'done', '', null, undefined, 7])
      expect(readWorkflowScanStatus(bad)).toBe('error');
    expect(readWorkflowScanStatus('partial')).toBe('partial');
  });

  it('only ok and no-workflows are complete', () => {
    const complete = WorkflowScanStatusSchema.options.filter(isCompleteScan);
    expect(complete).toEqual(['ok', 'no-workflows']);
  });

  it('line numbers may have moved only after a partial read', () => {
    expect(WorkflowScanStatusSchema.options.filter(lineMayShift)).toEqual([
      'partial',
    ]);
  });
});

describe('GITHUB_APP_WORKFLOW_SCAN_ENABLED', () => {
  it('is on only for exactly "true" (the worker reads it the same way)', () => {
    expect(workflowScanEnabled({})).toBe(false);
    for (const v of ['', 'false', 'TRUE', '1', 'yes', ' true'])
      expect(workflowScanEnabled({ GITHUB_APP_WORKFLOW_SCAN_ENABLED: v })).toBe(
        false
      );
    expect(
      workflowScanEnabled({ GITHUB_APP_WORKFLOW_SCAN_ENABLED: 'true' })
    ).toBe(true);
  });
});
